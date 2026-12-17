import { describe, expect, test } from "bun:test";
import { parseMarkingArgs } from "./history-media-marking.js";

describe("mark-history-media-unavailable arguments", () => {
  test("defaults to a dry run", () => {
    expect(parseMarkingArgs([]).mode).toBe("dry-run");
  });

  test("apply and revert require an id file", () => {
    expect(() => parseMarkingArgs(["--apply"])).toThrow("--ids-file");
    expect(() => parseMarkingArgs(["--revert"])).toThrow("--ids-file");
    expect(
      parseMarkingArgs(["--apply", "--ids-file", "/tmp/ids.json"]),
    ).toMatchObject({
      mode: "apply",
      idsFile: "/tmp/ids.json",
    });
  });

  test("rejects conflicting modes and unknown flags", () => {
    expect(() =>
      parseMarkingArgs(["--apply", "--revert", "--ids-file", "x"]),
    ).toThrow("Choose one");
    expect(() => parseMarkingArgs(["--force"])).toThrow("Unknown argument");
    expect(() => parseMarkingArgs(["--batch-size", "0"])).toThrow();
  });
});
