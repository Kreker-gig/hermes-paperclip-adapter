/**
 * Regression tests for the server-side execution path.
 *
 * Covers:
 * - Wake-context resolution: Paperclip passes per-run values (taskId,
 *   commentId, workspace, ...) via `ctx.context`; `ctx.config` holds the
 *   agent's *static* adapterConfig. Reading wake values from adapterConfig
 *   always yields undefined, which silently downgraded every run to the
 *   "no task" heartbeat prompt and ran Hermes in the server's directory.
 * - Model handling: a blank model must NOT be overridden with a forced
 *   default (it used to pin every model-less agent to Anthropic).
 * - The `--yolo` flag is configurable (default on).
 * - stderr is only treated as run-failure evidence when the run actually
 *   failed (non-zero exit / timeout / signal).
 *
 * `runChildProcess` is mocked so no Hermes CLI is required — we assert on
 * the argv/env/cwd the adapter would hand to it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import path from "node:path";

import type { AdapterExecutionContext } from "@paperclipai/adapter-utils";

const mocks = vi.hoisted(() => ({
  runChildProcess: vi.fn(),
  ensureAbsoluteDirectory: vi.fn(),
  detectModel: vi.fn(),
}));

vi.mock("@paperclipai/adapter-utils/server-utils", () => ({
  runChildProcess: mocks.runChildProcess,
  buildPaperclipEnv: (agent: { id: string; companyId: string }) => ({
    PAPERCLIP_AGENT_ID: agent.id,
    PAPERCLIP_COMPANY_ID: agent.companyId,
    PAPERCLIP_API_URL: "http://127.0.0.1:3100",
  }),
  renderTemplate: (template: string, data: Record<string, unknown>) =>
    template.replace(
      /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,
      (_match: string, key: string) => {
        const value = data[key];
        return value === undefined || value === null ? "" : String(value);
      },
    ),
  ensureAbsoluteDirectory: mocks.ensureAbsoluteDirectory,
}));

// Keep ~/.hermes/config.yaml detection out of the test: execute() must not
// depend on the developer machine's Hermes configuration.
vi.mock("./detect-model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./detect-model.js")>();
  return { ...actual, detectModel: mocks.detectModel };
});

import {
  execute,
  resolveWakeContext,
  resolveWorkingDirectory,
} from "./execute.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface CtxOverrides {
  config?: Record<string, unknown>;
  context?: Record<string, unknown>;
  onLog?: AdapterExecutionContext["onLog"];
}

function makeCtx(overrides: CtxOverrides = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Test Agent",
      adapterType: "hermes_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: null,
    },
    config: {},
    context: {},
    onLog: async () => {},
    ...overrides,
  };
}

function hermesOkResult(stdout = "") {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    stdout,
    stderr: "",
    pid: 4242,
    startedAt: "2026-12-04T00:00:00.000Z",
  };
}

function lastRun(): {
  args: string[];
  opts: { cwd: string; env: Record<string, string> };
} {
  const calls = mocks.runChildProcess.mock.calls;
  if (calls.length === 0) throw new Error("runChildProcess was not called");
  const call = calls[calls.length - 1];
  return {
    args: call[2] as string[],
    opts: call[3] as { cwd: string; env: Record<string, string> },
  };
}

function promptFromLastRun(): string {
  const { args } = lastRun();
  expect(args[0]).toBe("chat");
  expect(args[1]).toBe("-q");
  return String(args[2]);
}

beforeEach(() => {
  mocks.runChildProcess.mockReset();
  mocks.runChildProcess.mockResolvedValue(hermesOkResult());
  mocks.ensureAbsoluteDirectory.mockReset();
  mocks.ensureAbsoluteDirectory.mockResolvedValue(undefined);
  mocks.detectModel.mockReset();
  mocks.detectModel.mockResolvedValue(null);
});

// ---------------------------------------------------------------------------
// resolveWakeContext
// ---------------------------------------------------------------------------

describe("resolveWakeContext", () => {
  it("reads task fields from ctx.context (the per-run wake context)", () => {
    const ctx = makeCtx({
      context: {
        taskId: "ISSUE-1",
        taskTitle: "Fix login",
        taskBody: "Detailed instructions",
      },
    });
    const wake = resolveWakeContext(ctx, ctx.config);
    expect(wake.taskId).toBe("ISSUE-1");
    expect(wake.taskTitle).toBe("Fix login");
    expect(wake.taskBody).toBe("Detailed instructions");
  });

  it("accepts issueId as an alias for taskId", () => {
    const ctx = makeCtx({ context: { issueId: "ISSUE-2" } });
    expect(resolveWakeContext(ctx, {}).taskId).toBe("ISSUE-2");
  });

  it("accepts wakeCommentId as an alias for commentId", () => {
    const ctx = makeCtx({ context: { wakeCommentId: "COMMENT-9" } });
    expect(resolveWakeContext(ctx, {}).commentId).toBe("COMMENT-9");
  });

  it("falls back to the static adapterConfig for legacy integrations", () => {
    const ctx = makeCtx({
      config: { taskId: "LEGACY-1", taskTitle: "Old way", wakeReason: "manual" },
    });
    const wake = resolveWakeContext(ctx, ctx.config);
    expect(wake.taskId).toBe("LEGACY-1");
    expect(wake.taskTitle).toBe("Old way");
    expect(wake.wakeReason).toBe("manual");
  });

  it("prefers ctx.context over adapterConfig when both are present", () => {
    const ctx = makeCtx({
      config: { taskId: "OLD", commentId: "OLD-C" },
      context: { taskId: "NEW", commentId: "NEW-C" },
    });
    const wake = resolveWakeContext(ctx, ctx.config);
    expect(wake.taskId).toBe("NEW");
    expect(wake.commentId).toBe("NEW-C");
  });

  it("returns empty values when nothing is set", () => {
    const wake = resolveWakeContext(makeCtx(), {});
    expect(wake.taskId).toBeUndefined();
    expect(wake.taskTitle).toBe("");
    expect(wake.taskBody).toBe("");
    expect(wake.commentId).toBeUndefined();
    expect(wake.wakeReason).toBe("");
    expect(wake.companyName).toBe("");
    expect(wake.projectName).toBe("");
  });
});

// ---------------------------------------------------------------------------
// execute — prompt assembly
// ---------------------------------------------------------------------------

describe("execute — prompt assembly", () => {
  it("renders the assigned-task branch from ctx.context", async () => {
    const ctx = makeCtx({
      context: {
        taskId: "ISSUE-42",
        taskTitle: "Ship the fix",
        taskBody: "Do the thing and report back",
      },
    });
    await execute(ctx);
    const prompt = promptFromLastRun();
    expect(prompt).toContain("Assigned Task");
    expect(prompt).toContain("ISSUE-42");
    expect(prompt).toContain("Ship the fix");
    expect(prompt).toContain("Do the thing and report back");
    expect(prompt).not.toContain("Heartbeat Wake");
  });

  it("renders the heartbeat branch when no task is assigned anywhere", async () => {
    await execute(makeCtx());
    const prompt = promptFromLastRun();
    expect(prompt).toContain("Heartbeat Wake");
    expect(prompt).not.toContain("Assigned Task");
  });

  it("still supports a legacy taskId stored in adapterConfig", async () => {
    const ctx = makeCtx({
      config: { taskId: "LEGACY-7", taskTitle: "Legacy task" },
    });
    await execute(ctx);
    const prompt = promptFromLastRun();
    expect(prompt).toContain("Assigned Task");
    expect(prompt).toContain("LEGACY-7");
    expect(prompt).not.toContain("Heartbeat Wake");
  });

  it("includes the comment section when woken by a comment", async () => {
    const ctx = makeCtx({
      context: {
        taskId: "ISSUE-1",
        commentId: "COMMENT-5",
        wakeReason: "issue_comment_mentioned",
      },
    });
    await execute(ctx);
    const prompt = promptFromLastRun();
    expect(prompt).toContain("Comment on This Issue");
    expect(prompt).toContain("COMMENT-5");
  });

  it("exports wake context to the child process environment", async () => {
    const ctx = makeCtx({
      context: {
        taskId: "ISSUE-8",
        wakeReason: "issue_assigned",
        commentId: "COMMENT-8",
      },
    });
    await execute(ctx);
    const { opts } = lastRun();
    expect(opts.env.PAPERCLIP_TASK_ID).toBe("ISSUE-8");
    expect(opts.env.PAPERCLIP_WAKE_REASON).toBe("issue_assigned");
    expect(opts.env.PAPERCLIP_WAKE_COMMENT_ID).toBe("COMMENT-8");
  });
});

// ---------------------------------------------------------------------------
// resolveWorkingDirectory
// ---------------------------------------------------------------------------

describe("resolveWorkingDirectory", () => {
  it("prefers the per-run workspace from ctx.context.paperclipWorkspace", () => {
    const ctx = makeCtx({
      context: { paperclipWorkspace: { cwd: "/srv/ws-1" } },
    });
    expect(resolveWorkingDirectory(ctx, {})).toBe("/srv/ws-1");
  });

  it("lets an explicit config.cwd override the workspace", () => {
    const ctx = makeCtx({
      config: { cwd: "/srv/explicit" },
      context: { paperclipWorkspace: { cwd: "/srv/ws-1" } },
    });
    expect(resolveWorkingDirectory(ctx, ctx.config)).toBe("/srv/explicit");
  });

  it("falls back to the legacy config.workspaceDir", () => {
    const ctx = makeCtx({ config: { workspaceDir: "/srv/legacy" } });
    expect(resolveWorkingDirectory(ctx, ctx.config)).toBe("/srv/legacy");
  });

  it("resolves relative paths against the server cwd", () => {
    const ctx = makeCtx({ config: { cwd: "relative/dir" } });
    expect(resolveWorkingDirectory(ctx, ctx.config)).toBe(
      path.resolve(process.cwd(), "relative/dir"),
    );
  });

  it("defaults to the server's cwd (absolute) when nothing is configured", () => {
    expect(resolveWorkingDirectory(makeCtx(), {})).toBe(process.cwd());
  });

  it("ignores a non-string workspace cwd", () => {
    const ctx = makeCtx({
      context: { paperclipWorkspace: { cwd: 42 } },
    });
    expect(resolveWorkingDirectory(ctx, {})).toBe(process.cwd());
  });
});

// ---------------------------------------------------------------------------
// execute — working directory
// ---------------------------------------------------------------------------

describe("execute — working directory", () => {
  it("spawns Hermes in the per-run workspace directory", async () => {
    const ctx = makeCtx({
      context: { paperclipWorkspace: { cwd: "/srv/ws-9" } },
    });
    await execute(ctx);
    const { opts } = lastRun();
    expect(opts.cwd).toBe("/srv/ws-9");
    expect(mocks.ensureAbsoluteDirectory).toHaveBeenCalledWith("/srv/ws-9");
  });

  it("logs a warning when the working directory cannot be prepared", async () => {
    mocks.ensureAbsoluteDirectory.mockRejectedValue(
      new Error('Working directory does not exist: "/gone"'),
    );
    const logs: string[] = [];
    const ctx = makeCtx({
      config: { cwd: "/gone" },
      onLog: async (_stream, chunk) => {
        logs.push(chunk);
      },
    });
    await execute(ctx);
    // Preparation failure is non-fatal — the run still proceeds...
    expect(mocks.runChildProcess).toHaveBeenCalled();
    // ...but it is now visible in the run log instead of silently swallowed.
    expect(
      logs.some((line) => line.includes("Warning") && line.includes("/gone")),
    ).toBe(true);
  });
});
// ---------------------------------------------------------------------------
// execute — model handling
// ---------------------------------------------------------------------------

describe("execute — model handling", () => {
  it("omits -m when no model is configured (Hermes uses its own default)", async () => {
    await execute(makeCtx());
    const { args } = lastRun();
    expect(args).not.toContain("-m");
  });

  it("does not force an anthropic provider when no model is configured", async () => {
    // Regression: a forced DEFAULT_MODEL used to pin every model-less agent
    // to claude-sonnet-4 + provider inference "anthropic", which hard-failed
    // for users without an Anthropic key.
    await execute(makeCtx());
    const { args } = lastRun();
    expect(args).not.toContain("--provider");
  });

  it("passes -m when a model is configured", async () => {
    const ctx = makeCtx({ config: { model: "openai/gpt-4o" } });
    await execute(ctx);
    const { args } = lastRun();
    const idx = args.indexOf("-m");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("openai/gpt-4o");
  });

  it("still infers the provider from an explicitly configured model", async () => {
    const ctx = makeCtx({ config: { model: "claude-sonnet-4" } });
    await execute(ctx);
    const { args } = lastRun();
    const idx = args.indexOf("--provider");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("anthropic");
  });

  it("reports the detected Hermes model in the result when model is blank", async () => {
    mocks.detectModel.mockResolvedValue({
      model: "gpt-5.4",
      provider: "copilot",
      baseUrl: "",
      apiMode: "",
      source: "config",
    });
    const result = await execute(makeCtx());
    expect(result.model).toBe("gpt-5.4");
  });
});

// ---------------------------------------------------------------------------
// execute — yolo flag
// ---------------------------------------------------------------------------

describe("execute — yolo flag", () => {
  it("passes --yolo by default", async () => {
    await execute(makeCtx());
    expect(lastRun().args).toContain("--yolo");
  });

  it("omits --yolo when yolo is disabled in config", async () => {
    const ctx = makeCtx({ config: { yolo: false } });
    await execute(ctx);
    expect(lastRun().args).not.toContain("--yolo");
  });
});

// ---------------------------------------------------------------------------
// execute — stderr error extraction
// ---------------------------------------------------------------------------

describe("execute — stderr error extraction", () => {
  it("does not flag a successful run that emitted error-flavored stderr noise", async () => {
    // Regression: plugin-import noise on stderr used to set errorMessage
    // even for exit-0 runs, painting healthy runs red in the Paperclip UI.
    mocks.runChildProcess.mockResolvedValue({
      ...hermesOkResult("All done\nsession_id: sess-1"),
      stderr:
        "Traceback (most recent call last):\nModuleNotFoundError: optional plugin failed to import",
    });
    const result = await execute(makeCtx());
    expect(result.errorMessage).toBeUndefined();
  });

  it("extracts error lines when the run failed (non-zero exit)", async () => {
    mocks.runChildProcess.mockResolvedValue({
      ...hermesOkResult(""),
      exitCode: 2,
      stderr: "Traceback (most recent call last):\nRuntimeError: boom\nINFO: cleanup done",
    });
    const result = await execute(makeCtx());
    expect(result.errorMessage).toContain("RuntimeError: boom");
    expect(result.errorMessage).not.toContain("INFO: cleanup done");
  });

  it("extracts error lines when the run timed out", async () => {
    mocks.runChildProcess.mockResolvedValue({
      ...hermesOkResult(""),
      exitCode: null,
      timedOut: true,
      stderr: "ERROR: execution exceeded timeout",
    });
    const result = await execute(makeCtx());
    expect(result.errorMessage).toContain("ERROR: execution exceeded timeout");
  });
});
