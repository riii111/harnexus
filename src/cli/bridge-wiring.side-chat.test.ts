import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AccountInfo } from "@anthropic-ai/claude-agent-sdk";
import { Result } from "better-result";

import {
  prompt,
  reply,
  text,
} from "../features/conversation/testing/session-record.ts";
import { createModelCatalog, effortRule } from "../infra/claude/models.ts";
import {
  type ClaudeSessionSettings,
  startClaudeSession,
} from "../infra/claude/session.ts";
import { fakeClaude } from "../infra/claude/testing/fake-claude.ts";
import type { ServerRequest } from "../infra/codex/server-requests.ts";
import { createMemoryCronRecord } from "../infra/codex/testing/cron-record.ts";
import {
  openSideChatStore,
  sideChatsPath,
  unreadableSideChats,
} from "../infra/side-chat-store.ts";
import { createMemoryCloudLinks } from "../infra/testing/cloud-links.ts";
import { openThreadStore } from "../infra/thread-store.ts";
import { connectClaudeThreads } from "./bridge-wiring.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "harnexus-side-chats-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("connectClaudeThreads with a saved side chat of a Claude thread", () => {
  test("hands the main conversation to Codex once, with the first message after a restart", async () => {
    const opening = await connect();
    await opening.router.fromApp(SAVED_FORK);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    await until(async () => (await opening.saved()) === 1);
    opening.closeAll();

    const restarted = await connect();
    const first = await restarted.router.fromApp(TURN_ON_CODEX);
    await until(async () => (await restarted.saved()) === 0);
    restarted.closeAll();
    const again = await connect();
    const next = await again.router.fromApp(TURN_ON_CODEX);
    again.closeAll();

    expect(restarted.injects.map(([threadId]) => threadId)).toEqual([
      "th-side",
    ]);
    expect(JSON.stringify(restarted.injects[0]?.[1])).toContain("first answer");
    expect(first).toBe(TURN_ON_CODEX);
    expect(next).toBe(TURN_ON_CODEX);
    expect(again.injects).toEqual([]);
  });

  test("starts the Claude conversation of a side chat that stays on Claude from the main conversation as it stood when it opened, after a restart", async () => {
    const opening = await connect();
    await opening.router.fromApp(SAVED_FORK);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    await until(async () => (await opening.saved()) === 1);
    opening.closeAll();

    const restarted = await connect();
    await restarted.router.fromApp(TURN_ON_CLAUDE);
    await until(async () => restarted.sessions.length > 0);
    restarted.closeAll();

    expect(restarted.sessions[0]).toMatchObject({
      resume: "session-main",
      forkSession: true,
      resumeAt: "a1",
      instructions: SIDE_CHAT_INSTRUCTIONS,
    });
  });

  test("removes a saved side chat after the app server accepts deletion", async () => {
    const opening = await connect();
    await opening.router.fromApp(SAVED_FORK);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    await until(async () => (await opening.saved()) === 1);
    opening.closeAll();

    const restarted = await connect();
    const deletion = line({
      id: 14,
      method: "thread/delete",
      params: { threadId: "th-side" },
    });
    const deleted = line({ id: 14, result: {} });

    expect(await restarted.router.fromApp(deletion)).toBe(deletion);
    expect(await restarted.saved()).toBe(1);
    expect(await restarted.router.fromServer(deleted)).toBe(deleted);
    await until(async () => (await restarted.saved()) === 0);
    restarted.closeAll();

    expect(await restarted.saved()).toBe(0);
  });

  test.each([
    {
      name: "without restarting",
      prepare: async (opening: Awaited<ReturnType<typeof connect>>) => opening,
    },
    {
      name: "after restarting",
      prepare: async (opening: Awaited<ReturnType<typeof connect>>) => {
        opening.closeAll();
        return connect();
      },
    },
  ])(
    "starts Claude from its parent when a side chat opened on Codex picks Claude $name",
    async ({ prepare }) => {
      const opening = await connect();
      const fork = line({
        id: 9,
        method: "thread/fork",
        params: {
          threadId: "th-main",
          attachToSource: true,
          developerInstructions: SIDE_CHAT_INSTRUCTIONS,
          model: "gpt-fixture",
        },
      });
      expect(await opening.router.fromApp(fork)).toBe(fork);
      await opening.router.fromServer(SIDE_CHAT_OPENED);
      await until(async () => (await opening.saved()) === 1);
      expect(await opening.saved()).toBe(1);

      const active = await prepare(opening);
      await active.router.fromApp(PICK_CLAUDE);
      await active.router.fromApp(TURN_ON_CLAUDE);
      await until(async () => active.sessions.length > 0);
      active.closeAll();

      expect(active.sessions).toHaveLength(1);
      const session = active.sessions[0];
      expect({
        resume: session?.resume,
        forkSession: session?.forkSession,
        resumeAt: session?.resumeAt,
        instructions: session?.instructions,
      }).toEqual({
        resume: "session-main",
        forkSession: true,
        resumeAt: "a1",
        instructions: SIDE_CHAT_INSTRUCTIONS,
      });
    },
  );

  test("reopens a side chat picked on Codex before a restart on that model after it", async () => {
    const opening = await connect();
    await opening.router.fromApp(SAVED_FORK);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    await opening.router.fromApp(PICK_CODEX);
    await until(async () => (await opening.savedChoice()) === "gpt-fixture");
    opening.closeAll();

    const restarted = await connect();
    const resume = line({
      id: 13,
      method: "thread/resume",
      params: { threadId: "th-side" },
    });
    const forwarded = await restarted.router.fromApp(resume);
    const reopened = await restarted.router.fromServer(
      line({
        id: 13,
        result: {
          thread: { id: "th-side", model: MODEL, cwd: "/fixture/work" },
          model: MODEL,
          cwd: "/fixture/work",
        },
      }),
    );
    restarted.closeAll();

    expect(forwarded).toBe(resume);
    expect(JSON.parse(String(reopened)).result.model).toBe("gpt-fixture");
  });

  test("takes no message in a side chat whose saved file holds a truncated record after a restart", async () => {
    const opening = await connect();
    await opening.router.fromApp(SAVED_FORK);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    await until(async () => (await opening.saved()) === 1);
    opening.closeAll();
    await writeFile(
      join(
        sideChatsPath(dir),
        `${Buffer.from("th-side").toString("hex")}.json`,
      ),
      '{"threadId":"th-side"',
    );

    const restarted = await connect();
    const refused = await restarted.router.fromApp(TURN_ON_CODEX);
    restarted.closeAll();

    expect(refused).toBeNull();
    expect(restarted.injects).toEqual([]);
    expect(restarted.sent).toContainEqual({
      id: 10,
      error: expect.objectContaining({
        message: expect.stringContaining("could not confirm"),
      }),
    });
  });

  test("sends nothing to a thread that might be a side chat and opens none while the folder cannot be listed", async () => {
    const opening = await connect();
    await opening.router.fromApp(SAVED_FORK);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    await until(async () => (await opening.saved()) === 1);
    opening.closeAll();
    await rm(sideChatsPath(dir), { recursive: true });
    await writeFile(sideChatsPath(dir), "a file where the folder should be");

    const restarted = await connect();
    const sent = await restarted.router.fromApp(TURN_ON_CODEX);
    const forked = await restarted.router.fromApp(SAVED_FORK);
    const pickedClaude = await restarted.router.fromApp(PICK_CLAUDE);
    await restarted.router.fromApp(TURN_ON_CLAUDE);
    restarted.closeAll();

    expect(sent).toBeNull();
    expect(forked).toBeNull();
    expect(pickedClaude).toBeNull();
    expect(restarted.sessions).toEqual([]);
    expect(restarted.injects).toEqual([]);
    expect(restarted.sent).toContainEqual({
      id: 10,
      error: expect.objectContaining({
        message: expect.stringContaining("cannot tell whether this thread"),
      }),
    });
    expect(restarted.sent).toContainEqual({
      id: 9,
      error: expect.objectContaining({
        message: expect.stringContaining("was not opened"),
      }),
    });
  });

  test("keeps a side chat that stopped on an unknown hand-over stopped after a restart", async () => {
    const opening = await connect({ inject: unanswered() });
    await opening.router.fromApp(SAVED_FORK);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    await until(async () => (await opening.saved()) === 1);
    await opening.router.fromApp(TURN_ON_CODEX);
    opening.closeAll();

    const restarted = await connect();
    const refused = await restarted.router.fromApp(TURN_ON_CODEX);
    restarted.closeAll();

    expect(refused).toBeNull();
    expect(restarted.injects).toEqual([]);
    expect(restarted.sent).toContainEqual({
      id: 10,
      error: expect.objectContaining({
        message: expect.stringContaining("could not confirm"),
      }),
    });
  });
});

