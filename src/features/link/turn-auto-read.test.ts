import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result, TaggedError } from "better-result";

import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { isObject } from "../../lib/object.ts";
import { type AutoReadEvent, createTurnAutoRead } from "./turn-auto-read.ts";

describe("AI-started turn automatic read", () => {
  test.each([
    { name: "app_tool_create_thread", turnTrigger: "app_tool_create_thread" },
    { name: "app_tool_send_message", turnTrigger: "app_tool_send_message" },
    { name: "scheduled_task", turnTrigger: "scheduled_task" },
    { name: "parent", parentTurnId: "parent" },
    {
      name: "automation_update",
      toolOutput: { name: "automation_update", output: "prompt" },
    },
    { name: "new_tool", toolOutput: { name: "new_tool", output: [] } },
  ])(
    "reads automatic input $name without parsing the message text",
    async (input) => {
      const rig = fixture();
      await rig.auto.observe("turn/start", { threadId: "target", ...input });
      void rig.started();
      rig.completedState();
      expect(await rig.complete()).toBe(true);
      expect(rig.events.at(-1)?.outcome).toBe("marked");
    },
  );

  test.each([
    { turnTrigger: "composer" },
    { turnTrigger: "composer_queue" },
    { turnTrigger: "composer_queue_run_now" },
    { turnTrigger: "remote_ios" },
    { turnTrigger: "remote_android" },
  ])(
    "preserves $turnTrigger even when AI input is steered into the same native turn",
    async ({ turnTrigger }) => {
      const rig = fixture();
      await rig.auto.observe("turn/start", {
        threadId: "target",
        requestId: 1,
        bridge: false,
        turnTrigger,
      });
      void rig.disposition("turn/accepted", 1, "turn");
      void rig.started();
      await rig.auto.observe("turn/start", {
        threadId: "target",
        requestId: 2,
        bridge: false,
        turnTrigger: "app_tool_send_message",
      });
      void rig.disposition("turn/accepted", 2, "turn");
      rig.completedState();
      await rig.complete();
      expect(rig.writes).toEqual([]);
    },
  );

  test.each([{ continuous: true }, { continuous: false }])(
    "reads consecutive AI turns together only when the entire unread range is accounted for (continuous=$continuous)",
    async ({ continuous }) => {
      const rig = fixture();
      await rig.start("create_thread");
      void rig.auto.observe("turn/started", {
        threadId: "target",
        turn: { id: "older" },
      });
      rig.state.firstUnread = { type: "turn", turnId: "older" };
      rig.state.revision = "older";
      await rig.start("send_message_to_thread");
      void rig.started();
      rig.historyCount = 2;
      rig.older = continuous ? "older" : "untracked";
      rig.state.revision = "done";
      expect(await rig.complete()).toBe(continuous);
      expect(rig.writes).toHaveLength(continuous ? 1 : 0);
    },
  );

  test("resumes pending automatic reads on startup without replaying a completed write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "auto-read-"));
    try {
      const path = join(dir, "state");
      const first = fixture(false, path);
      await first.start("send_message_to_thread");
      void first.started();
      const second = fixture(false, path);
      second.completedState();
      await second.auto.observe("initialized", {});
      expect(second.writes).toHaveLength(1);
      const third = fixture(false, path);
      third.completedState();
      await third.auto.observe("initialized", {});
      expect(third.writes).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rechecks a late receipt after the initial read attempts have failed", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.missingRead = true;
    await rig.complete();
    rig.missingRead = false;
    rig.completedState();
    await rig.auto.observe("thread/readState/changed", {
      threadId: "target",
      readState: rig.state,
    });
    expect(rig.writes).toHaveLength(1);
  });

  test("retries a write refused by transport before its send guard ran", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.completedState();
    rig.notSent = true;
    rig.onRetry = () => {
      rig.notSent = false;
    };

    expect(await rig.complete()).toBe(true);
    expect(rig.events.at(-1)?.reason).toBe("ServerRequestNotSent");
    expect(rig.writes).toHaveLength(1);
  });

  test("uses the backing revision for an unprojected local turn", async () => {
    const rig = fixture();
    await rig.bridgeStart(1, "send_message_to_thread");
    void rig.disposition("turn/accepted", 1, "turn");
    void rig.started();
    expect(await rig.complete()).toBe(true);
    expect(rig.writes).toEqual([
      {
        threadId: "target",
        expectedRevision: "before",
        operation: { type: "read" },
      },
    ]);
  });

  test("recovers a missing initial read when the first unread is the accepted native turn", async () => {
    const rig = fixture();
    rig.missingRead = true;
    rig.listed = false;
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.missingRead = false;
    rig.completedState();
    expect(await rig.complete()).toBe(true);
    expect(rig.writes).toHaveLength(1);
  });

  test("reconciles after publication happens beyond the polling window", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    expect(await rig.complete()).toBe(false);
    rig.completedState();
    await rig.auto.observe("thread/readState/changed", {
      threadId: "target",
      readState: rig.state,
    });
    expect(rig.writes).toHaveLength(1);
  }, 10000);

  test("finds Desktop state beyond the first page", async () => {
    const rig = fixture(true);
    rig.secondPage = true;
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.unread = true;
    expect(await rig.complete()).toBe(true);
  });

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

  test("waits for the unread receipt and completed history before writing once", async () => {
    const rig = fixture();
    await rig.start("create_thread");
    void rig.started();
    rig.inProgress = true;
    rig.onRetry = () => {
      if (!rig.state.firstUnread) rig.completedState();
      else rig.inProgress = false;
    };

    expect(await rig.complete()).toBe(true);
    expect(rig.writes).toHaveLength(1);
    expect(rig.events.map(({ outcome, reason }) => [outcome, reason])).toEqual([
      ["retry", "not_published"],
      ["retry", "in_progress"],
      ["recovered", "in_progress"],
    ]);
  });

  test("stops after three failed reads and logs only the failure tag", async () => {
    const rig = fixture();
    await rig.start("send_message_to_thread");
    void rig.started();
    rig.missingRead = true;
    expect(await rig.complete()).toBe(false);
    expect(rig.events.at(-1)).toEqual({
      event: "turn_auto_read",
      stage: "state",
      attempt: 3,
      reason: "ServerRequestRejected",
      outcome: "stopped",
    });
    expect(rig.writes).toEqual([]);
  });

  test("preserves a manual mark on the same turn while history catches up", async () => {
    const rig = fixture();
    await rig.start("create_thread");
    void rig.started();
    rig.completedState();
    rig.inProgress = true;
    rig.onRetry = () => {
      rig.inProgress = false;
      rig.state.revision = "manual";
    };

    expect(await rig.complete()).toBe(false);
    expect(rig.events.at(-1)?.reason).toBe("revision_changed");
    expect(rig.writes).toEqual([]);
  });

  test("honors a manual unread request even before the first receipt appears", async () => {
    const rig = fixture();
    await rig.start("create_thread");
    void rig.started();
    rig.onRetry = () => {
      void rig.auto.observe("thread/readState/update", {
        threadId: "target",
        operation: { type: "unread" },
      });
      rig.completedState();
    };

    expect(await rig.complete()).toBe(false);
    expect(rig.events.at(-1)?.reason).toBe("superseded");
    expect(rig.writes).toEqual([]);
  });

  test("does not resend a timed-out update after a rejected start during the write", async () => {
    const rig = fixture();
    await rig.start("create_thread");
    void rig.started();
    rig.completedState();
    rig.onWrite = () => {
      if (rig.writes.length !== 1) return;
      void rig.bridgeStart(2);
      void rig.disposition("turn/rejected", 2);
    };

    expect(await rig.complete()).toBe(false);
    expect(rig.writes).toHaveLength(1);
    expect(rig.events.at(-1)?.reason).toBe("timeout");
  });

  test("logs a sidebar tool failure when the initial receipt is unavailable", async () => {
    const rig = fixture(true);
    rig.sidebarError = true;
    await rig.start("send_message_to_thread");
    expect(rig.events).toEqual([
      {
        event: "turn_auto_read",
        stage: "baseline",
        reason: "tool_error",
        attempt: 1,
        outcome: "deferred",
      },
    ]);
  });

  test("never retries a failed write", async () => {
    const rig = fixture();
    await rig.start("create_thread");
    void rig.started();
    rig.completedState();
    rig.rejectWrite = true;
    expect(await rig.complete()).toBe(false);
    expect(rig.events).toEqual([
      {
        event: "turn_auto_read",
        stage: "update",
        reason: "ServerRequestRejected",
        attempt: 1,
        outcome: "stopped",
      },
    ]);
    expect(rig.writes).toHaveLength(1);
  });

  test("keeps the AI initiator when another AI message is steered into the active bridge turn", async () => {
    const rig = fixture();
    await rig.bridgeStart(1, "create_thread");
    void rig.disposition("turn/accepted", 1, "turn");
    void rig.started();
    await rig.bridgeStart(2, "send_message_to_thread");
    void rig.disposition("turn/steered", 2);
    rig.completedState();
    expect(await rig.complete()).toBe(true);
    expect(rig.writes).toHaveLength(1);
  });

  test("keeps a user-started bridge turn unread when an AI message is steered into it", async () => {
    const rig = fixture();
    await rig.bridgeStart(1);
    void rig.disposition("turn/accepted", 1, "turn");
    void rig.started();
    await rig.bridgeStart(2, "send_message_to_thread");
    void rig.disposition("turn/steered", 2);
    rig.completedState();
    expect(rig.complete()).toBeUndefined();
    expect(rig.writes).toEqual([]);
  });

  test("keeps the earlier turn unread when a new bridge turn is queued", async () => {
    const rig = fixture();
    await rig.bridgeStart(1, "create_thread");
    void rig.disposition("turn/accepted", 1, "turn");
    void rig.started();
    await rig.bridgeStart(2, "send_message_to_thread");
    void rig.disposition("turn/accepted", 2, "next");
    rig.completedState();
    expect(rig.complete()).toBeUndefined();
    expect(rig.writes).toEqual([]);
  });

  test("resumes the completed turn's read after a pending steer is rejected", async () => {
    const rig = fixture();
    await rig.bridgeStart(1, "create_thread");
    void rig.disposition("turn/accepted", 1, "turn");
    void rig.started();
    await rig.bridgeStart(2, "send_message_to_thread");
    rig.completedState();
    expect(rig.complete()).toBeUndefined();
    expect(await rig.disposition("turn/rejected", 2)).toBe(true);
    expect(rig.writes).toHaveLength(1);
  });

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
    {
      name: "one fresh create",
      tool: "create_thread",
      history: 1,
      first: "create_thread",
      expected: true,
    },
    {
      name: "an existing history",
      tool: "create_thread",
      history: 2,
      first: "create_thread",
      expected: false,
    },
    {
      name: "an existing thread message",
      tool: "send_message_to_thread",
      history: 1,
      first: "send_message_to_thread",
      expected: false,
    },
    {
      name: "a user-started history",
      tool: "create_thread",
      history: 1,
      first: "user",
      expected: false,
    },
  ])(
    "handles an unavailable initial snapshot with $name",
    async ({ tool, history, first, expected }) => {
      const rig = fixture(true);
      rig.listed = false;
      rig.historyCount = history;
      rig.firstInput = first;
      await rig.start(tool);
      void rig.started();
      rig.listed = true;
      rig.unread = true;
      expect((await rig.complete()) === true).toBe(expected);
      expect(rig.writes).toHaveLength(expected ? 1 : 0);
    },
  );

  test("reads a new thread when the initial thread read fails", async () => {
    const rig = fixture(true);
    rig.missingRead = true;
    rig.listed = false;
    await rig.start("create_thread");
    void rig.started();
    rig.missingRead = false;
    rig.listed = true;
    rig.unread = true;
    expect(await rig.complete()).toBe(true);
    expect(rig.writes).toHaveLength(1);
  });

  test("preserves an explicitly unread fresh thread before its first turn", async () => {
    const rig = fixture(true);
    rig.unread = true;
    await rig.start("create_thread");
    void rig.started();
    expect(rig.complete()).toBeUndefined();
    expect(rig.writes).toEqual([]);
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

const fixture = (desktop = false, statePath?: string) => {
  const state: {
    revision: string;
    firstUnread: null | { type: string; turnId?: string };
  } = { revision: "before", firstUnread: null };
  const writes: unknown[] = [];
  const rig = {
    missingRead: false,
    rejectWrite: false,
    notSent: false,
    sidebarError: false,
    onWrite: undefined as (() => void) | undefined,
    inProgress: false,
    events: new Array<AutoReadEvent>(),
    onRetry: (): void => {},
    state,
    writes,
    latest: "turn",
    unread: false,
    listed: true,
    secondPage: false,
    older: "older",
    historyCount: 1,
    firstInput: "create_thread",
  };
  const request: ServerRequest = async (method, params, options) => {
    if (method === "thread/read") {
      if (rig.missingRead)
        return Result.err(
          new MissingThread({ method, code: -1, message: "not found" }),
        );
      return Result.ok({ readState: desktop ? null : state });
    }

    if (method === "thread/turns/list")
      return Result.ok({
        data: [
          {
            id: rig.latest,
            status: rig.inProgress ? "inProgress" : "completed",
            items: [
              rig.firstInput === "user"
                ? { type: "userMessage" }
                : { type: "functionCallOutput", name: rig.firstInput },
            ],
          },
          ...(rig.historyCount > 1
            ? [{ id: rig.older, status: "completed" }]
            : []),
        ],
      });
    if (
      method === "mcpServer/tool/call" &&
      isObject(params) &&
      params.tool === "list_threads"
    ) {
      if (
        rig.secondPage &&
        isObject(params.arguments) &&
        !params.arguments.cursor
      )
        return Result.ok({
          content: [
            {
              type: "text",
              text: JSON.stringify({ threads: [], nextCursor: "more" }),
            },
          ],
        });
      return Result.ok({
        isError: rig.sidebarError,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              threads: rig.listed
                ? [
                    {
                      id: "target",
                      isUnread: rig.unread,
                      status: "idle",
                      kind: "codex",
                      hostId: "local",
                    },
                  ]
                : [],
            }),
          },
        ],
      });
    }

    if (
      method === "thread/readState/update" ||
      (method === "mcpServer/tool/call" &&
        isObject(params) &&
        params.tool === "set_thread_read_state")
    ) {
      if (rig.notSent)
        return Result.err(new NotSent({ method, message: "closed" }));
      const write = () => writes.push(params);
      if (options?.guardWrite) options.guardWrite(write);
      else write();
      if (rig.onWrite) {
        rig.onWrite();
        return Result.err(
          new Timeout({ method, timedOut: true, message: "private" }),
        );
      }

      if (rig.rejectWrite)
        return Result.err(
          new MissingThread({ method, code: -1, message: "private" }),
        );
      return Result.ok({});
    }

    return expect.unreachable(`unexpected request: ${method}`);
  };

  const auto = createTurnAutoRead({
    request,
    statePath,
    log: (event) => {
      rig.events.push(event);
      if (event.outcome === "retry") rig.onRetry();
    },
  });
  return Object.assign(rig, {
    auto,
    start: (name: string) =>
      auto.observe("turn/start", {
        threadId: "target",
        toolOutput: {
          name,
          output:
            "<codex_delegation><source_thread_id>parent</source_thread_id><input>hello</input></codex_delegation>",
        },
      }),
    bridgeStart: (requestId: number, name?: string) =>
      auto.observe("turn/start", {
        threadId: "target",
        requestId,
        bridge: true,
        ...(name
          ? {
              toolOutput: {
                name,
                output:
                  "<codex_delegation><source_thread_id>parent</source_thread_id><input>hello</input></codex_delegation>",
              },
            }
          : {}),
      }),
    disposition: (method: string, requestId: number, turnId?: string) =>
      auto.observe(method, { threadId: "target", requestId, turnId }),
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

class MissingThread extends TaggedError("ServerRequestRejected")<{
  method: string;
  code: number | null;
  message: string;
}> {}

class Timeout extends TaggedError("ServerRequestUnanswered")<{
  method: string;
  timedOut: boolean;
  message: string;
}> {}

class NotSent extends TaggedError("ServerRequestNotSent")<{
  method: string;
  message: string;
}> {}
