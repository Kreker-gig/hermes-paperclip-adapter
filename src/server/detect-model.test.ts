/**
 * Unit tests for provider detection and resolution.
 *
 * Key contract (review #4): hermes accepts user-defined providers from
 * config.yaml `providers:`, so resolveProvider must pass explicit and
 * detected provider names through as-is — the VALID_PROVIDERS list is
 * informational only and must never gate them. Gating on it silently
 * dropped custom providers and misrouted runs.
 */
import { describe, it, expect } from "vitest";

import {
  resolveProvider,
  inferProviderFromModel,
  parseModelFromConfig,
} from "./detect-model.js";

describe("resolveProvider", () => {
  it("accepts a user-defined explicit provider that is not in the built-in list", () => {
    // Regression: "my-vllm" used to be silently dropped by the
    // VALID_PROVIDERS whitelist and fall through to model inference.
    expect(
      resolveProvider({ explicitProvider: "my-vllm", model: "llama-3" }),
    ).toEqual({ provider: "my-vllm", resolvedFrom: "adapterConfig" });
  });

  it("trims whitespace from the explicit provider", () => {
    expect(
      resolveProvider({ explicitProvider: "  anthropic  " }),
    ).toEqual({ provider: "anthropic", resolvedFrom: "adapterConfig" });
  });

  it("prefers the explicit provider over detection and inference", () => {
    expect(
      resolveProvider({
        explicitProvider: "zai",
        detectedProvider: "copilot",
        detectedModel: "gpt-5.4",
        model: "claude-sonnet-4",
      }),
    ).toEqual({ provider: "zai", resolvedFrom: "adapterConfig" });
  });

  it("uses the detected provider when its model matches (case-insensitive)", () => {
    expect(
      resolveProvider({
        detectedProvider: "copilot",
        detectedModel: "gpt-5.4",
        model: "GPT-5.4",
      }),
    ).toEqual({ provider: "copilot", resolvedFrom: "hermesConfig" });
  });

  it("accepts a user-defined detected provider when the model matches", () => {
    expect(
      resolveProvider({
        detectedProvider: "my-vllm",
        detectedModel: "llama-3-70b",
        model: "llama-3-70b",
      }),
    ).toEqual({ provider: "my-vllm", resolvedFrom: "hermesConfig" });
  });

  it("ignores the detected provider when the model differs", () => {
    expect(
      resolveProvider({
        detectedProvider: "copilot",
        detectedModel: "gpt-5.4",
        model: "claude-sonnet-4",
      }),
    ).toEqual({ provider: "anthropic", resolvedFrom: "modelInference" });
  });

  it("infers from the model name prefix", () => {
    expect(inferProviderFromModel("gpt-4-turbo")).toBe("openai-codex");
    expect(inferProviderFromModel("claude-sonnet-4")).toBe("anthropic");
    expect(inferProviderFromModel("glm-4.7")).toBe("zai");
    expect(inferProviderFromModel("anthropic/claude-sonnet-4")).toBe(
      "anthropic",
    );
  });

  it("maps org-scoped huggingface models to the huggingface provider", () => {
    // Regression: the "huggingface/" hint matched only against the bare
    // name (org prefix stripped), so it was dead code.
    expect(inferProviderFromModel("huggingface/meta-llama")).toBe(
      "huggingface",
    );
  });

  it("falls back to auto for unknown models", () => {
    expect(
      resolveProvider({ model: "mystery-model-9000" }),
    ).toEqual({ provider: "auto", resolvedFrom: "auto" });
  });

  it("falls back to auto when nothing is configured (no model, no provider)", () => {
    expect(resolveProvider({})).toEqual({
      provider: "auto",
      resolvedFrom: "auto",
    });
  });
});

describe("parseModelFromConfig", () => {
  it("extracts model settings from the model: section", () => {
    const parsed = parseModelFromConfig(
      [
        "agent:",
        "  name: test",
        "model:",
        "  default: gpt-5.4",
        "  provider: copilot",
        "  base_url: https://api.githubcopilot.com",
        "  api_mode: codex_responses",
        "other: value",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      model: "gpt-5.4",
      provider: "copilot",
      baseUrl: "https://api.githubcopilot.com",
      apiMode: "codex_responses",
      source: "config",
    });
  });

  it("returns null when no default model is set", () => {
    expect(parseModelFromConfig("agent:\n  name: test\n")).toBeNull();
  });

  it("strips inline comments and quotes", () => {
    const parsed = parseModelFromConfig(
      'model:\n  default: "claude-sonnet-4"  # my default\n',
    );
    expect(parsed?.model).toBe("claude-sonnet-4");
  });
});