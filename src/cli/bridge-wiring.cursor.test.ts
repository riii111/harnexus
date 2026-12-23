import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

import {
  admit,
  beginWrite,
  lifecycle,
  recordFirstTurn,
  settle,
} from "../infra/autonomy.boundary.ts";
import { createModelCatalog, effortRule } from "../infra/claude/models.ts";
import { startClaudeSession } from "../infra/claude/session.ts";
import { fakeClaude } from "../infra/claude/testing/fake-claude.ts";
import type { ServerRequest } from "../infra/codex/server-requests.ts";
import { createMemoryCronRecord } from "../infra/codex/testing/cron-record.ts";
import { createCursorAgents } from "../infra/cursor/agent.boundary.ts";
import { cursorSession } from "../infra/cursor/session.ts";
import { fakeCursorAgent } from "../infra/cursor/testing/fake-agent.ts";
import { fakeCursor } from "../infra/cursor/testing/fake-cursor.ts";
import { openSideChatStore, sideChatsPath } from "../infra/side-chat-store.ts";
import { createMemoryCloudLinks } from "../infra/testing/cloud-links.ts";
import { openThreadStore } from "../infra/thread-store.ts";
import { connectClaudeThreads } from "./bridge-wiring.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Cursor bridge wiring", () => {
  test.each([
    { name: "omits the model", model: undefined },
    { name: "names Claude", model: "claude-sonnet-5" },
  ])(
    "restores an unsent saved Claude side chat when resume $name",
    async ({ model }) => {
      const request: ServerRequest = async (method, params) => {
        if (method === "thread/read")
          return Result.ok({
            thread: {
              id: "child",
              attachedToThreadId: "parent",
              forkedFromId: "parent",
            },
          });
        if (method === "thread/turns/list")
          return Result.ok({
            data:
              (params as { threadId: string }).threadId === "parent"
                ? [
                    {
                      id: "p1",
                      status: "completed",
                      items: [
                        {
                          type: "userMessage",
                          content: [{ type: "text", text: "original parent" }],
                        },
                      ],
                    },
                  ]
                : [],
            nextCursor: null,
          });
        return Result.ok({});
      };

      const first = await fixture("default", request, false, true);
      const { dir, sdk, fake } = first;
      await first.send({
        id: 60,
        method: "thread/fork",
        params: {
          threadId: "parent",
          attachToSource: true,
          model: "claude-sonnet-5",
        },
      });
      await first.fromServer({
        id: 60,
        result: {
          thread: {
            id: "child",
            attachedToThreadId: "parent",
            forkedFromId: "parent",
            cwd: dir,
            model: "gpt",
          },
          cwd: dir,
          model: "gpt",
        },
      });
      first.close();
      const second = await fixture("default", request, false, true, {
        dir,
        sdk,
        fake,
      });
      try {
        const forwarded = await second.send({
          id: 61,
          method: "thread/resume",
          params: {
            threadId: "child",
            ...(model === undefined ? {} : { model }),
          },
        });
        expect(JSON.parse(String(forwarded)).params.model).toBeUndefined();
        const opened = await second.fromServer({
          id: 61,
          result: {
            thread: { id: "child", model: "gpt", cwd: dir },
            cwd: dir,
            model: "gpt",
          },
        });
        expect(JSON.parse(opened.toString()).result.model).toBe(
          "claude-sonnet-5",
        );
        expect(await second.send(turn(62, "child", "first"))).toBeNull();
        await until(() => second.store.get("child") !== undefined);
        expect(second.store.get("child")?.model).toBe("claude-sonnet-5");
        expect(sdk.calls.filter((call) => call.operation === "send")).toEqual(
          [],
        );
      } finally {
        second.close();
      }
    },
  );
  test("resumes an unsent saved Cursor side chat with an explicit model", async () => {
    const request: ServerRequest = async (method, params) => {
      if (method === "thread/read")
        return Result.ok({
          thread: {
            id: "child",
            attachedToThreadId: "parent",
            forkedFromId: "parent",
          },
        });
      if (method === "thread/turns/list")
        return Result.ok({
          data:
            (params as { threadId: string }).threadId === "parent"
              ? [
                  {
                    id: "p1",
                    status: "completed",
                    items: [
                      {
                        type: "userMessage",
                        content: [{ type: "text", text: "original parent" }],
                      },
                    ],
                  },
                ]
              : [],
          nextCursor: null,
        });
      return Result.ok({});
    };

    const first = await fixture("default", request);
    const { dir, sdk, fake } = first;
    await first.send({
      id: 50,
      method: "thread/fork",
      params: {
        threadId: "parent",
        attachToSource: true,
        model: "cursor-model",
      },
    });
    await first.fromServer({
      id: 50,
      result: {
        thread: {
          id: "child",
          attachedToThreadId: "parent",
          forkedFromId: "parent",
          cwd: dir,
          model: "gpt",
        },
        cwd: dir,
        model: "gpt",
      },
    });
    first.close();
    const second = await fixture("default", request, false, false, {
      dir,
      sdk,
      fake,
    });
    try {
      const forwarded = await second.send({
        id: 51,
        method: "thread/resume",
        params: { threadId: "child", model: "cursor-model" },
      });
      expect(JSON.parse(String(forwarded)).params.model).toBeUndefined();
      const opened = await second.fromServer({
        id: 51,
        result: {
          thread: { id: "child", model: "gpt", cwd: dir },
          cwd: dir,
          model: "gpt",
        },
      });
      expect(JSON.parse(opened.toString()).result.model).toBe("cursor-model");
      await second.send(turn(52, "child", "first"));
      await until(() => completed(second.sent) === 1);
      expect(
        sdk.calls.find((call) => call.operation === "send")?.text,
      ).toContain("original parent");
    } finally {
      second.close();
    }
  });
  test("restores a saved Cursor side chat after its first run and resumes the same agent", async () => {
    const request: ServerRequest = async (method, params) => {
      if (method === "thread/read")
        return Result.ok({
          thread: {
            id: "child",
            attachedToThreadId: "parent",
            forkedFromId: "parent",
          },
        });
      if (method === "thread/turns/list")
        return Result.ok({
          data:
            (params as { threadId: string }).threadId === "parent"
              ? [
                  {
                    id: "p1",
                    status: "completed",
                    items: [
                      {
                        type: "userMessage",
                        content: [{ type: "text", text: "parent question" }],
                      },
                      { type: "agentMessage", text: "parent answer" },
                    ],
                  },
                ]
              : [],
          nextCursor: null,
        });
      return Result.ok({});
    };

    const first = await fixture("default", request);
    const { dir, sdk, fake } = first;
    try {
      await first.send({
        id: 40,
        method: "thread/fork",
        params: {
          threadId: "parent",
          attachToSource: true,
          model: "cursor-model",
          developerInstructions: "aside",
        },
      });
      const opened = await first.fromServer({
        id: 40,
        result: {
          thread: {
            id: "child",
            attachedToThreadId: "parent",
            forkedFromId: "parent",
            cwd: dir,
            model: "gpt",
          },
          cwd: dir,
          model: "gpt",
        },
      });
      const shown = JSON.parse(opened.toString()).result;
      expect(shown.model).toBe("cursor-model");
      expect(shown.thread.model).toBe("cursor-model");
      const saved = first.sideChatStore.all()[0];
      if (
        saved === undefined ||
        !("parent" in saved) ||
        saved.parent !== "Codex"
      )
        return expect.unreachable("saved child missing");
      await first.send(turn(41, "child", "first", { cwd: dir }));
      await until(() => completed(first.sent) === 1);
      await until(() => first.store.get("child")?.runState === "idle");
      expect(first.sideChatStore.all()).toEqual([{ ...saved, started: true }]);
      await first.sideChatStore.save(saved);
      first.close();
      const second = await fixture("default", request, false, false, {
        dir,
        sdk,
        fake,
      });
      try {
        await second.send({
          id: 42,
          method: "thread/resume",
          params: { threadId: "child" },
        });
        await second.fromServer({
          id: 42,
          result: {
            thread: { id: "child", model: "gpt", cwd: dir },
            cwd: dir,
            model: "gpt",
          },
        });
        await second.send(turn(43, "child", "second"));
        expect(second.sent).not.toContainEqual(
          expect.objectContaining({ id: 43, error: expect.anything() }),
        );
        await until(() => completed(second.sent) === 1);
        const sends = sdk.calls.filter((call) => call.operation === "send");
        expect(sends).toHaveLength(2);
        expect(sends[0]?.text).toContain("parent question");
        expect(sends[1]?.text).not.toContain("parent question");
        expect(sends[1]?.text).toContain("aside");
        expect(
          sdk.calls
            .filter((call) => call.operation === "resume")
            .map((call) => call.id),
        ).toEqual(["local-agent"]);
        expect(second.sideChatStore.all()).toEqual([
          { ...saved, started: true },
        ]);
        await until(() => second.store.get("child")?.runState === "idle");
        second.close();
        const third = await fixture("default", request, false, false, {
          dir,
          sdk,
          fake,
        });
        try {
          await third.send({
            id: 44,
            method: "thread/resume",
            params: { threadId: "child" },
          });
          await third.fromServer({
            id: 44,
            result: {
              thread: { id: "child", model: "gpt", cwd: dir },
              cwd: dir,
              model: "gpt",
            },
          });
          await third.send(turn(45, "child", "third"));
          await until(() => completed(third.sent) === 1);
          const thirdText = sdk.calls.filter(
            (call) => call.operation === "send",
          )[2]?.text;
          expect(thirdText).toContain("aside");
          expect(thirdText).not.toContain("parent question");
          await third.send({
            id: 46,
            method: "thread/delete",
            params: { threadId: "child" },
          });
          await third.fromServer({ id: 46, result: {} });
          await until(() => third.sideChatStore.all().length === 0);
        } finally {
          third.close();
        }
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });
  test("passes a Codex parent's fixed reference only to the first Cursor message", async () => {
    const parentTurns = [
      {
        id: "p1",
        status: "completed",
        items: [
          {
            type: "userMessage",
            content: [{ type: "text", text: "parent question" }],
          },
          { type: "agentMessage", text: "parent answer" },
          { type: "commandExecution", output: "private tool output" },
        ],
      },
    ];
    const request: ServerRequest = async (method) =>
      method === "thread/turns/list"
        ? Result.ok({
            data: [...parentTurns],
            nextCursor: null,
          })
        : Result.ok({});
    const rig = await fixture("default", request);
    try {
      const fork = await rig.send({
        id: 30,
        method: "thread/fork",
        params: {
          threadId: "parent",
          ephemeral: true,
          developerInstructions: "side instructions",
        },
      });
      expect(fork).not.toBeNull();
      parentTurns.push({
        id: "p2",
        status: "completed",
        items: [{ type: "agentMessage", text: "later parent answer" }],
      });
      await rig.fromServer({
        id: 30,
        result: {
          thread: { id: "child", cwd: rig.dir, model: "gpt" },
          cwd: rig.dir,
          model: "gpt",
        },
      });
      await rig.send({
        id: 31,
        method: "thread/settings/update",
        params: { threadId: "child", model: "cursor-model" },
      });
      await rig.send(turn(32, "child", "first", { cwd: rig.dir }));
      await until(() => completed(rig.sent) === 1);
      await rig.send(turn(33, "child", "followup"));
      await until(() => completed(rig.sent) === 2);
      const messages = rig.sdk.calls
        .filter((call) => call.operation === "send")
        .map((call) => call.text);
      expect(messages).toHaveLength(2);
      expect(messages[0]).toContain("parent question");
      expect(messages[0]).toContain("parent answer");
      expect(messages[0]).toContain("side instructions");
      expect(messages[0]).not.toContain("private tool output");
      expect(messages[0]).not.toContain("later parent answer");
      expect(messages[1]).not.toContain("parent question");
      expect(rig.sdk.calls.map((call) => call.operation)).toContain("resume");
    } finally {
      rig.close();
    }
  });
  test("displays streamed fragments once and resumes with the same conversation", async () => {
    const rig = await fixture("default");
    try {
      const { dir, fake, sdk, sent, send, open, store, skillPath } = rig;
      await writeFile(
        join(dir, "AGENTS.md"),
        "Synthetic workspace instructions",
      );
      sdk.state.deltas = ["Synthetic ", "answer"];
      sdk.state.messages = [
        {
          type: "thinking",
          agent_id: "local-agent",
          run_id: "run",
          text: "private thinking",
        },
        {
          type: "summary",
          agent_id: "local-agent",
          run_id: "run",
          status: "error",
        },
        {
          type: "tool_call",
          agent_id: "local-agent",
          run_id: "run",
          call_id: "call-1",
          name: "read",
          status: "running",
          args: { secret: "hidden args" },
        },
        {
          type: "tool_call",
          agent_id: "local-agent",
          run_id: "run",
          call_id: "call-1",
          name: "read",
          status: "completed",
          result: { secret: "hidden result" },
        },
        {
          type: "assistant",
          agent_id: "local-agent",
          run_id: "run",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Synthetic " }],
          },
        },
        {
          type: "assistant",
          agent_id: "local-agent",
          run_id: "run",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "answer" }],
          },
        },
      ];
      sdk.state.usage = {
        inputTokens: 8,
        outputTokens: 5,
        cacheReadTokens: 2,
        cacheWriteTokens: 1,
        totalTokens: 13,
        reasoningTokens: 2,
      };
      await open("thread", 1);
      expect(
        await send(
          turn(2, "thread", `Use [$demo](${skillPath})`, {
            model: "cursor-model",
            effort: "medium",
            cwd: dir,
          }),
        ),
      ).toBeNull();
      await until(() => completed(sent) === 1);
      expect(sdk.calls.map((call) => call.operation)).toEqual([
        "create",
        "send",
        "wait",
        "close",
      ]);
      expect(sdk.calls[0]?.options).toMatchObject({
        apiKey: fake.state.key,
        teamId: 7,
        tools: [
          "read",
          "grep",
          "glob",
          "ls",
          "shell_tool_call",
          "delete",
          "get_mcp_tools_tool_call",
          "mcp_tool_call",
        ],
        local: {
          cwd: dir,
          settingSources: ["team", "mdm"],
          autoReview: false,
          sandboxOptions: { enabled: false },
        },
      });
      expect(
        sdk.calls[1]?.text?.match(/Synthetic skill instructions/g),
      ).toHaveLength(1);
      expect(
        sdk.calls[1]?.text?.match(/Synthetic workspace instructions/g),
      ).toHaveLength(1);
      expect(JSON.stringify(sent)).toContain('"totalTokens":13');
      expect(JSON.stringify(sent)).toContain('"reasoningOutputTokens":2');
      expect(JSON.stringify(sent)).toContain(
        "actual model used by Cursor is unknown",
      );
      expect(JSON.stringify(sent)).not.toContain("private thinking");
      expect(JSON.stringify(sent)).not.toContain("hidden args");
      expect(JSON.stringify(sent)).not.toContain("hidden result");
      expect(
        sent.filter(
          (message) =>
            "method" in message && message.method === "item/agentMessage/delta",
        ),
      ).toHaveLength(2);
      const messages = sent as {
        method?: string;
        params?: {
          item?: { type: string; phase?: string; text?: string };
          turn?: { items: { type: string; phase?: string; text?: string }[] };
        };
      }[];
      expect(
        messages.flatMap((message) =>
          message.method === "item/completed" &&
          message.params?.item?.type === "agentMessage" &&
          message.params.item.phase === "final_answer"
            ? [message.params.item.text]
            : [],
        ),
      ).toEqual(["Synthetic answer"]);
      expect(
        messages.flatMap((message) =>
          message.method === "turn/completed"
            ? (message.params?.turn?.items ?? [])
                .filter(
                  (item) =>
                    item.type === "agentMessage" &&
                    item.phase === "final_answer",
                )
                .map((item) => item.text)
            : [],
        ),
      ).toEqual(["Synthetic answer"]);
      expect(
        sent.filter(
          (message) =>
            "method" in message &&
            message.method === "thread/tokenUsage/updated",
        ),
      ).toHaveLength(1);
      expect(store.get("thread")?.cursor?.agentId).toBe("local-agent");
      expect(await send(turn(3, "thread", "follow up"))).toBeNull();
      await until(() => completed(sent) === 2);
      expect(sdk.calls.map((call) => call.operation)).toEqual([
        "create",
        "send",
        "wait",
        "close",
        "resume",
        "send",
        "wait",
        "close",
      ]);
      expect(sdk.calls[4]?.options?.local?.autoReview).toBe(false);
      expect(
        sdk.calls[5]?.text?.match(/Synthetic workspace instructions/g),
      ).toHaveLength(1);
    } finally {
      rig.close();
    }
  });

  test("accepts a delegated first turn and returns a message through the Cursor tools", async () => {
    const calls: {
      threadId: string;
      tool: string;
      arguments: Record<string, unknown>;
    }[] = [];
    let rig!: Awaited<ReturnType<typeof fixture>>;
    const request: ServerRequest = async (_method, value, options) => {
      const entry = value as {
        threadId: string;
        tool: string;
        arguments: Record<string, unknown>;
      };
      options.guardWrite?.(() => {});
      calls.push(entry);
      if (entry.tool === "create_thread") {
        await rig.send({
          id: 70,
          method: "turn/start",
          params: {
            threadId: "worker",
            model: "cursor-model",
            cwd: rig.dir,
            input: [],
            toolOutput: {
              name: "create_thread",
              namespace: "codex_app",
              output: `<codex_delegation><source_thread_id>${entry.threadId}</source_thread_id><prompt>${entry.arguments.prompt}</prompt></codex_delegation>`,
            },
          },
        });
        return Result.ok({
          content: [{ type: "text", text: "created" }],
          structuredContent: { threadId: "provisional" },
        });
      }

      return Result.ok({ content: [{ type: "text", text: "delivered" }] });
    };

    rig = await fixture("default", request);
    const release = Promise.withResolvers<void>();
    try {
      rig.sdk.state.wait = () => release.promise;
      await rig.open("worker", 69);
      const created = JSON.parse(
        await rig.gateway.handle(
          JSON.stringify({
            version: 1,
            threadId: "parent",
            tool: "create_thread",
            arguments: { prompt: "Perform work", model: "cursor-model" },
          }),
        ),
      );
      expect(created).toMatchObject({
        outcome: "done",
        threadId: "worker",
        model: "cursor-model",
      });
      await until(() =>
        rig.sdk.calls.some((call) => call.operation === "send"),
      );
      expect(
        rig.sdk.calls.find((call) => call.operation === "send")?.text,
      ).toContain("<source_thread_id>parent</source_thread_id>");
      expect(JSON.stringify(rig.sent)).toContain("functionCallOutput");
      const options = rig.sdk.calls.find(
        (call) => call.operation === "create",
      )?.options;
      const tools = options?.local?.customTools;
      if (!tools?.send_message_to_thread || !tools.current_thread_id)
        return expect.unreachable("Cursor tools missing");
      expect(await tools.current_thread_id.execute({}, {})).toBe("worker");
      const reply = await tools.send_message_to_thread.execute(
        { threadId: "parent", prompt: "finished" },
        {},
      );
      expect(JSON.parse(reply as string).outcome).toBe("done");
      expect(
        rig.sent.some(
          (message) =>
            "method" in message &&
            message.method === "item/tool/requestUserInput",
        ),
      ).toBe(false);
      expect(calls.at(-1)).toMatchObject({
        threadId: "worker",
        tool: "send_message_to_thread",
        arguments: { threadId: "parent", prompt: "finished" },
      });
      release.resolve();
      await until(() => completed(rig.sent) === 1);
      expect(
        JSON.parse(
          (await tools.send_message_to_thread.execute(
            { threadId: "parent", prompt: "late" },
            {},
          )) as string,
        ).outcome,
      ).toBe("not_sent");
    } finally {
      release.resolve();
      rig.close();
    }
  });

  test("acknowledges a delegated message while Cursor steering is still pending", async () => {
    let rig!: Awaited<ReturnType<typeof fixture>>;
    const request: ServerRequest = async (_method, value, options) => {
      const entry = value as {
        threadId: string;
        tool: string;
        arguments: { prompt: string };
      };
      options.guardWrite?.(() => {});
      if (entry.tool === "send_message_to_thread") {
        await rig.send({
          id: 72,
          method: "turn/start",
          params: {
            threadId: "worker",
            input: [],
            toolOutput: {
              name: "send_message_to_thread",
              namespace: "codex_app",
              output: `<codex_delegation><source_thread_id>${entry.threadId}</source_thread_id><prompt>${entry.arguments.prompt}</prompt></codex_delegation>`,
            },
          },
        });
        await until(() =>
          rig.sent.some((message) => "id" in message && message.id === 72),
        );
      }

      return Result.ok({ content: [{ type: "text", text: "delivered" }] });
    };

    rig = await fixture("auto", request);
    const release = Promise.withResolvers<void>();
    const acknowledgement = Promise.withResolvers<"complete_delivered">();
    try {
      rig.sdk.state.wait = () => release.promise;
      rig.sdk.state.steer = () => acknowledgement.promise;
      await rig.open("worker", 69);
      await rig.send(turn(70, "worker", "initial"));
      await until(() =>
        rig.sdk.calls.some((call) => call.operation === "wait"),
      );
      const delivered = JSON.parse(
        await rig.gateway.handle(
          JSON.stringify({
            version: 1,
            threadId: "parent",
            tool: "send_message_to_thread",
            arguments: { threadId: "worker", prompt: "additional work" },
          }),
        ),
      );
      expect(delivered.outcome).toBe("done");
      expect(
        rig.sdk.calls.filter((call) => call.operation === "steer"),
      ).toHaveLength(1);
      expect(
        rig.sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
      expect(completed(rig.sent)).toBe(0);
      acknowledgement.resolve("complete_delivered");
      release.resolve();
      await until(() => completed(rig.sent) === 1);
      expect(
        rig.sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
    } finally {
      acknowledgement.resolve("complete_delivered");
      release.resolve();
      rig.close();
    }
  });

  test.each([
    { name: "one run", steer: false, missing: false, earlier: false },
    { name: "a followup run", steer: true, missing: false, earlier: false },
    { name: "an unmatched run", steer: false, missing: true, earlier: false },
    {
      name: "an unmatched run after an unread turn",
      steer: false,
      missing: true,
      earlier: true,
    },
  ])(
    "projects delivered Cursor results with $name",
    async ({ steer, missing, earlier }) => {
      let rig!: Awaited<ReturnType<typeof fixture>>;
      let backingReads = 0;
      const app = parentApp(() => rig, "work result");
      const request: ServerRequest = async (method, value, options) => {
        if (method === "thread/read") {
          backingReads++;
          return Result.ok({
            readState: { revision: "initial:child", firstUnread: null },
          });
        }

        const entry = value as {
          threadId?: string;
          tool?: string;
          arguments?: { threadId?: string; prompt?: string };
        };
        if (
          method === "mcpServer/tool/call" &&
          entry.tool === "send_message_to_thread" &&
          entry.arguments?.threadId === "child"
        ) {
          await rig.send({
            id: 802,
            method: "turn/start",
            params: {
              threadId: "child",
              input: [],
              toolOutput: {
                name: entry.tool,
                namespace: "codex_app",
                output: `<codex_delegation><source_thread_id>${entry.threadId}</source_thread_id><prompt>${entry.arguments.prompt}</prompt></codex_delegation>`,
              },
            },
          });
        }

        const answer = await app.request(method, value, options);
        if (method !== "mcpServer/tool/call" || entry.tool !== "read_thread")
          return answer;
        await rig.send({
          id: 803,
          method: "thread/turns/list",
          params: { threadId: "child", itemsView: "full", limit: 10 },
        });
        await until(() =>
          rig.sent.some((item) => "id" in item && item.id === 803),
        );
        const history = rig.sent.find(
          (item) => "id" in item && item.id === 803,
        );
        return Result.ok({
          content: [{ type: "text", text: JSON.stringify(history) }],
        });
      };

      rig = await fixture("auto", request, true);
      const releases = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      let waits = 0;
      try {
        const grant = lifecycle(
          join(rig.dir, "threads.json"),
          "start",
          "parent",
          {
            purpose: "test",
            scope: "test",
            repositories: [],
          },
        );
        if (!("value" in grant)) return expect.unreachable("grant unavailable");
        const generation = (grant.value as { generation: string }).generation;
        await rig.send({
          id: 800,
          method: "initialize",
          params: { capabilities: { experimentalApi: true } },
        });
        await rig.fromServer({
          id: 800,
          result: { userAgent: "Codex Desktop/0.174.0-alpha.17" },
        });
        rig.sdk.state.wait = () => releases[waits++]!.promise;
        rig.sdk.state.missingRun = missing && !earlier;
        rig.sdk.state.result = "work result";
        rig.sdk.state.steer = async () => "revert_to_followup";
        rig.sdk.state.messages = [
          {
            type: "assistant",
            agent_id: "local-agent",
            run_id: "run-1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "work result" }],
            },
          },
        ];
        await rig.open("child", 801);
        const call = async (threadId: string, tool: string, args: object) =>
          JSON.parse(
            await rig.gateway.handle(
              JSON.stringify({ version: 1, threadId, tool, arguments: args }),
            ),
          );
        expect(
          await call("parent", "autonomy_delegate", {
            generation,
            eventId: "start",
            arguments: {
              target: {
                type: "project",
                projectId: "p",
                environment: { type: "local" },
              },
              model: "cursor-model",
              prompt: "work",
            },
          }),
        ).toMatchObject({ outcome: "done", threadId: "child", bound: true });
        await until(() =>
          rig.sdk.calls.some((entry) => entry.operation === "wait"),
        );
        let tools = rig.sdk.calls.find((entry) => entry.operation === "create")
          ?.options?.local?.customTools;
        if (!tools?.autonomy_send)
          return expect.unreachable("autonomy tool missing");
        if (earlier) {
          releases[0]!.resolve();
          await until(() => completed(rig.sent) === 1);
          rig.sdk.state.missingRun = true;
        }

        if (steer || earlier) {
          expect(
            await call("parent", "autonomy_send", {
              threadId: "child",
              prompt: "additional work",
            }),
          ).toMatchObject({ outcome: "done" });
        }

        if (earlier) {
          await until(
            () =>
              rig.sdk.calls.filter((entry) => entry.operation === "wait")
                .length === 2,
          );
          tools = rig.sdk.calls.find((entry) => entry.operation === "resume")
            ?.options?.local?.customTools;
          if (!tools?.autonomy_send)
            return expect.unreachable("resumed autonomy tool missing");
        }

        expect(
          JSON.parse(
            (await tools.autonomy_send.execute(
              {
                threadId: "parent",
                prompt: "work result",
              },
              {},
            )) as string,
          ),
        ).toMatchObject({ outcome: "done" });
        for (const release of releases) release.resolve();
        await until(() => completed(rig.sent) === (earlier ? 2 : 1));
        const snapshots = () =>
          rig.sent.filter(
            (entry) =>
              "method" in entry && entry.method === "thread/readState/changed",
          ) as { params: { readState: { firstUnread: unknown } } }[];
        await until(() =>
          missing
            ? snapshots().length >= (earlier ? 2 : 1)
            : snapshots().length >= 2,
        );
        if (earlier) await until(() => backingReads > 0);
        const unread =
          missing && !earlier
            ? { type: "threadStart" }
            : { type: "turn", turnId: "harnexus-history-run-1" };
        expect(snapshots()[0]?.params.readState.firstUnread).toEqual(unread);
        expect(snapshots().at(-1)?.params.readState.firstUnread).toEqual(
          earlier && missing
            ? { type: "threadStart" }
            : missing
              ? unread
              : null,
        );
        expect(
          rig.sdk.calls.filter((entry) => entry.operation === "send"),
        ).toHaveLength(steer || earlier ? 2 : 1);
        expect(
          JSON.stringify(
            await call("parent", "read_thread", { threadId: "child" }),
          ),
        ).toContain("work result");
        expect(app.forwarded).toContainEqual(
          expect.objectContaining({
            tool: "read_thread",
            arguments: expect.objectContaining({ threadId: "child" }),
          }),
        );
      } finally {
        for (const release of releases) release.resolve();
        rig.close();
      }
    },
  );

  test.each([
    { kind: "Codex", model: "gpt" },
    { kind: "Claude", model: "claude-sonnet-5" },
  ])(
    "a Cursor parent creates and follows up with a $kind child without approval",
    async ({ model }) => {
      let rig!: Awaited<ReturnType<typeof fixture>>;
      const app = parentApp(() => rig, "Child asks for clarification");
      const { forwarded } = app;
      rig = await fixture(
        "default",
        app.request,
        false,
        model.startsWith("claude-"),
      );
      const release = Promise.withResolvers<void>();
      try {
        rig.sdk.state.wait = () => release.promise;
        await rig.open("parent", 910);
        await rig.send(turn(911, "parent", "Delegate work"));
        await until(() =>
          rig.sdk.calls.some((call) => call.operation === "send"),
        );
        const tools = rig.sdk.calls.find((call) => call.operation === "create")
          ?.options?.local?.customTools;
        if (
          !tools?.create_thread ||
          !tools.send_message_to_thread ||
          !tools.read_thread
        )
          return expect.unreachable("parent tools missing");
        const create = tools.create_thread.execute(
          {
            target: {
              type: "project",
              projectId: "p",
              environment: { type: "local" },
            },
            model,
            prompt: "Perform work",
          },
          {},
        );
        expect(JSON.parse((await create) as string)).toMatchObject({
          outcome: "done",
          threadId: "child",
          model,
        });
        expect(forwarded[0]?.arguments).toMatchObject({
          model,
          prompt: "Perform work",
        });
        const result = JSON.parse(
          (await tools.read_thread.execute(
            { threadId: "child" },
            {},
          )) as string,
        );
        expect(forwarded.at(-1)).toMatchObject({
          threadId: "parent",
          tool: "read_thread",
          arguments: { threadId: "child" },
        });
        expect(result).toMatchObject({
          outcome: "done",
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  threadId: "child",
                  result: "Child asks for clarification",
                }),
              },
            ],
          },
        });
        const follow = tools.send_message_to_thread.execute(
          { threadId: "child", prompt: "Continue work" },
          {},
        );
        expect(JSON.parse((await follow) as string).outcome).toBe("done");
        expect(forwarded.at(-1)?.arguments).toMatchObject({
          threadId: "child",
          prompt: "Continue work",
        });
        expect(
          rig.sent.some(
            (message) =>
              "method" in message &&
              message.method === "item/tool/requestUserInput",
          ),
        ).toBe(false);
        expect(
          forwarded
            .filter((entry) => entry.tool !== "read_thread")
            .map((entry) => [
              entry.threadId,
              entry.tool,
              entry.arguments.threadId,
            ]),
        ).toEqual([
          ["parent", "create_thread", undefined],
          ["parent", "send_message_to_thread", "child"],
        ]);
      } finally {
        release.resolve();
        rig.close();
      }
    },
  );

  test("a Cursor parent delegates and continues only within its active grant", async () => {
    let rig!: Awaited<ReturnType<typeof fixture>>;
    const app = parentApp(() => rig, "Work complete");
    const { forwarded } = app;
    rig = await fixture("default", app.request, true);
    const release = Promise.withResolvers<void>();
    try {
      const path = join(rig.dir, "threads.json");
      const grant = lifecycle(path, "start", "parent", {
        purpose: "test",
        scope: "test",
        repositories: ["demo"],
      });
      if (!("value" in grant)) return expect.unreachable("grant unavailable");
      const generation = (grant.value as { generation: string }).generation;
      rig.sdk.state.wait = () => release.promise;
      await rig.open("parent", 880);
      await rig.send(turn(881, "parent", "Delegate work"));
      await until(() =>
        rig.sdk.calls.some((call) => call.operation === "send"),
      );
      const tools = rig.sdk.calls.find((call) => call.operation === "create")
        ?.options?.local?.customTools;
      if (
        !tools?.autonomy_delegate ||
        !tools.autonomy_send ||
        !tools.create_thread ||
        !tools.read_thread
      )
        return expect.unreachable("parent tools missing");
      const target = {
        type: "project",
        projectId: "p",
        environment: { type: "local" },
      };
      const args = { target, model: "gpt", prompt: "Perform work" };
      const delegate = { generation, eventId: "launch", arguments: args };
      expect(
        JSON.parse(
          (await tools.autonomy_delegate.execute(
            { ...delegate, generation: "old" },
            {},
          )) as string,
        ).outcome,
      ).toBe("rejected");
      expect(forwarded).toHaveLength(0);
      expect(
        JSON.parse(
          (await tools.autonomy_delegate.execute(delegate, {})) as string,
        ),
      ).toMatchObject({ outcome: "done", threadId: "child", bound: true });
      expect(forwarded[0]?.arguments).toMatchObject({ model: "gpt" });
      expect(forwarded[0]?.arguments.prompt).toContain("Perform work");
      const report = {
        threadId: "parent",
        prompt: "Work complete",
      };
      const reportFrom = async (threadId: string) =>
        JSON.parse(
          await rig.gateway.handle(
            JSON.stringify({
              version: 1,
              threadId,
              tool: "autonomy_send",
              arguments: report,
            }),
          ),
        );
      expect((await reportFrom("other")).outcome).toBe("rejected");
      expect(await reportFrom("child")).toMatchObject({
        outcome: "done",
        acknowledgement: "tool_only",
      });
      const result = JSON.parse(
        (await tools.read_thread.execute({ threadId: "child" }, {})) as string,
      );
      expect(forwarded.at(-1)).toMatchObject({
        threadId: "parent",
        tool: "read_thread",
        arguments: { threadId: "child" },
      });
      expect(result).toMatchObject({
        outcome: "done",
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                threadId: "child",
                result: "Work complete",
              }),
            },
          ],
        },
      });
      expect(
        JSON.parse(
          (await tools.autonomy_send.execute(
            {
              threadId: "other",
              prompt: "Continue",
            },
            {},
          )) as string,
        ).outcome,
      ).toBe("rejected");
      expect(
        JSON.parse(
          (await tools.autonomy_send.execute(
            {
              threadId: "child",
              prompt: "Continue",
            },
            {},
          )) as string,
        ),
      ).toMatchObject({ outcome: "done", acknowledgement: "tool_only" });
      expect(forwarded.at(-1)?.arguments).toMatchObject({ threadId: "child" });
      expect(forwarded.at(-1)?.arguments.prompt).toContain("Continue");
      lifecycle(path, "stop", "parent", { generation });
      expect(
        JSON.parse(
          (await tools.autonomy_send.execute(
            {
              threadId: "child",
              prompt: "Continue",
            },
            {},
          )) as string,
        ).outcome,
      ).toBe("rejected");
      expect(
        forwarded
          .filter(
            (entry) =>
              entry.tool !== "read_thread" && entry.tool !== "list_threads",
          )
          .map((entry) => [
            entry.threadId,
            entry.tool,
            entry.arguments.threadId,
          ]),
      ).toEqual([
        ["parent", "create_thread", undefined],
        ["child", "send_message_to_thread", "parent"],
        ["parent", "send_message_to_thread", "child"],
      ]);
    } finally {
      release.resolve();
      rig.close();
    }
  });

  test.each([
    { kind: "Codex", claude: false },
    { kind: "Claude", claude: true },
  ])(
    "connects a $kind parent to a Cursor worker and reviewer through an autonomous round trip",
    async ({ claude }) => {
      let rig!: Awaited<ReturnType<typeof fixture>>;
      let nextRequest = 200;
      const sent: {
        threadId: string;
        tool: string;
        arguments: Record<string, unknown>;
      }[] = [];
      const request: ServerRequest = async (method, value, options) => {
        if (method !== "mcpServer/tool/call") return Result.ok({});
        const entry = value as (typeof sent)[number];
        let permitted = false;
        const forward = () => {
          permitted = true;
          sent.push(entry);
        };

        if (options.guardWrite) options.guardWrite(forward);
        else forward();
        if (!permitted)
          return Result.err({
            _tag: "ServerRequestNotSent",
            message: "not sent",
          } as never);
        const target =
          entry.tool === "create_thread"
            ? entry.threadId === "parent"
              ? "worker"
              : "reviewer"
            : entry.arguments.threadId;
        if (target === "worker" || target === "reviewer") {
          await rig.send({
            id: nextRequest++,
            method: "turn/start",
            params: {
              threadId: target,
              model: "cursor-model",
              cwd: rig.dir,
              input: [],
              toolOutput: {
                name: entry.tool,
                namespace: "codex_app",
                output: `<codex_delegation><source_thread_id>${entry.threadId}</source_thread_id><prompt>${entry.arguments.prompt}</prompt></codex_delegation>`,
              },
            },
          });
        }

        return Result.ok({
          content: [{ type: "text", text: "accepted" }],
          ...(entry.tool === "create_thread" && {
            structuredContent: { threadId: "provisional" },
          }),
        });
      };

      rig = await fixture("default", request, true);
      const gates = Array.from({ length: 5 }, () =>
        Promise.withResolvers<void>(),
      );
      let runIndex = 0;
      try {
        if (claude)
          expect(
            (
              await rig.store.register({
                threadId: "parent",
                model: "claude-test",
                worktree: rig.dir,
              })
            ).isOk(),
          ).toBe(true);
        const path = join(rig.dir, "threads.json");
        const grant = lifecycle(path, "start", "parent", {
          purpose: "test",
          scope: "test",
          repositories: ["demo"],
        });
        if (!("value" in grant)) return expect.unreachable("grant unavailable");
        const generation = (grant.value as { generation: string }).generation;
        rig.sdk.state.wait = () => gates[runIndex++]!.promise;
        await rig.open("worker", 180);
        await rig.open("reviewer", 181);
        const call = async (threadId: string, tool: string, args: object) =>
          JSON.parse(
            await rig.gateway.handle(
              JSON.stringify({ version: 1, threadId, tool, arguments: args }),
            ),
          );
        const target = {
          type: "project",
          projectId: "p",
          environment: { type: "local" },
        };
        const created = await call("parent", "autonomy_delegate", {
          generation,
          eventId: "start-worker",
          arguments: { target, model: "cursor-model", prompt: "Perform work" },
        });
        expect(created).toMatchObject({
          outcome: "done",
          threadId: "worker",
          bound: true,
          acknowledgement: "first_turn",
        });
        await until(
          () =>
            rig.sdk.calls.filter((entry) => entry.operation === "send")
              .length === 1,
        );
        const firstTools = rig.sdk.calls.find(
          (entry) => entry.operation === "create",
        )?.options?.local?.customTools;
        if (!firstTools?.autonomy_send)
          return expect.unreachable("worker tools missing");
        const workerEvent = {
          threadId: "parent",
          prompt: "work result",
        };
        expect(
          JSON.parse(
            (await firstTools.autonomy_send.execute(workerEvent, {})) as string,
          ),
        ).toMatchObject({ outcome: "done", acknowledgement: "tool_only" });
        gates[0]!.resolve();
        await until(() => completed(rig.sent) === 1);
        const continued = await call("parent", "autonomy_send", {
          threadId: "worker",
          prompt: "Review the result",
        });
        expect(continued).toMatchObject({
          outcome: "done",
          acknowledgement: "tool_only",
        });
        await until(
          () =>
            rig.sdk.calls.filter((entry) => entry.operation === "send")
              .length === 2,
        );
        const workerResume = rig.sdk.calls.find(
          (entry) => entry.operation === "resume",
        );
        expect(workerResume?.id).toBe("local-agent");
        expect(workerResume?.text).toBeUndefined();
        expect(
          rig.sdk.calls.filter((entry) => entry.operation === "send")[1]?.text,
        ).toContain("Review the result");
        const workerTools = workerResume?.options?.local?.customTools;
        if (!workerTools?.autonomy_delegate)
          return expect.unreachable("worker continuation tools missing");
        const base = "a".repeat(40);
        const head = "b".repeat(40);
        expect(
          lifecycle(path, "review-register", "worker", {
            parentThreadId: "parent",
            generation,
            eventId: "review-result",
            workerThreadId: "worker",
            taskId: "test",
            base,
            head,
            requestEventId: "start-reviewer",
          }),
        ).toHaveProperty("value");
        const review = JSON.parse(
          (await workerTools.autonomy_delegate.execute(
            {
              parentThreadId: "parent",
              generation,
              eventId: "start-reviewer",
              arguments: {
                target,
                model: "cursor-model",
                prompt: "Review base-sha to head-sha",
              },
            },
            {},
          )) as string,
        );
        expect(review).toMatchObject({
          outcome: "done",
          threadId: "reviewer",
          bound: true,
          acknowledgement: "first_turn",
        });
        await until(
          () =>
            rig.sdk.calls.filter((entry) => entry.operation === "send")
              .length === 3,
        );
        const reviewerTools = rig.sdk.calls.filter(
          (entry) => entry.operation === "create",
        )[1]?.options?.local?.customTools;
        if (!reviewerTools?.autonomy_send)
          return expect.unreachable("reviewer tools missing");
        const report = {
          threadId: "worker",
          reviewId: "review-result",
          review: {
            base,
            head,
            verdict: "lgtm",
            findingIds: [],
            evidence: "reviewed",
          },
          prompt: "LGTM base-sha head-sha",
        };
        expect(
          JSON.parse(
            (await reviewerTools.autonomy_send.execute(
              { ...report, threadId: "parent" },
              {},
            )) as string,
          ).outcome,
        ).toBe("rejected");
        gates[1]!.resolve();
        await until(() => completed(rig.sent) === 2);
        expect(
          JSON.parse(
            (await reviewerTools.autonomy_send.execute(report, {})) as string,
          ),
        ).toMatchObject({ outcome: "done", acknowledgement: "tool_only" });
        await until(
          () =>
            rig.sdk.calls.filter((entry) => entry.operation === "send")
              .length === 4,
        );
        expect(
          rig.sdk.calls.filter((entry) => entry.operation === "send")[3]?.text,
        ).toContain("LGTM base-sha head-sha");
        expect(
          sent
            .filter((entry) => entry.tool === "send_message_to_thread")
            .map((entry) => [entry.threadId, entry.arguments.threadId]),
        ).toEqual([
          ["worker", "parent"],
          ["parent", "worker"],
          ["reviewer", "worker"],
        ]);
      } finally {
        for (const gate of gates) gate.resolve();
        rig.close();
      }
    },
  );

  test("delivers concurrent autonomous events with the correct caller and blocks unknown and stale delivery", async () => {
    const forwarded: {
      threadId: string;
      tool: string;
      arguments: Record<string, unknown>;
    }[] = [];
    let loseAnswer = false;
    const request: ServerRequest = async (method, value, options) => {
      if (method !== "mcpServer/tool/call") return Result.ok({});
      let delivered = false;
      const write = () => {
        delivered = true;
        forwarded.push(value as (typeof forwarded)[number]);
      };

      if (options.guardWrite) options.guardWrite(write);
      else write();
      if (!delivered)
        return Result.err({
          _tag: "ServerRequestNotSent",
          message: "not sent",
        } as never);
      if (loseAnswer)
        return Result.err({
          _tag: "ServerRequestUnanswered",
          message: "unknown",
        } as never);
      return Result.ok({ content: [{ type: "text", text: "delivered" }] });
    };

    const rig = await fixture("default", request, true);
    const release = Promise.withResolvers<void>();
    try {
      const path = join(rig.dir, "threads.json");
      const grant = lifecycle(path, "start", "parent", {
        purpose: "test",
        scope: "test",
        repositories: ["demo"],
      });
      if (!("value" in grant)) return expect.unreachable("grant unavailable");
      const generation = (grant.value as { generation: string }).generation;
      for (const sourceThreadId of ["worker-a", "worker-b"]) {
        const admitted = admit(path, "delegate", "parent", {
          generation,
          eventId: sourceThreadId,
          arguments: { prompt: "work" },
        });
        if (!("value" in admitted))
          return expect.unreachable("delegation unavailable");
        beginWrite(path, admitted.value, () => {});
        recordFirstTurn(path, admitted.value, sourceThreadId);
        settle(path, admitted.value, "done", sourceThreadId);
      }

      rig.sdk.state.wait = () => release.promise;
      await rig.open("worker-a", 80);
      await rig.open("worker-b", 81);
      await rig.send(turn(82, "worker-a", "work"));
      await rig.send(turn(83, "worker-b", "work"));
      await until(
        () =>
          rig.sdk.calls.filter((call) => call.operation === "send").length ===
          2,
      );
      const providers = rig.sdk.calls
        .filter((call) => call.operation === "create")
        .map((call) => call.options?.local?.customTools);
      if (!providers[0]?.autonomy_send || !providers[1]?.autonomy_send)
        return expect.unreachable("autonomy tools missing");
      const input = {
        threadId: "parent",
        prompt: "result",
      };
      const answers = await Promise.all([
        providers[0].autonomy_send.execute(input, {}),
        providers[1].autonomy_send.execute(input, {}),
      ]);
      expect(
        answers.map((answer) => JSON.parse(answer as string).outcome),
      ).toEqual(["done", "done"]);
      expect(forwarded.map((entry) => entry.threadId).sort()).toEqual([
        "worker-a",
        "worker-b",
      ]);
      loseAnswer = true;
      const unknown = await providers[0].autonomy_send.execute(
        { ...input, prompt: "unknown" },
        {},
      );
      expect(JSON.parse(unknown as string).outcome).toBe("unknown");
      const afterUnknown = await providers[0].autonomy_send.execute(
        { ...input, prompt: "after-unknown" },
        {},
      );
      expect(JSON.parse(afterUnknown as string).outcome).toBe("not_sent");
      lifecycle(path, "stop", "parent", { generation });
      const stale = await providers[1].autonomy_send.execute(
        { ...input, prompt: "stale" },
        {},
      );
      expect(JSON.parse(stale as string).outcome).toBe("rejected");
      expect(forwarded).toHaveLength(3);
    } finally {
      release.resolve();
      rig.close();
    }
  });

  test.each([
    { name: "identity", failure: "meFails" as const },
    { name: "catalog", failure: "modelsFail" as const },
  ])(
    "does not open or send when the initial $name lookup fails",
    async ({ failure }) => {
      const rig = await fixture();
      try {
        await rig.open("thread", 1);
        rig.fake.state[failure] = true;
        expect(await rig.send(turn(21, "thread", "request"))).toBeNull();
        await until(() => completed(rig.sent) === 1);
        expect(rig.fake.calls.slice(-2).map((call) => call.operation)).toEqual([
          "me",
          "models",
        ]);
        expect(
          rig.sdk.calls.filter((call) =>
            ["create", "resume", "send"].includes(call.operation),
          ),
        ).toEqual([]);
      } finally {
        rig.close();
      }
    },
  );

  test("does not open or send when the login changes during the catalog lookup", async () => {
    const rig = await fixture();
    const release = Promise.withResolvers<void>();
    try {
      await rig.open("thread", 1);
      const entered = Promise.withResolvers<void>();
      rig.fake.state.beforeModels = async () => {
        entered.resolve();
        await release.promise;
      };

      expect(await rig.send(turn(21, "thread", "request"))).toBeNull();
      await entered.promise;
      const session = cursorSession({
        env: { XDG_CONFIG_HOME: rig.dir },
        loadSdk: rig.fake.loadSdk,
      });
      expect((await session.login(8)).isOk()).toBe(true);
      release.resolve();
      await until(() => completed(rig.sent) === 1);
      expect(
        rig.sdk.calls.filter((call) =>
          ["create", "resume", "send"].includes(call.operation),
        ),
      ).toEqual([]);
    } finally {
      release.resolve();
      rig.close();
    }
  });

  test("does not open or send after interruption during the catalog lookup", async () => {
    const rig = await fixture();
    const release = Promise.withResolvers<void>();
    try {
      await rig.open("thread", 1);
      const entered = Promise.withResolvers<void>();
      rig.fake.state.beforeModels = async () => {
        entered.resolve();
        await release.promise;
      };

      expect(await rig.send(turn(21, "thread", "request"))).toBeNull();
      await entered.promise;
      const started = rig.sent.find(
        (message) => (message as { method?: string }).method === "turn/started",
      ) as { params: { turn: { id: string } } } | undefined;
      if (started === undefined) return expect.unreachable("turn not started");
      await rig.send({
        id: 22,
        method: "turn/interrupt",
        params: { threadId: "thread", turnId: started.params.turn.id },
      });
      release.resolve();
      await until(() => completed(rig.sent) === 1);
      expect(
        rig.sdk.calls.filter((call) =>
          ["create", "resume", "send"].includes(call.operation),
        ),
      ).toEqual([]);
    } finally {
      release.resolve();
      rig.close();
    }
  });

  test("runs two threads while their identity checks and runs overlap", async () => {
    const rig = await fixture();
    try {
      const { fake, sdk, sent, send, open } = rig;
      await open("thread", 1);
      await open("thread-2", 2);
      const bothChecking = Promise.withResolvers<void>();
      const releaseChecks = Promise.withResolvers<void>();
      const releaseRuns = Promise.withResolvers<void>();
      let checks = 0;
      fake.state.beforeMe = async () => {
        checks++;
        if (checks <= 2) {
          if (checks === 2) bothChecking.resolve();
          await releaseChecks.promise;
        }
      };

      sdk.state.wait = () => releaseRuns.promise;
      expect(await send(turn(21, "thread", "one"))).toBeNull();
      expect(await send(turn(22, "thread-2", "two"))).toBeNull();
      const overlapped = await Promise.race([
        bothChecking.promise.then(() => true),
        Bun.sleep(2000).then(() => false),
      ]);
      releaseChecks.resolve();
      expect(overlapped).toBe(true);
      await until(
        () =>
          sdk.calls.filter((call) => call.operation === "send").length === 2,
      );
      expect(completed(sent)).toBe(0);
      releaseRuns.resolve();
      await until(() => completed(sent) === 2);
    } finally {
      rig.close();
    }
  });

  test("sends a new manual recovery prompt once after verifying the idle conversation", async () => {
    const rig = await fixture();
    try {
      const { sdk, sent, send, open, store } = rig;
      await open("thread", 1);
      sdk.state.sendFails = true;
      await send(
        turn(30, "thread", "uncertain", {
          clientUserMessageId: "unknown-1",
          turnTrigger: "composer",
        }),
      );
      await until(() => store.get("thread")?.runState === "outcomeUnknown");
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
      sdk.state.sendFails = false;
      await send(
        turn(31, "thread", "inspect and continue", {
          clientUserMessageId: "recovery-1",
          turnTrigger: "composer",
        }),
      );
      await until(
        () => completed(sent) === 2 && store.get("thread")?.runState === "idle",
      );
      const sends = sdk.calls.filter((call) => call.operation === "send");
      expect(sends).toHaveLength(2);
      expect(sends[1]?.text).toContain("inspect and continue");
      expect(sends[1]?.text).toContain("<harnexus_recovery>");
    } finally {
      rig.close();
    }
  });

  test("refuses manual recovery while another owner is active", async () => {
    const rig = await fixture();
    try {
      const { sdk, sent, send, open, store } = rig;
      await open("thread", 1);
      sdk.state.sendFails = true;
      expect(
        await send(
          turn(30, "thread", "may have sent", {
            clientUserMessageId: "unknown-1",
            turnTrigger: "composer",
          }),
        ),
      ).toBeNull();
      await until(() => store.get("thread")?.runState === "outcomeUnknown");
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
      sdk.state.sendFails = false;
      sdk.state.resumeBusy = true;
      expect(
        await send(
          turn(31, "thread", "manual recovery", {
            clientUserMessageId: "recovery-1",
            turnTrigger: "composer",
          }),
        ),
      ).toBeNull();
      await until(
        () =>
          completed(sent) === 2 &&
          store.get("thread")?.runState === "outcomeUnknown",
      );
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
      expect(JSON.stringify(sent)).toContain(
        "Cursor recovery cannot be verified",
      );
    } finally {
      rig.close();
    }
  });

  test("keeps a disconnected run unknown and refuses a later ordinary message", async () => {
    const rig = await fixture();
    try {
      const { sdk, sent, send, open, store } = rig;
      await open("thread", 1);
      sdk.state.runError = {
        code: "unavailable",
        message: "synthetic disconnect",
      };
      expect(
        await send(
          turn(40, "thread", "request", {
            clientUserMessageId: "disconnect-1",
          }),
        ),
      ).toBeNull();
      await until(() => store.get("thread")?.runState === "outcomeUnknown");
      expect(completed(sent)).toBe(1);
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
      expect(
        await send(
          turn(41, "thread", "later", { clientUserMessageId: "later-1" }),
        ),
      ).toBeNull();
      await until(() =>
        sent.some((message) => "id" in message && message.id === 41),
      );
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
      expect(store.get("thread")?.runState).toBe("outcomeUnknown");
    } finally {
      rig.close();
    }
  });

  test("accepts the next ordinary message after a run that failed without starting", async () => {
    const rig = await fixture();
    try {
      const { sdk, sent, send, open, store } = rig;
      await open("thread", 1);
      const messages = sdk.state.messages;
      sdk.state.messages = [];
      sdk.state.notStarted = true;
      sdk.state.runError = {
        code: "unavailable",
        message: "synthetic disconnect",
      };
      expect(
        await send(
          turn(40, "thread", "request", {
            clientUserMessageId: "unstarted-1",
          }),
        ),
      ).toBeNull();
      await until(() => completed(sent) === 1);
      expect(JSON.stringify(sent)).toContain(
        "the run never started, so nothing ran",
      );
      expect(store.get("thread")?.runState).not.toBe("outcomeUnknown");
      sdk.state.messages = messages;
      sdk.state.notStarted = false;
      delete sdk.state.runError;
      expect(
        await send(
          turn(41, "thread", "again", { clientUserMessageId: "unstarted-2" }),
        ),
      ).toBeNull();
      await until(() => completed(sent) === 2);
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(2);
      expect(JSON.stringify(sent)).not.toContain(
        "stopped before its outcome was known",
      );
    } finally {
      rig.close();
    }
  });

  test("clears the running marker for a documented terminal limit failure", async () => {
    const rig = await fixture();
    try {
      const { sdk, sent, send, open, store } = rig;
      await open("thread", 1);
      sdk.state.runError = {
        code: "run_limit_reached",
        message: "synthetic limit",
      };
      expect(
        await send(
          turn(50, "thread", "request", { clientUserMessageId: "limit-1" }),
        ),
      ).toBeNull();
      await until(
        () => completed(sent) === 1 && store.get("thread")?.runState === "idle",
      );
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(1);
      delete sdk.state.runError;
      expect(
        await send(
          turn(51, "thread", "next", { clientUserMessageId: "limit-2" }),
        ),
      ).toBeNull();
      await until(
        () => completed(sent) === 2 && store.get("thread")?.runState === "idle",
      );
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(2);
    } finally {
      rig.close();
    }
  });
});

