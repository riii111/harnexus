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
        tools: ["read", "grep", "glob", "ls"],
        local: { cwd: dir, settingSources: ["team", "mdm"], autoReview: false },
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

const fixture = async (permissionMode: "default" | "auto" = "auto") => {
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
  const agents = createCursorAgents({
    stateRoot: join(dir, "cursor"),
    workspaceRef: dir,
    load: sdk.load,
  });
  const opened = await openThreadStore(join(dir, "threads.json"));
  if (opened.isErr()) return expect.unreachable("store unavailable");
  const store = opened.value;
  const sent: object[] = [];
  const catalog = createModelCatalog();
  const threads = connectClaudeThreads({
    store,
    permissionMode,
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
    open,
    store,
    skillPath,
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
