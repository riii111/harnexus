import { describe, expect, test } from "bun:test";

import { checkThread } from "./thread-request.ts";

describe("checkThread", () => {
  test.each([
    {
      name: "Claude to Cursor",
      saved: "claude-model",
      selected: "cursor-model",
    },
    {
      name: "Cursor to Claude",
      saved: "cursor-model",
      selected: "claude-model",
    },
  ])("rejects a backend change from $name", ({ saved, selected }) => {
    const result = checkThread(
      { model: selected },
      { model: saved, cwd: "/work" },
      undefined,
    );
    expect(result.isErr() && result.error.refusal).toBe("backend_change");
  });

  test("keeps the saved Cursor model and directory when omitted", () => {
    const result = checkThread(
      {},
      { model: "cursor-model", cwd: "/work" },
      undefined,
    );
    expect(result.isOk() && result.value).toEqual({
      model: "cursor-model",
      cwd: "/work",
    });
  });
});