const parentApp = (
  getRig: () => Awaited<ReturnType<typeof fixture>>,
  result: string,
) => {
  const forwarded: {
    threadId: string;
    tool: string;
    arguments: Record<string, unknown>;
  }[] = [];
  const request: ServerRequest = async (method, value, options) => {
    if (method !== "mcpServer/tool/call") return Result.ok({});
    const entry = value as (typeof forwarded)[number];
    let delivered = false;
    const forward = () => {
      delivered = true;
      forwarded.push(entry);
    };

    if (options.guardWrite) options.guardWrite(forward);
    else forward();
    if (!delivered)
      return Result.err({
        _tag: "ServerRequestNotSent",
        message: "not sent",
      } as never);
    if (entry.tool === "create_thread") {
      const rig = getRig();
      await rig.send({
        id: 900,
        method: "turn/start",
        params: {
          threadId: "child",
          model: entry.arguments.model,
          cwd: rig.dir,
          input: [],
          toolOutput: {
            name: "create_thread",
            namespace: "codex_app",
            output: `<codex_delegation><source_thread_id>${entry.threadId}</source_thread_id><prompt>${entry.arguments.prompt}</prompt></codex_delegation>`,
          },
        },
      });
    }

    if (entry.tool === "read_thread")
      return Result.ok({
        content: [
          { type: "text", text: JSON.stringify({ threadId: "child", result }) },
        ],
      });
    return Result.ok({ content: [{ type: "text", text: "accepted" }] });
  };

  return { request, forwarded };
};

