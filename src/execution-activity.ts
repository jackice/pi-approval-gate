import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

/**
 * 跨扩展共享的执行活动与 quiescence lease（H2-02 / 计划 §8.5）。
 *
 * 只由实际 Bash 提供方写入；Workflow 通过公开事件查询/申请/释放。
 * 记录持久化，reload 后仍阻止冲突命令与租约授予。
 */
export const ACTIVITY_PREFIX = "jackice:approval-gate:activity:v1:";
export const ACTIVITY_REQUEST = `${ACTIVITY_PREFIX}request`;
export function activityReplyTopic(id: string): string {
  return `${ACTIVITY_PREFIX}reply:${id}`;
}

export type ActivitySource = "user_bash" | "tool_bash";
export type ActivityState = "pending" | "running" | "finished" | "unknown";
export type CleanupState = "pending" | "confirmed" | "unknown";

export interface ExecutionRecord {
  readonly executionId: string;
  readonly source: ActivitySource;
  readonly sessionId: string;
  readonly cwd: string;
  readonly state: ActivityState;
  readonly cleanup: CleanupState;
  readonly generation: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface LeaseRecord {
  readonly leaseId: string;
  readonly ownerRef: string;
  readonly requestId: string;
  readonly generation: number;
  state: "active" | "released";
  readonly tokenHash: string;
  readonly executions: readonly string[];
  readonly createdAt: number;
  updatedAt: number;
}

export interface ActivityQuery {
  readonly busy: boolean;
  readonly executions: readonly ExecutionRecord[];
  readonly leases: readonly LeaseRecord[];
}

export type LeaseGrant =
  | { readonly granted: true; readonly leaseId: string; readonly token: string; readonly record: LeaseRecord }
  | { readonly granted: false; readonly reason: "busy" | "lease_active" | "corrupt" };

export type ActivityErrorCode = "ACTIVITY_CORRUPT" | "ACTIVITY_UNAVAILABLE" | "LEASE_NOT_FOUND" | "LEASE_TOKEN" | "LEASE_ACTIVE" | "LEASE_CLEANUP_UNKNOWN";

export class ActivityError extends Error {
  readonly code: ActivityErrorCode;