describe("connectClaudeThreads with a Cursor parent", () => {
  test("fixes completed answers at opening and injects them once into the Codex child", async () => {
    const cursor = cursorFixture();
    const opening = await connect({ cursor });
    const fork = line({
      id: 9,
      method: "thread/fork",
      params: {
        threadId: "th-main",
        attachToSource: true,
        model: "gpt-fixture",
      },
    });
    expect(await opening.router.fromApp(fork)).toEqual(fork);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    cursor.runs.push(run("b", 2, "answer B"));
    opening.closeAll();
    const active = await connect({ cursor });
    expect(await active.router.fromApp(TURN_ON_CODEX)).toEqual(TURN_ON_CODEX);
    expect(await active.router.fromApp(TURN_ON_CODEX)).toEqual(TURN_ON_CODEX);
    const written = JSON.stringify(active.injects);
    expect(active.injects.map(([id]) => id)).toEqual(["th-side"]);
    expect(written).toContain("answer A");
    expect(written).not.toContain("answer B");
    expect(written).toContain("questions are unavailable");
    active.closeAll();
  });

  test.each([{ change: "missing" }, { change: "identity" }] as const)(
    "refuses sending when the parent changes: $change",
    async ({ change }) => {
      const cursor = cursorFixture();
      const opening = await connect({ cursor });
      const fork = line({
        id: 9,
        method: "thread/fork",
        params: { threadId: "th-main", ephemeral: true, model: "gpt-fixture" },
      });
      await opening.router.fromApp(fork);
      await opening.router.fromServer(SIDE_CHAT_OPENED);
      if (change === "missing") cursor.runs.length = 0;
      else cursor.identity.loginId = "other";
      expect(await opening.router.fromApp(TURN_ON_CODEX)).toBeNull();
      expect(opening.injects).toEqual([]);
      opening.closeAll();
    },
  );

  test("starts without an injection for a verified empty parent", async () => {
    const cursor = cursorFixture();
    cursor.runs.length = 0;
    const active = await connect({ cursor });
    const fork = line({
      id: 9,
      method: "thread/fork",
      params: { threadId: "th-main", ephemeral: true, model: "gpt-fixture" },
    });
    await active.router.fromApp(fork);
    await active.router.fromServer(SIDE_CHAT_OPENED);
    expect(await active.router.fromApp(TURN_ON_CODEX)).toEqual(TURN_ON_CODEX);
    expect(active.injects).toEqual([]);
    active.closeAll();
  });

  test("keeps an unbound empty parent's snapshot empty after its first run", async () => {
    const cursor = cursorFixture();
    cursor.unbound = true;
    const active = await connect({ cursor });
    const fork = line({
      id: 9,
      method: "thread/fork",
      params: {
        threadId: "th-main",
        attachToSource: true,
        model: "gpt-fixture",
      },
    });
    await active.router.fromApp(fork);
    await active.router.fromServer(SIDE_CHAT_OPENED);
    const bound = await active.store.bindCursor(
      "th-main",
      { ...cursor.identity, agentId: "agent" },
      new AbortController().signal,
    );
    expect(bound.isOk()).toBe(true);
    expect(await active.router.fromApp(TURN_ON_CODEX)).toEqual(TURN_ON_CODEX);
    expect(active.injects).toEqual([]);
    active.closeAll();
  });

  test.each([{ mismatch: "identity" }, { mismatch: "workspace" }] as const)(
    "refuses an empty parent's new binding with a different $mismatch",
    async ({ mismatch }) => {
      const cursor = cursorFixture();
      cursor.unbound = true;
      const active = await connect({ cursor });
      const fork = line({
        id: 9,
        method: "thread/fork",
        params: { threadId: "th-main", ephemeral: true, model: "gpt-fixture" },
      });
      await active.router.fromApp(fork);
      await active.router.fromServer(SIDE_CHAT_OPENED);
      const identity =
        mismatch === "identity"
          ? { ...cursor.identity, loginId: "other" }
          : cursor.identity;
      await active.store.bindCursor(
        "th-main",
        { ...identity, agentId: "agent" },
        new AbortController().signal,
      );
      if (mismatch === "workspace")
        cursor.agents.ownsAgent = async () => Result.ok(false);
      expect(await active.router.fromApp(TURN_ON_CODEX)).toBeNull();
      expect(active.injects).toEqual([]);
      active.closeAll();
    },
  );

  test.each([
    { code: -32602, blocked: false },
    { code: -32603, blocked: true },
  ])(
    "handles fork error $code according to whether creation failed definitively",
    async ({ code, blocked }) => {
      const cursor = cursorFixture();
      const active = await connect({ cursor });
      const fork = line({
        id: 9,
        method: "thread/fork",
        params: {
          threadId: "th-main",
          attachToSource: true,
          model: "gpt-fixture",
        },
      });
      await active.router.fromApp(fork);
      const error = line({ id: 9, error: { code, message: "fixture error" } });
      expect(await active.router.fromServer(error)).toEqual(error);
      const other = line({
        id: 10,
        method: "turn/start",
        params: { threadId: "th-other", model: "gpt-fixture", input: [] },
      });
      expect(await active.router.fromApp(other)).toEqual(
        blocked ? null : other,
      );
      if (!blocked) {
        expect(await active.router.fromApp(fork)).toEqual(fork);
        await active.router.fromServer(SIDE_CHAT_OPENED);
      }

      active.closeAll();
    },
  );

  test("does not retry an unconfirmed injection after restart", async () => {
    const cursor = cursorFixture();
    const opening = await connect({ cursor, inject: unanswered() });
    const fork = line({
      id: 9,
      method: "thread/fork",
      params: {
        threadId: "th-main",
        attachToSource: true,
        model: "gpt-fixture",
      },
    });
    await opening.router.fromApp(fork);
    await opening.router.fromServer(SIDE_CHAT_OPENED);
    expect(await opening.router.fromApp(TURN_ON_CODEX)).toBeNull();
    opening.closeAll();
    const restarted = await connect({ cursor });
    expect(await restarted.router.fromApp(TURN_ON_CODEX)).toBeNull();
    expect(restarted.injects).toEqual([]);
    restarted.closeAll();
  });

  test("blocks an unknown child after restart if opening did not finish saving", async () => {
    const cursor = cursorFixture();
    const opening = await connect({ cursor });
    const fork = line({
      id: 9,
      method: "thread/fork",
      params: {
        threadId: "th-main",
        attachToSource: true,
        model: "gpt-fixture",
      },
    });
    expect(await opening.router.fromApp(fork)).toEqual(fork);
    opening.closeAll();
    const restarted = await connect({ cursor });
    expect(await restarted.router.fromApp(TURN_ON_CODEX)).toBeNull();
    expect(restarted.injects).toEqual([]);
    restarted.closeAll();
  });

  test("removes a kept Cursor side chat after the server confirms deletion", async () => {
    const active = await connect({ cursor: cursorFixture() });
    const fork = line({
      id: 9,
      method: "thread/fork",
      params: {
        threadId: "th-main",
        attachToSource: true,
        model: "gpt-fixture",
      },
    });
    await active.router.fromApp(fork);
    await active.router.fromServer(SIDE_CHAT_OPENED);
    const deletion = line({
      id: 14,
      method: "thread/delete",
      params: { threadId: "th-side" },
    });
    expect(await active.router.fromApp(deletion)).toEqual(deletion);
    await active.router.fromServer(line({ id: 14, result: {} }));
    await until(async () => (await active.saved()) === 0);
    expect(await active.saved()).toBe(0);
    active.closeAll();
  });
});

