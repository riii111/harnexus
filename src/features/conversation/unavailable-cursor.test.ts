import { describe, expect, test } from "bun:test";

import { guardUnavailableCursor } from "./unavailable-cursor.ts";

describe("guardUnavailableCursor", () => {
  test("refuses an explicitly selected Cursor model while state is unavailable", () => {
    const sent: object[] = [];
    const guard = guardUnavailableCursor((message) => sent.push(message));
    const request = Buffer.from(
      JSON.stringify({
        id: 1,
        method: "turn/start",
        params: { collaborationMode: { settings: { model: "cursor-model" } } },
      }),
    );
    expect(guard(request)).toBeNull();
    expect(sent).toEqual([
      {
        id: 1,
        error: {
          code: -32600,
          message: expect.stringContaining("unavailable"),
        },
      },
    ]);
  });

  test("passes other requests unchanged", () => {
    const sent: object[] = [];
    const guard = guardUnavailableCursor((message) => sent.push(message));
    const request = Buffer.from(
      JSON.stringify({
        id: 2,
        method: "turn/start",
        params: { model: "gpt-model" },
      }),
    );
    expect(guard(request)).toBe(request);
    expect(sent).toEqual([]);
  });
});