  constructor(code: ActivityErrorCode, message: string) {
    super(message);
    this.name = "ActivityError";
    this.code = code;
  }
}

interface StateFile {
  version: 1;
  executions: ExecutionRecord[];
  leases: LeaseRecord[];
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function assertSafe(value: string, what: string): void {
  if (!SAFE_ID.test(value) || value.includes("..")) throw new ActivityError("ACTIVITY_CORRUPT", `unsafe ${what}: ${JSON.stringify(value)}`);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class ExecutionActivityStore {
  readonly dir: string;
  readonly file: string;
  private readonly generation: number;

  constructor(dir: string, generation = 1) {
    this.dir = dir;
    this.file = path.join(dir, "activity.json");
    this.generation = generation;
  }

  registerPending(input: { source: ActivitySource; sessionId: string; cwd: string; executionId?: string; generation?: number }): ExecutionRecord {
    const now = Date.now();
    const record: ExecutionRecord = {
      executionId: input.executionId ?? randomUUID(),
      source: input.source,
      sessionId: input.sessionId,
      cwd: input.cwd,
      state: "pending",
      cleanup: "pending",
      generation: input.generation ?? this.generation,
      createdAt: now,
      updatedAt: now,
    };
    assertSafe(record.executionId, "executionId");
    const state = this.read();
    state.executions.push(record);
    this.write(state);
    return record;
  }

  markRunning(executionId: string): ExecutionRecord {
    return this.updateExecution(executionId, (record) => ({ ...record, state: "running", cleanup: "pending", updatedAt: Date.now() }));
  }

  /** 拒绝/未启动可直接 finished+confirmed；真实执行结束必须由提供方给出清理证据。 */
  finish(executionId: string, input: { cleanup: "confirmed" | "unknown" }): ExecutionRecord {
    return this.updateExecution(executionId, (record) => ({
      ...record,
      state: input.cleanup === "confirmed" ? "finished" : "unknown",
      cleanup: input.cleanup,
      updatedAt: Date.now(),
    }));
  }

  list(): ExecutionRecord[] {
    return this.read().executions;
  }

  activeLease(): LeaseRecord | undefined {
    return this.read().leases.find((lease) => lease.state === "active");
  }

  query(): ActivityQuery {
    const state = this.read();
    const busy = state.leases.some((lease) => lease.state === "active")
      || state.executions.some((record) => record.state === "pending" || record.state === "running" || record.state === "unknown"
        || (record.state === "finished" && record.cleanup !== "confirmed"));
    return { busy, executions: state.executions, leases: state.leases };
  }

  tryAcquire(input: { ownerRef: string; requestId: string; generation?: number }): LeaseGrant {
    assertSafe(input.ownerRef, "ownerRef");
    assertSafe(input.requestId, "requestId");
    const state = this.read();
    if (state.leases.some((lease) => lease.state === "active")) return { granted: false, reason: "lease_active" };
    if (state.executions.some((record) => record.state !== "finished" || record.cleanup !== "confirmed")) {
      return { granted: false, reason: "busy" };
    }
    const token = randomUUID();
    const now = Date.now();
    const record: LeaseRecord = {
      leaseId: randomUUID(),
      ownerRef: input.ownerRef,
      requestId: input.requestId,
      generation: input.generation ?? this.generation,
      state: "active",
      tokenHash: hashToken(token),
      executions: [],
      createdAt: now,
      updatedAt: now,
    };
    state.leases.push(record);
    this.write(state);
    return { granted: true, leaseId: record.leaseId, token, record };
  }

  release(input: { leaseId: string; token: string }): boolean {
    const state = this.read();
    const lease = state.leases.find((entry) => entry.leaseId === input.leaseId && entry.state === "active");
    if (lease === undefined) throw new ActivityError("LEASE_NOT_FOUND", `lease not found: ${input.leaseId}`);
    if (lease.tokenHash !== hashToken(input.token)) throw new ActivityError("LEASE_TOKEN", "lease token does not match");
    lease.state = "released";
    lease.updatedAt = Date.now();
    this.write(state);
    return true;
  }

  /** 仅收尾恢复：不签发新租约，只关闭原 lease；清理或绑定不明时保留。 */
  recoverRelease(input: { leaseId: string; requestId: string }): LeaseRecord {
    const state = this.read();
    const lease = state.leases.find((entry) => entry.leaseId === input.leaseId);
    if (lease === undefined) throw new ActivityError("LEASE_NOT_FOUND", `lease not found: ${input.leaseId}`);
    if (lease.requestId !== input.requestId) throw new ActivityError("LEASE_ACTIVE", "release requestId mismatch");
    if (lease.state === "released") return lease;
    if (state.executions.some((record) => record.state !== "finished" || record.cleanup !== "confirmed")) {
      throw new ActivityError("LEASE_CLEANUP_UNKNOWN", "executions are not confirmed clean");
    }
    lease.state = "released";
    lease.updatedAt = Date.now();
    this.write(state);
    return lease;
  }

  private updateExecution(executionId: string, update: (record: ExecutionRecord) => ExecutionRecord): ExecutionRecord {
    const state = this.read();
    const index = state.executions.findIndex((record) => record.executionId === executionId);
    if (index < 0) throw new ActivityError("LEASE_NOT_FOUND", `execution not found: ${executionId}`);
    const updated = update(state.executions[index] as ExecutionRecord);
    state.executions[index] = updated;
    this.write(state);
    return updated;
  }

  private read(): StateFile {
    if (!existsSync(this.file)) return { version: 1, executions: [], leases: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      throw new ActivityError("ACTIVITY_CORRUPT", "activity state is not valid JSON");
    }
    const state = parsed as Partial<StateFile>;
    if (state.version !== 1 || !Array.isArray(state.executions) || !Array.isArray(state.leases)) {
      throw new ActivityError("ACTIVITY_CORRUPT", "activity state shape is invalid");
    }
    return { version: 1, executions: state.executions as ExecutionRecord[], leases: state.leases as LeaseRecord[] };
  }

  private write(state: StateFile): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = path.join(this.dir, `.activity-${randomUUID()}.tmp`);
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.file);
      fsyncDir(this.dir);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* best effort */ }
      throw error;
    }
  }
}