const connect = async ({
  inject = async () => Result.ok({}),
  cursor,
}: {
  inject?: ServerRequest;
  cursor?: ReturnType<typeof cursorFixture>;
} = {}) => {
  const store = (await openThreadStore(join(dir, "threads.json"))).unwrap();
  const opened = await openSideChatStore(sideChatsPath(dir));
  const sideChats = opened.isOk() ? opened.value : unreadableSideChats();
  if (store.get("th-main") === undefined) {
    await store.register({
      threadId: "th-main",
      model: cursor ? "cursor-model" : MODEL,
      worktree: "/fixture/work",
    });
    if (cursor && !cursor.unbound)
      await store.bindCursor(
        "th-main",
        { ...cursor.identity, agentId: "agent" },
        new AbortController().signal,
      );
    else if (!cursor) await store.setSessionId("th-main", "session-main");
  }

  const injects: [string, object[]][] = [];
  const sent: object[] = [];
  const sessions: ClaudeSessionSettings[] = [];
  const claude = fakeClaude(SUBSCRIPTION);
  const catalog = createModelCatalog();
  const threads = connectClaudeThreads({
    store,
    sideChatStore: sideChats,
    cloudLinks: createMemoryCloudLinks(),
    request: async (method, params, options) => {
      if (method === "thread/inject_items") {
        const { threadId, items } = params as {
          threadId: string;
          items: object[];
        };
        injects.push([threadId, items]);
        return inject(method, params, options);
      }

      return Result.ok({});
    },
    startSession: async (session) => {
      sessions.push(session);
      return startClaudeSession(session, claude.runtime);
    },
    findSession: async () => Result.ok(true),
    listConversations: async () => Result.ok([]),
    lastRecordOf: async () => Result.ok(MAIN_RECORD.at(-1)?.uuid ?? null),
    readSession: async () => Result.ok([...MAIN_RECORD]),
    readSubagents: async () => Result.ok([]),
    effortRule: effortRule({}, catalog.effortsOf),
    claudeModels: catalog.models,
    codexHome: "/fixture/.codex",
    cronRecord: createMemoryCronRecord(),
    ...(cursor && {
      cursor: {
        session: cursor.session as never,
        agents: cursor.agents as never,
        models: () => [],
      },
    }),
    send: (message) => sent.push(message),
    log: () => {},
  });
  return {
    router: threads.router,
    store,
    closeAll: threads.closeAll,
    injects,
    sent,
    sessions,
    savedChoice: async () =>
      (await openSideChatStore(sideChatsPath(dir))).unwrap().all()[0]?.choice,
    saved: async () =>
      (await openSideChatStore(sideChatsPath(dir))).unwrap().all().length,
  };
};

