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

  test("does not copy settings from another Auto mode into Cost", () => {
    const models = [
      {
        id: "auto-smart",
        displayName: "Auto",
        parameters: [
          {
            id: "optimize_for",
            values: [{ value: "balanced" }, { value: "cost" }],
          },
          {
            id: "reasoning_effort",
            values: [{ value: "low" }, { value: "high" }],
          },
        ],
        variants: [
          {
            displayName: "Balanced",
            isDefault: true,
            params: [
              { id: "optimize_for", value: "balanced" },
              { id: "reasoning_effort", value: "high" },
            ],
          },
          {
            displayName: "Cost",
            params: [
              { id: "optimize_for", value: "cost" },
              { id: "reasoning_effort", value: "low" },
            ],
          },
        ],
      },
    ];
    const entry = cursorModels(models)[0];
    const expected = {
      id: "auto-smart",
      params: [{ id: "optimize_for", value: "cost" }],
    };
    expect(entry?.selection).toEqual(expected);
    expect(selectCursorModel(models, "cursor-auto-smart")).toEqual({
      selection: expected,
      reason: null,
    });
    expect(entry?.efforts).toEqual(["low"]);
    expect(selectCursorModel(models, "cursor-auto-smart", "low")).toEqual({
      selection: {
        id: "auto-smart",
        params: [
          { id: "optimize_for", value: "cost" },
          { id: "reasoning_effort", value: "low" },
        ],
      },
      reason: null,
    });
    expect(selectCursorModel(models, "cursor-auto-smart", "high")).toEqual({
      selection: null,
      reason: "unsupported_effort",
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
            params: [
              { id: "fast", value: "false" },
              { id: "reasoning_effort", value: "low" },
            ],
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

  test("allows a standalone reasoning parameter without variants", () => {
    const models = [
      {
        id: "model",
        displayName: "Model",
        parameters: [
          {
            id: "reasoning_effort",
            values: [{ value: "low" }, { value: "high" }],
          },
        ],
      },
    ];
    expect(cursorModels(models)[0]?.efforts).toEqual(["low", "high"]);
    expect(selectCursorModel(models, "cursor-model", "high")).toEqual({
      selection: {
        id: "model",
        params: [{ id: "reasoning_effort", value: "high" }],
      },
      reason: null,
    });
  });

  test("offers only efforts compatible with the default variant's other parameters", () => {
    const models = [
      {
        id: "model",
        displayName: "Model",
        parameters: [
          {
            id: "reasoning_effort",
            values: [{ value: "low" }, { value: "medium" }, { value: "high" }],
          },
        ],
        variants: [
          {
            displayName: "Default",
            isDefault: true,
            params: [
              { id: "fast", value: "false" },
              { id: "reasoning_effort", value: "low" },
            ],
          },
          {
            displayName: "Medium",
            isMaxMode: true,
            params: [
              { id: "fast", value: "false" },
              { id: "reasoning_effort", value: "medium" },
            ],
          },
          {
            displayName: "Fast",
            params: [
              { id: "fast", value: "true" },
              { id: "reasoning_effort", value: "high" },
            ],
          },
        ],
      },
    ];
    expect(cursorModels(models)[0]?.efforts).toEqual(["low", "medium"]);
    expect(selectCursorModel(models, "cursor-model", "high")).toEqual({
      selection: null,
      reason: "unsupported_effort",
    });
    expect(selectCursorModel(models, "cursor-model", "medium")).toEqual({
      selection: {
        id: "model",
        params: [
          { id: "fast", value: "false" },
          { id: "reasoning_effort", value: "medium" },
        ],
        maxMode: true,
      },
      reason: null,
    });
  });

  test("rejects duplicate auto-smart IDs even when cost is unavailable", () => {
    const models = [
      { id: "auto-smart", displayName: "Auto" },
      { id: "auto-smart", displayName: "Auto" },
    ];
    expect(cursorModels(models)).toEqual([
      {
        id: "cursor-auto-smart",
        displayName: "Auto",
        selection: null,
        efforts: [],
        unavailable: "duplicate_id",
      },
    ]);
    expect(selectCursorModel(models, "cursor-auto-smart")).toEqual({
      selection: null,
      reason: "duplicate_id",
    });
  });

  test("rejects duplicate model identifiers", () => {
    const models = [
      { id: "model", displayName: "One" },
      { id: "model", displayName: "Two" },
    ];
    expect(cursorModels(models).map((entry) => entry.unavailable)).toEqual([
      "duplicate_id",
    ]);
    expect(selectCursorModel(models, "cursor-model")).toEqual({
      selection: null,
      reason: "duplicate_id",
    });
  });
});
