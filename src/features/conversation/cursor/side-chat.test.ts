import { describe, expect, test } from "bun:test";

import { Result } from "better-result";

import { createCursorSideChatHistory } from "./side-chat.ts";

describe("Cursor side chat history", () => {
  test("excludes the run active at capture even if it finishes during the read", async () => {
    const identity = { loginId: "login", userId: 1, teamId: 2 };
    const history = createCursorSideChatHistory({
      store: {
        get: () => ({
          worktree: "/work",
          cursor: { ...identity, agentId: "agent" },
        }),
      } as never,
      threadOf: () => ({ model: "cursor-model", cwd: "/work" }),
      liveTurnOf: () => ({ turnId: "turn", record: "running", startedAtMs: 1 }),
      session: {
        withSession: async (fn: (value: unknown) => unknown) =>
          fn({ identity }),
      } as never,
      agents: {
        history: async () =>
          Result.ok([
            {
              run: {
                runId: "done",
                status: "finished",
                turnNumber: 1,
                result: "answer",
              },
              events: [],
            },
            {
              run: {
                runId: "running",
                status: "finished",
                turnNumber: 2,
                result: "too late",
              },
              events: [],
            },
          ]),
      } as never,
    });
    const point = await history.capture("parent");
    expect(point.isOk() && point.value.runIds).toEqual(["done"]);
    if (point.isOk())
      expect((await history.answers(point.value)).unwrap()).toEqual(["answer"]);
  });
});