const run = (runId: string, turnNumber: number, result: string) => ({
  run: { runId, turnNumber, status: "finished", result },
  events: [],
});
const cursorFixture = () => {
  const identity = { loginId: "login", userId: 1, teamId: 2 };
  const runs = [run("a", 1, "answer A")];
  return {
    identity,
    unbound: false,
    runs,
    session: {
      withSession: async (fn: (arg: unknown) => unknown) =>
        fn({ identity: { ...identity } }),
    },
    agents: {
      history: async () => Result.ok([...runs]),
      ownsAgent: async () => Result.ok(true),
      dispose: async () => Result.ok(),
    },
  };
};

const unanswered = (): ServerRequest => async (method) =>
  Result.err({
    _tag: "ServerRequestUnanswered",
    method,
    message: `the server did not answer ${method} within 30000ms`,
  } as never);

// The file is read back, since the store follows a change in memory before its write ends.
const until = async (done: () => Promise<boolean>) => {
  for (let tries = 0; tries < 200 && !(await done()); tries++)
    await new Promise((resolve) => setTimeout(resolve, 5));
};

const line = (message: object) => Buffer.from(`${JSON.stringify(message)}\n`);

const MODEL = "claude-sonnet-5";

const SUBSCRIPTION: AccountInfo = {
  subscriptionType: "Claude Max",
  apiProvider: "firstParty",
};

