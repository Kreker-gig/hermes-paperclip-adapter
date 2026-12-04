/**
 * Unit tests for the UI form → adapterConfig translation.
 *
 * Key contract (review #3): thinking effort must be passed via Hermes's
 * real `--reasoning LEVEL` flag — the previously used `--reasoning-effort`
 * does not exist in the Hermes CLI, so every run using the setting died
 * with "unrecognized arguments".
 */
import { describe, it, expect } from "vitest";

import { buildHermesConfig } from "./build-config.js";
import type { CreateConfigValues } from "@paperclipai/adapter-utils";

function formValues(
  overrides: Partial<CreateConfigValues> = {},
): CreateConfigValues {
  return {
    adapterType: "hermes_local",
    cwd: "",
    promptTemplate: "",
    model: "",
    thinkingEffort: "",
    chrome: false,
    dangerouslySkipPermissions: false,
    search: false,
    dangerouslyBypassSandbox: false,
    command: "",
    args: "",
    extraArgs: "",
    envVars: "",
    envBindings: {},
    url: "",
    bootstrapPrompt: "",
    maxTurnsPerRun: 0,
    heartbeatEnabled: false,
    intervalSec: 0,
    ...overrides,
  };
}

describe("buildHermesConfig", () => {
  it("passes thinking effort via the --reasoning flag", () => {
    const ac = buildHermesConfig(formValues({ thinkingEffort: "high" }));
    expect(ac.extraArgs).toEqual(["--reasoning", "high"]);
  });

  it("trims the thinking effort value", () => {
    const ac = buildHermesConfig(formValues({ thinkingEffort: " high " }));
    expect(ac.extraArgs).toEqual(["--reasoning", "high"]);
  });

  it("appends the reasoning flag to user-provided extraArgs", () => {
    const ac = buildHermesConfig(
      formValues({ extraArgs: "--checkpoints", thinkingEffort: "medium" }),
    );
    expect(ac.extraArgs).toEqual(["--checkpoints", "--reasoning", "medium"]);
  });

  it("omits extraArgs entirely when nothing is set", () => {
    const ac = buildHermesConfig(formValues());
    expect(ac.extraArgs).toBeUndefined();
  });

  it("passes model, cwd and command through when set", () => {
    const ac = buildHermesConfig(
      formValues({
        model: "anthropic/claude-sonnet-4",
        cwd: "/srv/repo",
        command: "hermes",
      }),
    );
    expect(ac.model).toBe("anthropic/claude-sonnet-4");
    expect(ac.cwd).toBe("/srv/repo");
    expect(ac.hermesCommand).toBe("hermes");
  });

  it("scales timeout with maxTurnsPerRun but never below the default", () => {
    const small = buildHermesConfig(formValues({ maxTurnsPerRun: 10 }));
    expect(small.timeoutSec).toBe(1800);

    const large = buildHermesConfig(formValues({ maxTurnsPerRun: 200 }));
    expect(large.timeoutSec).toBe(4000);
    expect(large.maxTurnsPerRun).toBe(200);
  });

  it("enables session persistence by default", () => {
    expect(buildHermesConfig(formValues()).persistSession).toBe(true);
  });
});