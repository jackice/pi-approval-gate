import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import approvalGateExtension from "../index.ts";
import { ACTIVITY_REQUEST, ExecutionActivityStore, activityReplyTopic } from "../src/execution-activity.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

let dir: string;
let previousAgentDir: string | undefined;
let previousActivity: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-extension-activity-"));
  previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  previousActivity = process.env.PI_APPROVAL_ACTIVITY;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.PI_APPROVAL_ACTIVITY = "1";
});

afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousActivity === undefined) delete process.env.PI_APPROVAL_ACTIVITY;
  else process.env.PI_APPROVAL_ACTIVITY = previousActivity;
  rmSync(dir, { recursive: true, force: true });
});

function harness(overrides: { getSettings?: () => unknown } = {}) {
  const handlers = new Map<string, Handler>();
  const tools: Array<{ name: string; execute: (...args: never[]) => Promise<unknown> }> = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const api = {
    on(event: string, handler: Handler) { handlers.set(event, handler); },
    registerFlag: vi.fn(),
    registerTool: (tool: { name: string; execute: (...args: never[]) => Promise<unknown> }) => { tools.push(tool); },
    getFlag: () => undefined,
    getSettings: overrides.getSettings ?? (() => ({})),
    getAllTools: () => [{ name: "bash", sourceInfo: { path: "" } }],
    events: {
      on(topic: string, handler: (payload: unknown) => void) { listeners.set(topic, handler); },
      emit(topic: string, payload: unknown) { listeners.get(topic)?.(payload); },
    },
  } as unknown as ExtensionAPI;
  approvalGateExtension(api);
  return { handlers, tools, listeners };
}

const ctx = {
  mode: "tui",
  hasUI: true,
  cwd: "/tmp",
  sessionManager: { getSessionId: () => "session-1" },
  ui: {},
} as unknown as ExtensionContext;

it("loads when settings are unavailable and resolves activity lazily", async () => {
  delete process.env.PI_APPROVAL_ACTIVITY;
  let runtimeReady = false;
  let settingsCalls = 0;
  const { handlers } = harness({
    getSettings: () => {
      settingsCalls += 1;
      if (!runtimeReady) throw new Error("Extension runtime not initialized");
      return { approvalGate: { activity: true } };
    },
  });
  expect(settingsCalls).toBe(0);
  runtimeReady = true;
  const result = await handlers.get("user_bash")?.({ command: "printf lazy-activity", cwd: "/tmp" }, ctx) as { operations?: { exec: (command: string, cwd: string, options: { env?: NodeJS.ProcessEnv }) => Promise<unknown> } };
  expect(result.operations).toBeDefined();
  const store = new ExecutionActivityStore(join(dir, "approval-gate", "activity"));
  expect(store.query().busy).toBe(true);
  const output = await result.operations?.exec("printf lazy-activity", "/tmp", { env: process.env, onData: () => undefined } as never);
  expect(output).toMatchObject({ exitCode: 0 });
  expect(store.query().busy).toBe(false);
});

it("wraps the no-guard no-approval user_bash branch with activity and owns execution", async () => {
  const { handlers } = harness();
  const store = new ExecutionActivityStore(join(dir, "approval-gate", "activity"));
  const result = await handlers.get("user_bash")?.({ command: "printf h2-activity", cwd: "/tmp" }, ctx) as { operations?: { exec: (command: string, cwd: string, options: { env?: NodeJS.ProcessEnv }) => Promise<unknown> } };
  expect(result.operations).toBeDefined();
  expect(store.query().busy).toBe(true);
  const output = await result.operations?.exec("printf h2-activity", "/tmp", { env: process.env, onData: () => undefined } as never);
  expect(output).toMatchObject({ exitCode: 0 });
  expect(store.query().busy).toBe(false);
});

it("blocks both bash entries while a quiescence lease is active", async () => {
  const { handlers, tools } = harness();
  const store = new ExecutionActivityStore(join(dir, "approval-gate", "activity"));
  const granted = store.tryAcquire({ ownerRef: "workflow", requestId: "req-1" });
  expect(granted.granted).toBe(true);
  const user = await handlers.get("user_bash")?.({ command: "printf blocked", cwd: "/tmp" }, ctx);
  expect(user).toMatchObject({ result: { cancelled: true } });
  const bash = tools.find((tool) => tool.name === "bash");
  const toolResult = await bash?.execute("call-1" as never, { command: "printf blocked" } as never, undefined as never, undefined as never, ctx as never);
  expect(toolResult).toMatchObject({ isError: true });
});

it("serves query/tryAcquire/release over the public activity protocol", async () => {
  const { listeners } = harness();
  const request = (id: string, method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve) => {
    listeners.get(activityReplyTopic(id)) ?? listeners.set(activityReplyTopic(id), (payload) => resolve(payload as Record<string, unknown>));
    listeners.get(ACTIVITY_REQUEST)?.({ v: 1, id, method, params });
  });
  const hello = await request("1", "hello");
  expect(hello).toMatchObject({ ok: true, result: { version: 1 } });
  const query = await request("2", "query");
  expect(query).toMatchObject({ ok: true, result: { busy: false } });
  const granted = await request("3", "tryAcquire", { ownerRef: "workflow", requestId: "req-1" });
  expect(granted).toMatchObject({ ok: true, result: { granted: true } });
  const lease = (granted.result as { leaseId: string; token: string });
  const released = await request("4", "release", { leaseId: lease.leaseId, token: lease.token });
  expect(released).toMatchObject({ ok: true, result: { released: true } });
});

it("keeps an approval-in-flight command busy across reload", async () => {
  const { handlers } = harness();
  const store = new ExecutionActivityStore(join(dir, "approval-gate", "activity"));
  const { promise, resolve } = Promise.withResolvers<"deny" | "allow_once">();
  const approvalCtx = {
    mode: "tui",
    hasUI: true,
    cwd: "/tmp",
    sessionManager: { getSessionId: () => "session-1" },
    ui: { custom: () => promise },
  } as unknown as ExtensionContext;
  const pending = handlers.get("user_bash")?.({ command: "rm -rf /tmp/activity-fixture", cwd: "/tmp" }, approvalCtx);
  await new Promise((tick) => setTimeout(tick, 10));
  expect(store.query().busy).toBe(true);
  const reloaded = new ExecutionActivityStore(join(dir, "approval-gate", "activity"));
  expect(reloaded.tryAcquire({ ownerRef: "workflow", requestId: "req-1" })).toEqual({ granted: false, reason: "busy" });
  resolve("deny");
  await expect(pending).resolves.toMatchObject({ result: { cancelled: true } });
  expect(reloaded.query().busy).toBe(false);
});
