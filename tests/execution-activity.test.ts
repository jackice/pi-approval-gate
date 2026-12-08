import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ActivityError, ExecutionActivityStore } from "../src/execution-activity.ts";

function store() {
  const dir = mkdtempSync(join(tmpdir(), "gate-activity-"));
  return { dir, activity: new ExecutionActivityStore(dir) };
}

describe("ExecutionActivityStore", () => {
  it("blocks lease grants while a command is pending or running", () => {
    const { dir, activity } = store();
    try {
      const pending = activity.registerPending({ source: "tool_bash", sessionId: "s1", cwd: "/tmp" });
      expect(activity.query().busy).toBe(true);
      expect(activity.tryAcquire({ ownerRef: "flow", requestId: "req-1" })).toEqual({ granted: false, reason: "busy" });
      activity.markRunning(pending.executionId);
      expect(activity.tryAcquire({ ownerRef: "flow", requestId: "req-1" })).toEqual({ granted: false, reason: "busy" });
      activity.finish(pending.executionId, { cleanup: "confirmed" });
      expect(activity.query().busy).toBe(false);
      expect(activity.tryAcquire({ ownerRef: "flow", requestId: "req-1" }).granted).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps unknown cleanup as busy and requires exact release token", () => {
    const { dir, activity } = store();
    try {
      const execution = activity.registerPending({ source: "user_bash", sessionId: "s1", cwd: "/tmp" });
      activity.finish(execution.executionId, { cleanup: "unknown" });
      expect(activity.query().busy).toBe(true);
      expect(activity.tryAcquire({ ownerRef: "flow", requestId: "r" })).toEqual({ granted: false, reason: "busy" });

      activity.finish(execution.executionId, { cleanup: "confirmed" });
      const granted = activity.tryAcquire({ ownerRef: "flow", requestId: "r" });
      expect(granted.granted).toBe(true);
      if (!granted.granted) return;
      expect(activity.tryAcquire({ ownerRef: "flow", requestId: "r2" })).toEqual({ granted: false, reason: "lease_active" });
      expect(() => activity.release({ leaseId: granted.leaseId, token: "wrong" })).toThrow(ActivityError);
      expect(activity.release({ leaseId: granted.leaseId, token: granted.token })).toBe(true);
      expect(activity.query().busy).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists leases across reload and supports finish-only recovery", () => {
    const { dir, activity } = store();
    try {
      const granted = activity.tryAcquire({ ownerRef: "flow", requestId: "req-1" });
      expect(granted.granted).toBe(true);
      if (!granted.granted) return;
      const reloaded = new ExecutionActivityStore(dir);
      expect(reloaded.activeLease()?.leaseId).toBe(granted.leaseId);
      expect(reloaded.tryAcquire({ ownerRef: "flow", requestId: "req-2" })).toEqual({ granted: false, reason: "lease_active" });
      const recovered = reloaded.recoverRelease({ leaseId: granted.leaseId, requestId: "req-1" });
      expect(recovered.state).toBe("released");
      expect(reloaded.query().busy).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses recovery when cleanup or binding is unknown", () => {
    const { dir, activity } = store();
    try {
      const granted = activity.tryAcquire({ ownerRef: "flow", requestId: "req-1" });
      expect(granted.granted).toBe(true);
      if (!granted.granted) return;
      const execution = activity.registerPending({ source: "tool_bash", sessionId: "s1", cwd: "/tmp" });
      activity.finish(execution.executionId, { cleanup: "unknown" });
      expect(() => activity.recoverRelease({ leaseId: granted.leaseId, requestId: "req-1" })).toThrow(/clean/);
      expect(() => activity.recoverRelease({ leaseId: granted.leaseId, requestId: "other" })).toThrow(/requestId/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed on corrupt state", () => {
    const { dir, activity } = store();
    try {
      writeFileSync(join(dir, "activity.json"), "{not json");
      expect(() => activity.query()).toThrow(ActivityError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
