/**
 * Unit tests for environment-check helpers.
 *
 * Key contract (review #6): the adapter passes --source/--yolo/--max-turns
 * to `hermes chat`; older Hermes builds reject unknown flags with
 * "unrecognized arguments" and every run fails. testEnvironment must detect
 * that up front instead of at first heartbeat.
 */
import { describe, it, expect } from "vitest";

import { findMissingCliFlags } from "./test.js";

describe("findMissingCliFlags", () => {
  it("returns no missing flags when help output lists them all", () => {
    const help = [
      "-q, --query QUERY    single query (non-interactive)",
      "-Q, --quiet          quiet mode",
      "--provider PROVIDER  inference provider",
      "--source SOURCE      session source tag",
      "--yolo               bypass approvals",
      "--max-turns N        max tool-calling turns",
    ].join("\n");
    expect(findMissingCliFlags(help)).toEqual([]);
  });

  it("reports flags missing from old help output", () => {
    const help = ["-q, --query QUERY", "-Q, --quiet"].join("\n");
    const missing = findMissingCliFlags(help);
    expect(missing).toContain("--source");
    expect(missing).toContain("--max-turns");
    expect(missing).toContain("--provider");
    expect(missing).not.toContain("--query");
    expect(missing).not.toContain("--quiet");
    // --yolo is not in the default required list — checkCliFlagSupport
    // appends it only when the yolo config option is enabled.
    expect(missing).not.toContain("--yolo");
  });

  it("honours a custom required-flag list (e.g. --yolo when enabled)", () => {
    expect(
      findMissingCliFlags("--source only", ["--source", "--custom"]),
    ).toEqual(["--custom"]);
    expect(findMissingCliFlags("--source", ["--source", "--yolo"])).toEqual([
      "--yolo",
    ]);
  });
});