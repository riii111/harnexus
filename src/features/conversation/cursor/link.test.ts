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
    await b.tools.autonomy_send!.execute(
      { threadId: "parent", prompt: "b" },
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
        tool: "autonomy_send",
        arguments: {
          threadId: "parent",
          prompt: "b",
        },
      },
    ]);
    expect(await a.tools.current_thread_id!.execute({}, {})).toBe("thread-a");
    expect(await b.tools.current_thread_id!.execute({}, {})).toBe("thread-b");
    expect(Object.keys(a.tools).sort()).toEqual([
      "autonomy_delegate",
      "autonomy_send",
      "create_thread",
      "current_thread_id",
      "list_projects",
      "read_thread",
      "send_message_to_thread",
      "wait_threads",
    ]);
  });

  test("rejects management fields before forwarding a Cursor send", async () => {
    const calls: unknown[] = [];
    const link = fixture("thread", calls);
    const response = await link.tools.autonomy_send!.execute(
      { threadId: "child", prompt: "review", generation: "g", eventId: "e" },
      {},
    );
    expect(JSON.parse(response as string).outcome).toBe("invalid");
    expect(calls).toEqual([]);
  });

  test("refuses ordinary and autonomous writes in plan mode", async () => {
    const calls: unknown[] = [];
    const link = fixture("thread", calls, { mode: "plan" });
    expect(link.tools.send_message_to_thread).toBeUndefined();
    expect(link.tools.create_thread).toBeUndefined();
    expect(link.tools.autonomy_send).toBeUndefined();
    expect(link.tools.autonomy_delegate).toBeUndefined();
    await link.tools.read_thread!.execute({ threadId: "parent" }, {});
    expect(calls).toHaveLength(1);
    const fromSocket = await link.raw.call("send_message_to_thread", {
      threadId: "parent",
      prompt: "hi",
    });
    expect(fromSocket.isError).toBe(true);
  });

  test.each([
    {
      name: "thread creation after stopping",
      tool: "create_thread",
      end: "stopWrites",
    },
    {
      name: "message sending after stopping",
      tool: "send_message_to_thread",
      end: "stopWrites",
    },
    {
      name: "thread creation after finishing",
      tool: "create_thread",
      end: "finishTurn",
    },
    {
      name: "message sending after finishing",
      tool: "send_message_to_thread",
      end: "finishTurn",
    },
  ] as const)("refuses $name", async ({ tool, end }) => {
    const calls: unknown[] = [];
    const link = fixture("thread", calls);
    link.turnLink[end]();
    const result = await link.tools[tool]!.execute({}, {});
    expect(JSON.parse(result as string).outcome).toBe("not_sent");
    expect(
      JSON.parse((await link.tools.autonomy_send!.execute({}, {})) as string)
        .outcome,
    ).toBe("not_sent");
    expect(calls).toEqual([]);
  });

  test.each([
    { name: "thread creation", tool: "create_thread" },
    { name: "message sending", tool: "send_message_to_thread" },
  ] as const)(
    "refuses $name after cancellation or turn closure",
    async ({ tool }) => {
      const calls: unknown[] = [];
      const controller = new AbortController();
      const turn = new AbortController();
      let open = true;
      const link = fixture("thread", calls, {
        isOpen: () => open,
        turnSignal: turn.signal,
      });
      controller.abort();
      expect(
        JSON.parse(
          (await link.tools[tool]!.execute(
            {},
            { signal: controller.signal },
          )) as string,
        ).outcome,
      ).toBe("not_sent");
      turn.abort();
      expect(
        JSON.parse((await link.tools[tool]!.execute({}, {})) as string).outcome,
      ).toBe("not_sent");
      open = false;
      const closed = fixture("thread", calls, { isOpen: () => open });
      expect(
        JSON.parse((await closed.tools[tool]!.execute({}, {})) as string)
          .outcome,
      ).toBe("not_sent");
      expect(calls).toEqual([]);
    },
  );
});

const fixture = (
  threadId: string,
  calls: unknown[],
  options: {
    mode?: "plan" | "default";
    isOpen?: () => boolean;
    turnSignal?: AbortSignal;
  } = {},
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
      mode: options.mode ?? "default",
      link,
      isOpen: options.isOpen ?? (() => true),
      turnSignal: options.turnSignal ?? new AbortController().signal,
      call: async (line) => {
        calls.push(JSON.parse(line));
        return JSON.stringify({ outcome: "done" });
      },
    }),
    raw: link,
  };
};