const SIDE_CHAT_INSTRUCTIONS =
  "You are in a side conversation, not the main thread.";

const MAIN_RECORD = [
  prompt("u1", "first question"),
  reply("a1", "m1", text("first answer"), "end_turn"),
];

const SAVED_FORK = line({
  id: 9,
  method: "thread/fork",
  params: {
    threadId: "th-main",
    attachToSource: true,
    developerInstructions: SIDE_CHAT_INSTRUCTIONS,
  },
});

const SIDE_CHAT_OPENED = line({
  id: 9,
  result: {
    thread: { id: "th-side", model: "gpt-fixture", cwd: "/fixture/work" },
    model: "gpt-fixture",
    cwd: "/fixture/work",
  },
});

const PICK_CODEX = line({
  id: 12,
  method: "thread/settings/update",
  params: { threadId: "th-side", model: "gpt-fixture" },
});

const PICK_CLAUDE = line({
  id: 14,
  method: "thread/settings/update",
  params: { threadId: "th-side", model: MODEL, cwd: "/fixture/work" },
});

const TURN_ON_CODEX = line({
  id: 10,
  method: "turn/start",
  params: {
    threadId: "th-side",
    input: [{ type: "text", text: "what did I ask first?" }],
    model: "gpt-fixture",
  },
});

const TURN_ON_CLAUDE = line({
  id: 11,
  method: "turn/start",
  params: {
    threadId: "th-side",
    cwd: "/fixture/work",
    input: [{ type: "text", text: "what did I ask first?" }],
    model: MODEL,
  },
});
