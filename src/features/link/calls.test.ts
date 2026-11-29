import { describe, expect, test } from "bun:test";

import { Result } from "better-result";

import { createAppToolCalls } from "./calls.ts";
import { failureKindOf } from "./results.ts";

describe("createAppToolCalls.write", () => {
  test.each([
    { name: "a turn's write", afterTurn: false, expected: "not_sent" },
    {
      name: "a write left for after the turn",
      afterTurn: true,
      expected: "sent",
    },
  ])(
    "handles $name when stopped while its metadata is loading",
    async ({ afterTurn, expected }) => {
      let release: () => void = () => {};
      let reached: () => void = () => {};
      const waiting = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const requests: string[] = [];
      const calls = createAppToolCalls({
        callerThreadId: "caller",
        store: { get: () => ({}) },
        target: {
          server: "codex_app",
          meta: async () => {
            reached();
            await gate;
            return Result.ok({ meta: {} });
          },
        },
        request: async (_method, params) => {
          requests.push(String((params as { tool: string }).tool));
          return Result.ok({ content: [{ type: "text", text: "created" }] });
        },
      });

      const pending = calls.write("automation_update", {}, [], { afterTurn });
      await waiting;
      calls.stopWrites();
      calls.acceptWrites();
      expect(requests).toEqual([]);
      release();
      const result = await pending;

      expect(String(result.isError ? failureKindOf(result) : "sent")).toBe(
        expected,
      );
      expect(requests).toEqual(afterTurn ? ["automation_update"] : []);
    },
  );
});
