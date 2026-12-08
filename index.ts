import { randomUUID } from "node:crypto";
import { homedir } from "node:os";

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createBashToolDefinition,
  createLocalBashOperations,
  type BashSpawnContext,
  type BashToolOptions,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

import { createApprovalPrompt } from "./src/dialog.ts";
import { createBashSpawnHook } from "./src/bash-hook.ts";
import { verifyFinalBinding } from "./src/binding.ts";
import { ApprovalGate, type ApprovalAuthorization, type ApprovalRequest } from "./src/gate.ts";
import { parsePolicyConfig } from "./src/policy-config.ts";
import { evaluatePolicy } from "./src/policy-rules.ts";
import { uvGuard } from "./src/uv-guard.ts";
import { ACTIVITY_REQUEST, ActivityError, ExecutionActivityStore, activityReplyTopic } from "./src/execution-activity.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_ARM_MS = 500;
const MAX_PENDING = 16;
const MAX_COMMAND_LINES = 8;

type CommandGuard = (command: string) => string | undefined;

export default function approvalGateExtension(pi: ExtensionAPI): void {
  pi.registerFlag("approval-timeout-ms", {
    description: "Pending bash approval timeout in milliseconds",
    type: "string",
  });
  pi.registerFlag("approval-arm-ms", {
    description: "Confirmation arm delay for Allow once",
    type: "string",
  });
  pi.registerFlag("approval-ui", {
    description: "Approval dialog style (native by default; panel optional)",
    type: "string",
  });
  pi.registerFlag("approval-guard", {
    description: "Command guard before approval (uv)",
    type: "string",
  });

  const promptOptions = () => ({
    armMs: numberFlag(pi, "approval-arm-ms", "PI_APPROVAL_ARM_MS", DEFAULT_ARM_MS),
    maxCommandLines: MAX_COMMAND_LINES,
    ...(pi.getFlag("approval-ui") === "panel" ? {} : { ui: "native" as const }),
  });

  /** Resolved per call: flags and settings are only readable after the extension loads. */
  const commandGuard = (): CommandGuard | undefined => {
    if (pi.getFlag("approval-guard") === "uv") return uvGuard;
    const settings = pi.getSettings() as { approvalGate?: { guard?: unknown } } | undefined;
    return settings?.approvalGate?.guard === "uv" ? uvGuard : undefined;
  };

  /** Also resolved per call, so a settings.json edit applies to the next command. */
  const policyConfig = () => parsePolicyConfig(approvalGateSettings(pi)).config;

  const timeoutMs = () =>
    numberFlag(pi, "approval-timeout-ms", "PI_APPROVAL_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);
  const gate = new ApprovalGate({ timeoutMs, maxPending: MAX_PENDING });
  let activityStore: ExecutionActivityStore | undefined;
  let activityResolved = false;
  const resolveActivity = (): ExecutionActivityStore | undefined => {
    if (activityStore !== undefined) return activityStore;
    if (activityResolved) return undefined;
    try {
      const settings = approvalGateSettings(pi) as { activity?: unknown } | undefined;
      const enabled = process.env.PI_APPROVAL_ACTIVITY === "1" || settings?.activity === true;
      activityResolved = true;
      if (enabled) {
        activityStore = new ExecutionActivityStore(path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent"), "approval-gate", "activity"));
      }
    } catch {
      // settings 在扩展加载早期不可读；首次真实入口时重试
    }
    return activityStore;
  };
  const selfPath = fileURLToPath(import.meta.url);
  let shadowed = false;

  const template = createBashToolDefinition(process.cwd(), {
    spawnHook: (context) => verifyFinalBinding(undefined, undefined, context, undefined, policyConfig()),
  });
  pi.registerTool({
    ...template,
    executionMode: "sequential",
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const command = params.command;
      const cwd = ctx.cwd;
      const activity = resolveActivity();
      if (activity !== undefined) {
        try {
          if (activity.activeLease() !== undefined) {
            return { content: [{ type: "text", text: "Blocked: managed quiescence lease is active; retry after it is released." }], isError: true, details: undefined };
          }
        } catch {
          return { content: [{ type: "text", text: "Blocked: execution activity state is unreadable." }], isError: true, details: undefined };
        }
      }
      let execution: { executionId: string } | undefined;
      const finishExecution = (cleanup: "confirmed" | "unknown") => {
        if (activity === undefined || execution === undefined) return;
        try { activity.finish(execution.executionId, { cleanup }); } catch { /* keep original outcome */ }
      };
      if (activity !== undefined) {
        try {
          execution = activity.registerPending({ source: "tool_bash", sessionId: ctx.sessionManager.getSessionId(), cwd });
        } catch {
          return { content: [{ type: "text", text: "Blocked: execution activity is unavailable." }], isError: true, details: undefined };
        }
      }
      const shell = shellSettings(pi);
      const guard = commandGuard();
      const finalCommand = shell.commandPrefix ? `${shell.commandPrefix}\n${command}` : command;
      const blocked = guard?.(finalCommand);
      if (blocked !== undefined) {
        finishExecution("confirmed");
        return {
          content: [{ type: "text", text: blocked }],
          isError: true,
          details: undefined,
        };
      }
      const config = policyConfig();
      const verdict = evaluatePolicy(finalCommand, config);
      if (verdict.decision === "deny") {
        finishExecution("confirmed");
        return {
          content: [{
            type: "text",
            text: `${verdict.reason}; command was not executed.`,
          }],
          isError: true,
          details: undefined,
        };
      }
      let authorization: ApprovalAuthorization | undefined;
      let approvalRequest: ApprovalRequest | undefined;
      if (verdict.decision === "prompt") {
        if (ctx.mode !== "tui" || !ctx.hasUI) {
          finishExecution("confirmed");
          return {
            content: [{ type: "text", text: "Blocked by approval gate (deny); command was not executed." }],
            isError: true,
            details: undefined,
          };
        }
        const approved = await gate.request(
          {
            sessionId: ctx.sessionManager.getSessionId(),
            toolCallId,
            toolName: "bash",
            command: finalCommand,
            cwd,
            reason: verdict.reason ?? "policy",
            risk: "high",
          },
          {
            ...(signal === undefined ? {} : { signal }),
            prompt: (request) => createApprovalPrompt(request, ctx, promptOptions()),
          },
        );
        if (approved.decision !== "allow_once" || approved.authorization === undefined) {
          finishExecution("confirmed");
          return {
            content: [{ type: "text", text: `Blocked by approval gate (${approved.decision}); command was not executed.` }],
            isError: true,
            details: undefined,
          };
        }
        authorization = approved.authorization;
        approvalRequest = approved.request;
        if (signal?.aborted) {
          authorization.revoke();
          finishExecution("confirmed");
          return {
            content: [{ type: "text", text: "Blocked by approval gate (cancelled); command was not executed." }],
            isError: true,
            details: undefined,
          };
        }
      }

      const options = bashOptions(shell, createBashSpawnHook({
        guard,
        authorization,
        request: approvalRequest,
        signal,
        config,
      }));
      try {
        if (activity !== undefined && execution !== undefined) {
          try { activity.markRunning(execution.executionId); } catch { finishExecution("unknown"); }
        }
        const result = await createBashToolDefinition(cwd, options).execute(
          toolCallId,
          { ...params, command },
          signal,
          onUpdate,
          ctx,
        );
        finishExecution("confirmed");
        return result;
      } catch (error) {
        finishExecution("unknown");
        throw error;
      } finally {
        authorization?.revoke();
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    resolveActivity();
    const active = pi.getAllTools().find((tool) => tool.name === "bash");
    shadowed = active === undefined || !sameSourceFile(active.sourceInfo.path, selfPath);
    if (shadowed && ctx.hasUI) {
      ctx.ui.notify(
        "approval gate is not active: could not verify the registered bash source; bash is blocked",
        "error",
      );
    }
    const { dropped } = parsePolicyConfig(approvalGateSettings(pi));
    if (dropped > 0 && ctx.hasUI) {
      ctx.ui.notify(
        `approval gate: ignored ${dropped} invalid approvalGate setting(s)`,
        "warning",
      );
    }
  });

  pi.on("tool_call", (event) => {
    if (shadowed && event.toolName === "bash") {
      return { block: true, reason: "approval gate is not active (bash registration shadowed)" };
    }
    return undefined;
  });

  pi.on("user_bash", async (event, ctx) => {
    const activity = resolveActivity();
    if (activity !== undefined) {
      try {
        if (activity.activeLease() !== undefined) {
          return { result: { output: "Blocked: managed quiescence lease is active; retry after it is released.", exitCode: 1, cancelled: true, truncated: false } };
        }
      } catch {
        return { result: { output: "Blocked: execution activity state is unreadable.", exitCode: 1, cancelled: true, truncated: false } };
      }
    }
    let execution: { executionId: string } | undefined;
    const finishExecution = (cleanup: "confirmed" | "unknown") => {
      if (activity === undefined || execution === undefined) return;
      try { activity.finish(execution.executionId, { cleanup }); } catch { /* keep original outcome */ }
    };
    if (activity !== undefined) {
      try {
        execution = activity.registerPending({ source: "user_bash", sessionId: ctx.sessionManager?.getSessionId() ?? "unknown-session", cwd: event.cwd });
      } catch {
        return { result: { output: "Blocked: execution activity is unavailable.", exitCode: 1, cancelled: true, truncated: false } };
      }
    }
    const shell = shellSettings(pi);
    const guard = commandGuard();
    const command = shell.commandPrefix ? `${shell.commandPrefix}\n${event.command}` : event.command;
    const blocked = guard?.(command);
    if (blocked !== undefined) {
      finishExecution("confirmed");
      return {
        result: { output: blocked, exitCode: 1, cancelled: true, truncated: false },
      };
    }
    const config = policyConfig();
    const verdict = evaluatePolicy(command, config);
    if (verdict.decision === "deny") {
      finishExecution("confirmed");
      return {
        result: {
          output: `${verdict.reason}; command was not executed.`,
          exitCode: 1,
          cancelled: true,
          truncated: false,
        },
      };
    }
    let authorization: ApprovalAuthorization | undefined;
    let request: ApprovalRequest | undefined;
    if (verdict.decision === "prompt") {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        finishExecution("confirmed");
        return { result: { output: "Blocked by approval gate (deny); command was not executed.", exitCode: 1, cancelled: true, truncated: false } };
      }
      const approved = await gate.request(
        {
          sessionId: ctx.sessionManager.getSessionId(),
          toolCallId: randomUUID(),
          toolName: "user_bash",
          command,
          cwd: event.cwd,
          reason: verdict.reason ?? "policy",
          risk: "high",
        },
        {
          prompt: (promptRequest) => createApprovalPrompt(promptRequest, ctx, promptOptions()),
        },
      );
      if (approved.decision !== "allow_once" || approved.authorization === undefined) {
        finishExecution("confirmed");
        return {
          result: {
            output: `Blocked by approval gate (${approved.decision}); command was not executed.`,
            exitCode: 1,
            cancelled: true,
            truncated: false,
          },
        };
      }
      authorization = approved.authorization;
      request = approved.request;
    } else if (guard === undefined && activity === undefined) {
      return undefined;
    }

    const local = createLocalBashOperations(shell.shellPath === undefined ? undefined : { shellPath: shell.shellPath });
    return {
      operations: {
        async exec(command: string, cwd: string, options: Parameters<typeof local.exec>[2]) {
          const spawnHook = createBashSpawnHook({
            guard,
            authorization,
            request,
            signal: options.signal,
            config,
          });
          try {
            if (activity !== undefined && execution !== undefined) {
              try { activity.markRunning(execution.executionId); } catch { finishExecution("unknown"); }
            }
            const context = spawnHook({ command, cwd, env: options.env ?? process.env });
            const result = await local.exec(context.command, context.cwd, options);
            finishExecution("confirmed");
            return result;
          } catch (error) {
            finishExecution("unknown");
            throw error;
          } finally {
            authorization?.revoke();
          }
        },
      },
    };
  });

  pi.events?.on(ACTIVITY_REQUEST, (raw: unknown) => {
    void (async () => {
      let id = "";
      try {
        if (raw === null || typeof raw !== "object") throw new Error("invalid request");
        const record = raw as Record<string, unknown>;
        id = typeof record.id === "string" ? record.id : "";
        if (typeof record.method !== "string") throw new Error("method is required");
        if (record.v !== 1) throw new Error("unsupported version");
        const params = record.params !== null && typeof record.params === "object" ? record.params as Record<string, unknown> : {};
        const activity = resolveActivity();
        if (activity === undefined) throw new ActivityError("ACTIVITY_UNAVAILABLE", "execution activity is not enabled");
        let result: unknown;
        switch (record.method) {
          case "hello":
            result = { version: 1, generation: 1, methods: ["hello", "query", "tryAcquire", "release", "recoverRelease"] };
            break;
          case "query":
            result = activity.query();
            break;
          case "tryAcquire":
            result = activity.tryAcquire({
              ownerRef: String(params.ownerRef ?? ""),
              requestId: String(params.requestId ?? ""),
            });
            break;
          case "release":
            result = { released: activity.release({ leaseId: String(params.leaseId ?? ""), token: String(params.token ?? "") }) };
            break;
          case "recoverRelease":
            result = activity.recoverRelease({ leaseId: String(params.leaseId ?? ""), requestId: String(params.requestId ?? "") });
            break;
          default:
            throw new Error(`unknown method: ${String(record.method)}`);
        }
        pi.events?.emit(activityReplyTopic(id), { v: 1, id, ok: true, result });
      } catch (error) {
        pi.events?.emit(activityReplyTopic(id), {
          v: 1,
          id,
          ok: false,
          error: { code: error instanceof ActivityError ? error.code : "INVALID_REQUEST", message: error instanceof Error ? error.message : String(error) },
        });
      }
    })();
  });

  pi.on("session_shutdown", () => gate.cancelAll());
}

function sameSourceFile(actual: string, expected: string): boolean {
  try {
    return realpathSync(actual) === realpathSync(expected);
  } catch {
    return false;
  }
}

interface ShellSettings {
  commandPrefix?: string;
  shellPath?: string;
}

function approvalGateSettings(pi: ExtensionAPI): unknown {
  const raw: unknown = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
  if (typeof raw !== "object" || raw === null) return undefined;
  return (raw as Record<string, unknown>).approvalGate;
}

function shellSettings(pi: ExtensionAPI): ShellSettings {
  const raw: unknown = pi.getSettings();
  if (typeof raw !== "object" || raw === null) return {};
  const record = raw as Record<string, unknown>;
  return {
    ...(typeof record.shellCommandPrefix === "string" && record.shellCommandPrefix.length > 0
      ? { commandPrefix: record.shellCommandPrefix }
      : {}),
    ...(typeof record.shellPath === "string" && record.shellPath.length > 0
      ? { shellPath: record.shellPath }
      : {}),
  };
}

function bashOptions(
  shell: ShellSettings,
  spawnHook: (context: BashSpawnContext) => BashSpawnContext,
): BashToolOptions {
  return {
    spawnHook,
    ...(shell.commandPrefix === undefined ? {} : { commandPrefix: shell.commandPrefix }),
    ...(shell.shellPath === undefined ? {} : { shellPath: shell.shellPath }),
  };
}

function numberFlag(
  pi: ExtensionAPI,
  flag: string,
  env: string,
  fallback: number,
): number {
  const raw = pi.getFlag(flag);
  const value = typeof raw === "string" ? raw : process.env[env];
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, 1), 2_147_483_647);
}
