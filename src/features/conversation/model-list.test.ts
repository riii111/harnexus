import { describe, expect, test } from "bun:test";

import { withCursorModels } from "./model-list.ts";

const models = [
  {
    id: "cursor-claude-sonnet",
    displayName: "Sonnet via Cursor",
    selection: { id: "claude-sonnet" },
    efforts: [],
    unavailable: null,
  },
  {
    id: "cursor-retired",
    displayName: "Retired",
    selection: null,
    efforts: [],
    unavailable: "retired",
  },
];

describe("withCursorModels", () => {
  test("labels Cursor names once while preserving IDs and other providers", () => {
    const result = withCursorModels(
      { data: [{ id: "claude-sonnet", displayName: "Claude Sonnet 5.5" }] },
      [
        { ...models[0]!, displayName: "Claude Sonnet 5.5" },
        { ...models[0]!, id: "cursor-grok", displayName: "Grok 4.7" },
        { ...models[0]!, id: "cursor-composer", displayName: "Composer 2.5" },
        { ...models[0]!, id: "cursor-cost", displayName: "Auto (Cost)" },
        { ...models[0]!, id: "cursor-marked", displayName: "Already (Cursor)" },
      ],
    );

    expect(
      (
        result.data as { id: string; model?: string; displayName: string }[]
      ).map(({ id, model, displayName }) => [id, model, displayName]),
    ).toEqual([
      ["claude-sonnet", undefined, "Claude Sonnet 5.5"],
      [
        "cursor-claude-sonnet",
        "cursor-claude-sonnet",
        "Claude Sonnet 5.5 (Cursor)",
      ],
      ["cursor-grok", "cursor-grok", "Grok 4.7 (Cursor)"],
      ["cursor-composer", "cursor-composer", "Composer 2.5 (Cursor)"],
      ["cursor-cost", "cursor-cost", "Auto (Cost) (Cursor)"],
      ["cursor-marked", "cursor-marked", "Already (Cursor)"],
    ]);
  });

  test("adds text-only Cursor entries only on the last page", () => {
    const first = { data: [{ id: "claude-sonnet" }], nextCursor: "next" };
    expect(withCursorModels(first, models)).toBe(first);
    const last = withCursorModels(
      { data: [{ id: "claude-sonnet" }], nextCursor: null },
      models,
    );
    expect(last.data).toEqual([
      { id: "claude-sonnet" },
      expect.objectContaining({
        id: "cursor-claude-sonnet",
        inputModalities: ["text"],
        isDefault: false,
        hidden: false,
      }),
      expect.objectContaining({
        id: "cursor-retired",
        inputModalities: ["text"],
        hidden: true,
      }),
    ]);
  });

  test("does not repeat an ID already returned by the server", () => {
    const result = withCursorModels(
      { data: [{ id: "cursor-claude-sonnet" }], nextCursor: null },
      models,
    );
    if (!Array.isArray(result.data))
      return expect.unreachable("missing model list");
    expect(
      result.data.filter(
        (entry: unknown) =>
          typeof entry === "object" &&
          entry !== null &&
          "id" in entry &&
          entry.id === "cursor-claude-sonnet",
      ),
    ).toHaveLength(1);
  });
});
