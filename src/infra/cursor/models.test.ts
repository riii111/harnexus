import { describe, expect, test } from "bun:test";

import { cursorModels, selectCursorModel } from "./models.ts";

describe("cursorModels", () => {
  test("preserves unknown model families and separates similarly named Claude models", () => {
    const entries = cursorModels([
      { id: "claude-sonnet", displayName: "Claude Sonnet" },
      { id: "new-family", displayName: "New" },
    ]);
    expect(entries.map((entry) => entry.id)).toEqual([
      "cursor-claude-sonnet",
      "cursor-new-family",
    ]);
    expect(entries.map((entry) => entry.efforts)).toEqual([[], []]);
  });

  test("requires explicit cost availability for auto-smart", () => {
    const noCost = [{ id: "auto-smart", displayName: "Auto" }];
    const cost = [
      {
        id: "auto-smart",
        displayName: "Auto",
        parameters: [
          {
            id: "optimize_for",
            values: [{ value: "cost" }, { value: "quality" }],
          },
        ],
      },
    ];
    expect(selectCursorModel(noCost, "cursor-auto-smart")).toEqual({
      selection: null,
      reason: "cost_unavailable",
    });
    expect(selectCursorModel(cost, "cursor-auto-smart")).toEqual({
      selection: {
        id: "auto-smart",
        params: [{ id: "optimize_for", value: "cost" }],
      },
      reason: null,
    });
  });

  test("preserves default parameters and rejects unknown or duplicate effort values", () => {
    const models = [
      {
        id: "model",
        displayName: "Model",
        parameters: [
          {
            id: "reasoning_effort",
            values: [
              { value: "low" },
              { value: "high" },
              { value: "high" },
              { value: "unknown" },
            ],
          },
        ],
        variants: [
          {
            displayName: "Default",
            isDefault: true,
            params: [{ id: "fast", value: "false" }],
          },
        ],
      },
    ];
    expect(cursorModels(models)[0]?.efforts).toEqual(["low"]);
    expect(selectCursorModel(models, "cursor-model", "low")).toEqual({
      selection: {
        id: "model",
        params: [
          { id: "fast", value: "false" },
          { id: "reasoning_effort", value: "low" },
        ],
      },
      reason: null,
    });
    expect(selectCursorModel(models, "cursor-model", "high")).toEqual({
      selection: null,
      reason: "unsupported_effort",
    });
    expect(selectCursorModel(models, "cursor-unknown")).toEqual({
      selection: null,
      reason: "unknown_model",
    });
  });

  test("rejects duplicate model identifiers", () => {
    const models = [
      { id: "model", displayName: "One" },
      { id: "model", displayName: "Two" },
    ];
    expect(cursorModels(models).map((entry) => entry.unavailable)).toEqual([
      "duplicate_id",
      "duplicate_id",
    ]);
    expect(selectCursorModel(models, "cursor-model")).toEqual({
      selection: null,
      reason: "duplicate_id",
    });
  });
});