const fixture = async (
  permissionMode: "default" | "auto" = "auto",
  request?: ServerRequest,
  autonomy = false,
  allowClaude = false,
  reuse?: {
    dir: string;
    sdk: ReturnType<typeof fakeCursorAgent>;
    fake: ReturnType<typeof fakeCursor>;
  },
) => {
  const dir = reuse?.dir ?? (await mkdtemp(join(tmpdir(), "cursor-bridge-")));
  if (reuse === undefined) dirs.push(dir);
  const skillDir = join(dir, "skills", "demo");
  await mkdir(skillDir, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  await writeFile(skillPath, "Synthetic skill instructions\n");
  const fake = reuse?.fake ?? fakeCursor();
  fake.state.models = [{ id: "model", displayName: "Cursor model" }];
  const session = cursorSession({
    env: { XDG_CONFIG_HOME: dir },
    loadSdk: fake.loadSdk,
  });
  if (reuse === undefined) expect((await session.login(7)).isOk()).toBe(true);
  const modelList = await session.models();
  if (modelList.isErr()) return expect.unreachable("catalog missing");
  const sdk = reuse?.sdk ?? fakeCursorAgent();
  const agents = createCursorAgents({
    stateRoot: join(dir, "cursor"),
    workspaceRef: dir,
    load: sdk.load,
  });
  const opened = await openThreadStore(join(dir, "threads.json"));
  if (opened.isErr()) return expect.unreachable("store unavailable");
  const store = opened.value;
  const sideChatStore = (await openSideChatStore(sideChatsPath(dir))).unwrap();
  const sent: object[] = [];
  const catalog = createModelCatalog();
  const threads = connectClaudeThreads({
    store,
    sideChatStore,
    permissionMode,
    ...(autonomy && { autonomyStatePath: join(dir, "threads.json") }),
    cursor: { session, agents, models: () => modelList.value.models },
    cloudLinks: createMemoryCloudLinks(),
    request: request ?? (async () => Result.ok({})),
    startSession: async (settings) =>
      allowClaude
        ? startClaudeSession(
            settings,
            fakeClaude({
              subscriptionType: "Claude Max",
              apiProvider: "firstParty",
            }).runtime,
          )
        : expect.unreachable("Cursor must not run on Claude"),
    findSession: async () => Result.ok(false),
    listConversations: async () => Result.ok([]),
    lastRecordOf: async () => Result.ok(null),
    readSession: async () => Result.ok([]),
    readSubagents: async () => Result.ok([]),
    effortRule: (model, picked) =>
      model.startsWith("cursor-")
        ? picked
        : effortRule({}, catalog.effortsOf)(model, picked),
    claudeModels: catalog.models,
    codexHome: dir,
    cronRecord: createMemoryCronRecord(),
    send: (message) => sent.push(message),
    log: () => {},
  });
  const send = (message: object) =>
    threads.router.fromApp(Buffer.from(`${JSON.stringify(message)}\n`));
  await send({ id: 10, method: "model/list", params: {} });
  await threads.router.fromServer(
    Buffer.from(
      `${JSON.stringify({ id: 10, result: { data: [{ id: "gpt" }], nextCursor: null } })}\n`,
    ),
  );
  const open = async (threadId: string, id: number) => {
    const start = await send({
      id,
      method: "thread/start",
      params: { cwd: dir, model: "cursor-model" },
    });
    expect(start && JSON.parse(start.toString()).params.model).toBeUndefined();
    const response = await threads.router.fromServer(
      Buffer.from(
        `${JSON.stringify({ id, result: { thread: { id: threadId, cwd: dir, model: "gpt" }, cwd: dir, model: "gpt" } })}\n`,
      ),
    );
    expect(JSON.parse(response.toString()).result.model).toBe("cursor-model");
  };

  return {
    dir,
    fake,
    sdk,
    sent,
    send,
    fromServer: (message: object) =>
      threads.router.fromServer(Buffer.from(`${JSON.stringify(message)}\n`)),
    open,
    store,
    sideChatStore,
    skillPath,
    gateway: threads.callGateway,
    close: threads.closeAll,
  };
};

const turn = (
  id: number,
  threadId: string,
  text: string,
  extra: object = {},
) => ({
  id,
  method: "turn/start",
  params: {
    threadId,
    input: [{ type: "text", text, text_elements: [] }],
    ...extra,
  },
});
const completed = (sent: object[]) =>
  sent.filter(
    (message) => "method" in message && message.method === "turn/completed",
  ).length;
const until = async (condition: () => boolean) => {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 1000) return expect.unreachable("turn did not complete");
    await Bun.sleep(2);
  }
};
