import { describe, expect, test } from "bun:test";

import { Result } from "better-result";

import { readCursorHistory } from "./history.ts";

describe("Cursor history ownership", () => {
  test("refuses another account before reading the store", async () => {
    let reads = 0;
    const store = {
      get: () => ({
        worktree: "/work",
        cursor: { agentId: "agent", loginId: "old", userId: 1, teamId: 2 },
      }),
    };
    const session = {
      withSession: async (fn: (value: unknown) => unknown) =>
        fn({ identity: { loginId: "new", userId: 1, teamId: 2 } }),
    };
    const agents = {
      history: async () => {
        reads++;
        return Result.ok([]);
      },
    };
    const result = await readCursorHistory(
      "thread",
      store as never,
      session as never,
      agents as never,
    );
    expect(result.isErr()).toBe(true);
    expect(reads).toBe(0);
  });

  test("does not return history if the account changes during the read", async () => {
    const store = {
      get: () => ({
        worktree: "/work",
        cursor: { agentId: "agent", loginId: "login", userId: 1, teamId: 2 },
      }),
    };
    let calls = 0;
    const session = {
      withSession: async (fn: (value: unknown) => unknown) =>
        fn({
          identity: {
            loginId: ++calls === 1 ? "login" : "new",
            userId: 1,
            teamId: 2,
          },
        }),
    };
    const agents = { history: async () => Result.ok([]) };
    const result = await readCursorHistory(
      "thread",
      store as never,
      session as never,
      agents as never,
    );
    expect(result.isErr()).toBe(true);
    expect(calls).toBe(2);
  });
});
