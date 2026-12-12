import { describe, expect, test } from "bun:test";

import { Result } from "better-result";

import { createMemoryCronRecord } from "../../../infra/codex/testing/cron-record.ts";
import { createCodexLink } from "../../link/codex-link.ts";
import { createDelegationWatch } from "../../link/delegations.ts";
import { cursorLink } from "./link.ts";

describe("cursorLink", () => {
  test("uses the owning thread for ordinary and autonomous calls in concurrent sessions", async () => {
    const calls: unknown[] = [];
    const a = fixture("thread-a", calls);
    const b = fixture("thread-b", calls);
    await a.tools.send_message_to_thread!.execute(
      { threadId: "parent", prompt: "a" },
      {},
    );
    await b.tools.autonomy_event!.execute(
      { threadId: "parent", generation: "g", eventId: "b", prompt: "b" },
      {},
    );
    expect(calls).toEqual([
      {
        version: 1,
        threadId: "thread-a",
        tool: "send_message_to_thread",
        arguments: { threadId: "parent", prompt: "a" },
      },
      {
        version: 1,
        threadId: "thread-b",
        tool: "autonomy_event",
        arguments: {
          threadId: "parent",
          generation: "g",
          eventId: "b",
          prompt: "b",
        },
      },
    ]);
    expect(await a.tools.current_thread_id!.execute({}, {})).toBe("thread-a");
    expect(await b.tools.current_thread_id!.execute({}, {})).toBe("thread-b");
    expect(Object.keys(a.tools).sort()).toEqual([
      "autonomy_continue",
      "autonomy_delegate",
      "autonomy_event",
      "create_thread",
      "current_thread_id",
      "list_projects",
      "read_thread",
      "send_message_to_thread",
      "wait_threads",
    ]);
  });

  test("refuses ordinary and autonomous writes in plan mode", async () => {
    const calls: unknown[] = [];
    const link = fixture("thread", calls, async () => true, "plan");
    expect(link.tools.send_message_to_thread).toBeUndefined();
    expect(link.tools.create_thread).toBeUndefined();
    expect(link.tools.autonomy_event).toBeUndefined();
    expect(link.tools.autonomy_continue).toBeUndefined();
    expect(link.tools.autonomy_delegate).toBeUndefined();
    await link.tools.read_thread!.execute({ threadId: "parent" }, {});
    expect(calls).toHaveLength(1);
    const fromSocket = await link.raw.call("send_message_to_thread", {
      threadId: "parent",
      prompt: "hi",
    });
    expect(fromSocket.isError).toBe(true);
  });

  test("does not send a write rejected by approval", async () => {
    const calls: unknown[] = [];
    const link = fixture("thread", calls, async () => false);
    const result = await link.tools.send_message_to_thread!.execute(
      { threadId: "parent", prompt: "hi" },
      {},
    );
    expect(JSON.parse(result as string).outcome).toBe("not_sent");
    expect(calls).toEqual([]);
  });

  test("does not send when the SDK cancels a pending approval", async () => {
    const calls: unknown[] = [];
    let answer!: (allowed: boolean) => void;
    const link = fixture(
      "thread",
      calls,
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = link.tools.send_message_to_thread!.execute(
      { threadId: "parent", prompt: "hi" },
      { signal: controller.signal },
    );
    controller.abort();
    expect(JSON.parse((await pending) as string).outcome).toBe("not_sent");
    answer(true);
    expect(calls).toEqual([]);
  });

  test("drops an approved write if the turn stops while approval is pending", async () => {
    const calls: unknown[] = [];
    let answer!: (allowed: boolean) => void;
    const link = fixture(
      "thread",
      calls,
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const pending = link.tools.send_message_to_thread!.execute(
      { threadId: "parent", prompt: "hi" },
      {},
    );
    link.turnLink.stopWrites();
    answer(true);
    expect(JSON.parse((await pending) as string).outcome).toBe("not_sent");
    expect(
      JSON.parse(
        (await link.tools.autonomy_event!.execute(
          { generation: "g", eventId: "e" },
          {},
        )) as string,
      ).outcome,
    ).toBe("not_sent");
    expect(calls).toEqual([]);
  });
});

const fixture = (
  threadId: string,
  calls: unknown[],
  approve = async () => true,
  mode: "plan" | "default" = "default",
) => {
  const link = createCodexLink({
    callerThreadId: threadId,
    store: { get: () => ({}) },
    request: async () => Result.ok({}),
    delegations: createDelegationWatch(),
    codexHome: "/tmp",
    cronRecord: createMemoryCronRecord(),
  });
  return {
    ...cursorLink({
      threadId,
      mode,
      link,
      approve,
      call: async (line) => {
        calls.push(JSON.parse(line));
        return JSON.stringify({ outcome: "done" });
      },
    }),
    raw: link,
  };
};
