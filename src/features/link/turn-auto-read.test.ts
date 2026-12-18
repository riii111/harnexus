import { describe, expect, test } from "bun:test";

import { Result } from "better-result";

import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { isObject } from "../../lib/object.ts";
import { createTurnAutoRead } from "./turn-auto-read.ts";

describe("AI-started turn automatic read", () => {
  test.each([
    { name: "a new worker", tool: "create_thread" },
    {
      name: "a normal request or consultation",
      tool: "send_message_to_thread",
    },
  ])(
    "reads $name after completion without a delivery acknowledgement",
    async ({ tool }) => {
      const rig = fixture();
      await rig.start(tool);
      void rig.started();
      rig.completedState();
      expect(await rig.complete()).toBe(true);
      expect(rig.writes).toEqual([
        {
          expectedRevision: "done",
          operation: { type: "read" },
          threadId: "target",
        },
      ]);
    },
  );

  test("keeps a user-started turn unread", async () => {
    const rig = fixture();
    expect(
      rig.auto.observe("turn/start", {
        threadId: "target",
        input: [{ type: "text", text: "hello" }],
      }),
    ).toBeUndefined();
    void rig.started();
    rig.completedState();
    expect(rig.complete()).toBeUndefined();
    expect(rig.writes).toEqual([]);
  });

  test("keeps an unread mark that predates the AI turn", async () => {
    const rig = fixture();
    rig.state.firstUnread = { type: "threadStart" };
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.completedState();
    expect(rig.complete()).toBeUndefined();
    expect(rig.writes).toEqual([]);
  });

  test("keeps a manual unread mark made during the turn", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.state.firstUnread = { type: "threadStart" };
    expect(await rig.complete()).toBe(false);
    expect(rig.writes).toEqual([]);
  });

  test("keeps the original initiator when the user steers the turn", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    void rig.auto.observe("turn/steer", {
      threadId: "target",
      input: [{ type: "text", text: "more" }],
    });
    rig.completedState();
    expect(await rig.complete()).toBe(true);
  });

  test("does not clear a newer turn or repeat a completed read", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.completedState();
    rig.latest = "newer";
    expect(await rig.complete()).toBe(false);
    expect(rig.complete()).toBeUndefined();
    expect(rig.writes).toEqual([]);
  });

  test("a newer start cancels a pending read before its write", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.completedState();
    const pending = rig.complete();
    void rig.auto.observe("turn/start", { threadId: "target", input: [] });
    expect(await pending).toBe(false);
    expect(rig.writes).toEqual([]);
  });

  test("a manually restored unread mark is not cleared by a repeated completion", async () => {
    const rig = fixture();
    await rig.start("create_thread");
    void rig.started();
    rig.completedState();
    expect(await rig.complete()).toBe(true);
    rig.state.firstUnread = { type: "threadStart" };
    expect(rig.complete()).toBeUndefined();
    expect(rig.writes).toHaveLength(1);
  });

  test.each([
    { name: "already unread", unread: true, expected: false },
    { name: "read", unread: false, expected: true },
  ])(
    "Desktop-only state that was $name before start",
    async ({ unread, expected }) => {
      const rig = fixture(true);
      rig.unread = unread;
      await rig.start("send_message_to_thread");
      void rig.started();
      rig.unread = true;
      expect((await rig.complete()) === true).toBe(expected);
      expect(rig.writes).toHaveLength(expected ? 1 : 0);
    },
  );
});

const fixture = (desktop = false) => {
  const state: {
    revision: string;
    firstUnread: null | { type: string; turnId?: string };
  } = { revision: "before", firstUnread: null };
  const writes: unknown[] = [];
  const rig = { state, writes, latest: "turn", unread: false };
  const request: ServerRequest = async (method, params, options) => {
    if (method === "thread/read")
      return Result.ok({ readState: desktop ? null : state });
    if (method === "thread/turns/list")
      return Result.ok({ data: [{ id: rig.latest, status: "completed" }] });
    if (
      method === "mcpServer/tool/call" &&
      isObject(params) &&
      params.tool === "list_threads"
    )
      return Result.ok({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              threads: [
                {
                  id: "target",
                  isUnread: rig.unread,
                  status: "idle",
                  kind: "codex",
                  hostId: "local",
                },
              ],
            }),
          },
        ],
      });
    if (
      method === "thread/readState/update" ||
      (method === "mcpServer/tool/call" &&
        isObject(params) &&
        params.tool === "set_thread_read_state")
    ) {
      const write = () => writes.push(params);
      if (options?.guardWrite) options.guardWrite(write);
      else write();
      return Result.ok({});
    }

    return expect.unreachable(`unexpected request: ${method}`);
  };

  const auto = createTurnAutoRead({ request });
  return Object.assign(rig, {
    auto,
    start: (name: string) =>
      auto.observe("turn/start", {
        threadId: "target",
        toolOutput: { name, output: "hello" },
      }),
    started: () =>
      auto.observe("turn/started", {
        threadId: "target",
        turn: { id: "turn" },
      }),
    completedState: () => {
      state.revision = "done";
      state.firstUnread = { type: "turn", turnId: "turn" };
    },
    complete: () =>
      auto.observe("turn/completed", {
        threadId: "target",
        turn: { id: "turn", status: "completed" },
      }),
  });
};
