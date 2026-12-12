import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

import { createModelCatalog, effortRule } from "../infra/claude/models.ts";
import { createMemoryCronRecord } from "../infra/codex/testing/cron-record.ts";
import { createCursorAgents } from "../infra/cursor/agent.boundary.ts";
import { cursorSession } from "../infra/cursor/session.ts";
import { fakeCursorAgent } from "../infra/cursor/testing/fake-agent.ts";
import { fakeCursor } from "../infra/cursor/testing/fake-cursor.ts";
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
  test("routes a text turn and a resumed turn through the fake SDK", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-bridge-"));
    dirs.push(dir);
    const skillDir = join(dir, "skills", "demo");
    await mkdir(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    await writeFile(skillPath, "Synthetic skill instructions\n");
    const fake = fakeCursor();
    fake.state.models = [{ id: "model", displayName: "Cursor model" }];
    const session = cursorSession({
      env: { XDG_CONFIG_HOME: dir },
      loadSdk: fake.loadSdk,
    });
    expect((await session.login(7)).isOk()).toBe(true);
    const modelList = await session.models();
    if (modelList.isErr()) return expect.unreachable("catalog missing");
    const sdk = fakeCursorAgent();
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
    const agents = createCursorAgents({
      stateRoot: join(dir, "cursor"),
      workspaceRef: dir,
      load: sdk.load,
    });
    const opened = await openThreadStore(join(dir, "threads.json"));
    if (opened.isErr()) return expect.unreachable("store unavailable");
    const sent: object[] = [];
    const catalog = createModelCatalog();
    const threads = connectClaudeThreads({
      store: opened.value,
      cursor: { session, agents, models: () => modelList.value.models },
      cloudLinks: createMemoryCloudLinks(),
      request: async () => Result.ok({}),
      startSession: async () =>
        expect.unreachable("Cursor must not run on Claude"),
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
    try {
      await send({ id: 10, method: "model/list", params: {} });
      await threads.router.fromServer(
        Buffer.from(
          `${JSON.stringify({ id: 10, result: { data: [{ id: "gpt" }], nextCursor: null } })}\n`,
        ),
      );
      const start = await send({
        id: 1,
        method: "thread/start",
        params: { cwd: dir, model: "cursor-model" },
      });
      expect(
        start && JSON.parse(start.toString()).params.model,
      ).toBeUndefined();
      const answer = await threads.router.fromServer(
        Buffer.from(
          `${JSON.stringify({ id: 1, result: { thread: { id: "thread", cwd: dir, model: "gpt" }, cwd: dir, model: "gpt" } })}\n`,
        ),
      );
      expect(JSON.parse(answer.toString()).result.model).toBe("cursor-model");
      expect(
        await send({
          id: 2,
          method: "turn/start",
          params: {
            threadId: "thread",
            model: "cursor-model",
            effort: "medium",
            cwd: dir,
            input: [
              {
                type: "text",
                text: `Use [$demo](${skillPath})`,
                text_elements: [],
              },
            ],
          },
        }),
      ).toBeNull();
      await until(
        () =>
          sent.filter(
            (message) =>
              "method" in message && message.method === "turn/completed",
          ).length === 1,
      );
      expect(sdk.calls.map((call) => call.operation)).toEqual([
        "create",
        "send",
        "wait",
        "close",
      ]);
      expect(sdk.calls[0]?.options).toMatchObject({
        apiKey: fake.state.key,
        teamId: 7,
        tools: [],
        local: { cwd: dir, settingSources: ["team", "mdm"] },
      });
      expect(
        sdk.calls[1]?.text?.match(/Synthetic skill instructions/g),
      ).toHaveLength(1);
      expect(JSON.stringify(sent)).toContain('"totalTokens":13');
      expect(JSON.stringify(sent)).toContain('"reasoningOutputTokens":2');
      expect(JSON.stringify(sent)).toContain("Synthetic answer");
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
      expect(JSON.stringify(sent)).not.toContain("private thinking");
      expect(JSON.stringify(sent)).not.toContain("hidden args");
      expect(JSON.stringify(sent)).not.toContain("hidden result");
      expect(JSON.stringify(sent)).toContain(
        "actual model used by Cursor is unknown",
      );
      expect(
        sent.filter(
          (message) =>
            "method" in message &&
            message.method === "thread/tokenUsage/updated",
        ),
      ).toHaveLength(1);
      expect(
        await send({
          id: 3,
          method: "turn/start",
          params: {
            threadId: "thread",
            input: [{ type: "text", text: "follow up", text_elements: [] }],
          },
        }),
      ).toBeNull();
      await until(
        () =>
          sent.filter(
            (message) =>
              "method" in message && message.method === "turn/completed",
          ).length === 2,
      );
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

      await send({
        id: 20,
        method: "thread/start",
        params: { cwd: dir, model: "cursor-model" },
      });
      await threads.router.fromServer(
        Buffer.from(
          `${JSON.stringify({ id: 20, result: { thread: { id: "thread-2", cwd: dir, model: "gpt" }, cwd: dir, model: "gpt" } })}\n`,
        ),
      );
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
      await send({
        id: 21,
        method: "turn/start",
        params: {
          threadId: "thread",
          input: [{ type: "text", text: "concurrent one", text_elements: [] }],
        },
      });
      await send({
        id: 22,
        method: "turn/start",
        params: {
          threadId: "thread-2",
          input: [{ type: "text", text: "concurrent two", text_elements: [] }],
        },
      });
      const overlapped = await Promise.race([
        bothChecking.promise.then(() => true),
        Bun.sleep(2000).then(() => false),
      ]);
      releaseChecks.resolve();
      expect(overlapped).toBe(true);
      await until(
        () =>
          sdk.calls.filter((call) => call.operation === "send").length === 4,
      );
      expect(
        sent.filter(
          (message) =>
            "method" in message && message.method === "turn/completed",
        ),
      ).toHaveLength(2);
      releaseRuns.resolve();
      await until(
        () =>
          sent.filter(
            (message) =>
              "method" in message && message.method === "turn/completed",
          ).length === 4,
      );
      sdk.state.sendFails = true;
      await send({
        id: 30,
        method: "turn/start",
        params: {
          threadId: "thread",
          clientUserMessageId: "unknown-1",
          turnTrigger: "composer",
          input: [{ type: "text", text: "may have sent", text_elements: [] }],
        },
      });
      await until(
        () => opened.value.get("thread")?.runState === "outcomeUnknown",
      );
      const sendsBeforeRecovery = sdk.calls.filter(
        (call) => call.operation === "send",
      ).length;
      sdk.state.sendFails = false;
      await send({
        id: 31,
        method: "turn/start",
        params: {
          threadId: "thread",
          clientUserMessageId: "recovery-1",
          turnTrigger: "composer",
          input: [{ type: "text", text: "manual recovery", text_elements: [] }],
        },
      });
      await until(() =>
        sent.some((message) => "id" in message && message.id === 31),
      );
      await until(
        () =>
          sent.filter(
            (message) =>
              "method" in message && message.method === "turn/completed",
          ).length === 6,
      );
      await until(
        () => opened.value.get("thread")?.runState === "outcomeUnknown",
      );
      expect(
        sdk.calls.filter((call) => call.operation === "send"),
      ).toHaveLength(sendsBeforeRecovery);
      expect(opened.value.get("thread")?.runState).toBe("outcomeUnknown");
      expect(JSON.stringify(sent)).toContain(
        "Cursor recovery is not available yet",
      );
    } finally {
      threads.closeAll();
    }
  });
});

const until = async (condition: () => boolean) => {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 1000) return expect.unreachable("turn did not complete");
    await Bun.sleep(2);
  }
};
