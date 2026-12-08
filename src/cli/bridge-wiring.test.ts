import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AccountInfo,
  createSdkMcpServer,
} from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Result } from "better-result";

import {
  answer,
  sdk,
  success,
} from "../features/conversation/testing/harness.ts";
import { createCodexLink } from "../features/link/codex-link.ts";
import { createDelegationWatch } from "../features/link/delegations.ts";
import { lifecycle } from "../infra/autonomy.boundary.ts";
import { createModelCatalog, effortRule } from "../infra/claude/models.ts";
import {
  type ClaudeSessionSettings,
  startClaudeSession,
} from "../infra/claude/session.ts";
import { fakeClaude } from "../infra/claude/testing/fake-claude.ts";
import type { ServerRequest } from "../infra/codex/server-requests.ts";
import { createMemoryCronRecord } from "../infra/codex/testing/cron-record.ts";
import { createMemoryCloudLinks } from "../infra/testing/cloud-links.ts";
import { openThreadStore } from "../infra/thread-store.ts";
import { connectClaudeThreads } from "./bridge-wiring.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "harnexus-threads-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("connectClaudeThreads", () => {
  test("runs a reviewer's message to another Claude worker that arrives before create_thread answers", async () => {
    const { store, sent, sessions, createThreadAfter } = await workerA();
    const registered = await store.register({
      threadId: WORKER_B,
      model: MODEL,
      worktree: join(dir, "b"),
    });
    expect(registered.isOk() && registered.value.threadId).toBe(WORKER_B);

    const created = await createThreadAfter(
      [reviewerFirstTurn(), replyToWorkerB()],
      () => until(() => sessions() === 2),
    );

    expect(created.structuredContent).toEqual({ threadId: REVIEWER });
    expect(sessions()).toBe(2);
    expect(sent).not.toContainEqual(
      expect.objectContaining({ id: REPLY_ID, error: expect.anything() }),
    );
  });

  test("refuses the first turn of a thread a Codex thread created through the socket on another model", async () => {
    const { sent, callAfter } = await workerA();

    const { answer, routed } = await callAfter([codexWorkerFirstTurn()], {
      threadId: CODEX_CALLER,
      tool: "create_thread",
      arguments: {
        prompt: "work",
        target: TARGET,
        model: "gpt-worker",
        thinking: "low",
      },
    });

    expect(answer).toEqual({
      outcome: "model_mismatch",
      threadId: CODEX_WORKER,
      expected: { model: "gpt-worker", effort: "low" },
      actual: { model: "gpt-other", effort: "low" },
    });
    expect(routed).toEqual([null]);
    expect(sent).toContainEqual({
      id: 4,
      error: { code: -32600, message: expect.stringContaining("not run") },
    });
  });

  test("answers a Claude first turn the bridge refused with its reason instead of done", async () => {
    const { sent, callAfter } = await workerA();

    const { answer, routed } = await callAfter([claudeWorkerFirstTurn()], {
      threadId: CODEX_CALLER,
      tool: "create_thread",
      arguments: { prompt: "work", target: TARGET, model: MODEL },
    });

    expect(answer).toEqual({
      outcome: "first_turn_refused",
      threadId: CLAUDE_WORKER,
      reason: "directory_unknown",
    });
    expect(routed).toEqual([null]);
    expect(sent).toContainEqual({ id: 5, error: expect.anything() });
  });

  test("lets Claude threads coordinate their own and each other's workers and reviews after reopening the store", async () => {
    const { threads, sessions, calls, start, call } = await orchestration();
    try {
      await start();
      await until(() => sessions.has(WORKER_A));
      const first = await call(WORKER_A, "create_thread", {
        prompt: "work",
        target: TARGET,
        model: MODEL,
      });
      const second = await call(WORKER_A, "create_thread", {
        prompt: "work",
        target: TARGET,
        model: MODEL,
      });
      expect(first).toMatchObject({
        outcome: "done",
        threadId: "child-1",
        model: MODEL,
      });
      expect(second).toMatchObject({
        outcome: "done",
        threadId: "child-2",
        model: MODEL,
      });
      await until(() => sessions.has("child-1") && sessions.has("child-2"));
      const review = await call("child-1", "create_thread", {
        prompt: "review",
        target: TARGET,
      });
      expect(review).toMatchObject({
        outcome: "done",
        threadId: "child-3",
        model: "gpt-fixture",
      });

      const sent = await call(WORKER_A, "send_message_to_thread", {
        threadId: "child-1",
        prompt: "continue",
      });
      expect(sent.outcome).toBe("done");

      const reopened = await openThreadStore(join(dir, "orchestration.json"));
      if (reopened.isErr()) return expect.unreachable(reopened.error.message);
      const requests: string[] = [];
      const restored = (threadId: string) =>
        createCodexLink({
          callerThreadId: threadId,
          codexHome: "/fixture/.codex",
          cronRecord: createMemoryCronRecord(),
          store: reopened.value,
          delegations: createDelegationWatch(),
          request: async (_method, params) => {
            requests.push((params as { tool: string }).tool);
            return Result.ok({ content: [] });
          },
        });
      const parent = restored(WORKER_A);
      const worker = restored("child-1");
      expect(
        (
          await parent.call("wait_threads", {
            targets: [{ threadId: "child-1" }, { threadId: "child-2" }],
            timeoutMs: 0,
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (await worker.call("read_thread", { threadId: "child-3" })).isError,
      ).toBeFalsy();
      expect(
        (
          await worker.call("send_message_to_thread", {
            threadId: WORKER_A,
            prompt: "done",
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await worker.call("send_message_to_thread", {
            threadId: "child-2",
            prompt: "a change that affects you too",
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (await restored("child-2").call("read_thread", { threadId: "child-3" }))
          .isError,
      ).toBeFalsy();
      expect(requests).toEqual([
        "wait_threads",
        "read_thread",
        "send_message_to_thread",
        "send_message_to_thread",
        "read_thread",
      ]);
      expect(
        calls.filter((entry) => entry.tool === "send_message_to_thread"),
      ).toHaveLength(1);
    } finally {
      threads.closeAll();
    }
  });

  test("holds a Claude thread's socket writes once the app stops its turn", async () => {
    const { threads, sessions, calls, sent, start } = await orchestration();
    try {
      await start();
      await until(() => sessions.has(WORKER_A));
      const started = sent.find((message) => message.method === "turn/started");
      if (started === undefined) return expect.unreachable("no turn started");
      const turnId = (started.params as { turn: { id: string } }).turn.id;
      await threads.router.fromApp(
        Buffer.from(
          `${JSON.stringify({ id: 99, method: "turn/interrupt", params: { threadId: WORKER_A, turnId } })}\n`,
        ),
      );

      const answer = JSON.parse(
        await threads.callGateway.handle(
          JSON.stringify({
            version: 1,
            threadId: WORKER_A,
            tool: "send_message_to_thread",
            arguments: { threadId: "child-1", prompt: "continue" },
          }),
        ),
      );

      expect(answer).toMatchObject({ version: 1, outcome: "not_sent" });
      expect(calls).toEqual([]);
    } finally {
      threads.closeAll();
    }
  });

  test("starts a Claude thread's session with the thread it runs", async () => {
    const { started, settingsOf } = await workerA();

    await started();

    expect(settingsOf()?.threadId).toBe(WORKER_A);
  });

  test("asks the server to keep a Claude thread on disk when its first turn runs", async () => {
    const { requests, started } = await workerA();

    await started();

    expect(requests).toContainEqual({
      method: "thread/inject_items",
      params: {
        threadId: WORKER_A,
        items: [
          expect.objectContaining({ type: "message", role: "developer" }),
        ],
      },
    });
  });

  test.each([
    {
      name: "clears an accepted projected result",
      experimental: true,
      supported: true,
      manual: false,
      cleared: true,
    },
    {
      name: "keeps an explicit manual unread",
      experimental: true,
      supported: true,
      manual: true,
      cleared: false,
    },
    {
      name: "keeps the old-client route untouched",
      experimental: false,
      supported: true,
      manual: false,
      cleared: false,
    },
    {
      name: "keeps an older backend untouched despite experimentalApi",
      experimental: true,
      supported: false,
      manual: false,
      cleared: false,
    },
    {
      name: "keeps native manual unread on a read after reopening",
      experimental: true,
      supported: true,
      manual: false,
      cleared: false,
      backing: "read",
    },
    {
      name: "keeps native manual read on a list after reopening",
      experimental: true,
      supported: true,
      manual: false,
      cleared: false,
      backing: "list",
    },
    {
      name: "checks native authority again before automatic read",
      experimental: true,
      supported: true,
      manual: false,
      cleared: false,
      backing: "ack",
    },
  ])(
    "$name through the same sidebar protocol",
    async ({ experimental, supported, manual, cleared, backing }) => {
      const projects = experimental && supported;
      const path = join(dir, "isolated.json");
      const begun = lifecycle(path, "start", WORKER_A, {
        purpose: "Fixture",
        scope: "Read only",
        repositories: [],
      });
      if (!("value" in begun)) return expect.unreachable("no grant");
      const { generation } = begun.value as { generation: string };
      const {
        threads,
        sent,
        sessions,
        call,
        calls,
        setBackingState,
        holdHistory,
      } = await orchestration(path);
      const fromApp = (frame: object) =>
        threads.router.fromApp(Buffer.from(JSON.stringify(frame) + "\n"));
      const fromServer = async (frame: object) =>
        JSON.parse(
          String(
            await threads.router.fromServer(
              Buffer.from(JSON.stringify(frame) + "\n"),
            ),
          ),
        );

      try {
        await fromApp({
          id: -1,
          method: "initialize",
          params: { capabilities: { experimentalApi: experimental } },
        });
        await fromServer({
          id: -1,
          result: {
            userAgent: supported
              ? "Codex Desktop/0.174.0-alpha.17"
              : "Codex Desktop/0.162.0-alpha.17.2",
          },
        });
        expect(
          await call(WORKER_A, "autonomy_delegate", {
            generation,
            eventId: "launch",
            arguments: { prompt: "work", target: TARGET, model: MODEL },
          }),
        ).toMatchObject({ outcome: "done", threadId: "child-1", bound: true });

        await until(() => sessions.has("child-1"));
        const child = sessions.get("child-1");
        if (!child) return expect.unreachable("child has no Claude session");
        await until(child.prompted);

        const acknowledged = {
          threadId: WORKER_A,
          eventId: "final",
          generation,
          sourceThreadId: "child-1",
        };
        const report = {
          threadId: WORKER_A,
          eventId: "final",
          generation,
          prompt: "Final finding",
          completedResult: true,
        };
        expect(await call("child-1", "autonomy_event", report)).toMatchObject({
          outcome: "done",
          acknowledgement: "tool_only",
        });
        expect(
          String(calls.at(-1)?.arguments.prompt).includes(
            '"completedResult":true',
          ),
        ).toBe(projects);

        child.emit(sdk(answer("answer-1", "Finished")));
        child.emit(sdk(success()));
        await until(() =>
          sent.some(
            (m) =>
              m.method === "turn/completed" && m.params.threadId === "child-1",
          ),
        );
        const snapshots = () =>
          sent.filter(
            (m) =>
              m.method === "thread/readState/changed" &&
              m.params.threadId === "child-1",
          );
        const nativeUnread = {
          revision: "native-manual",
          firstUnread: { type: "threadStart" },
        };
        const nativeRead = {
          revision: "native-marked-read",
          firstUnread: null,
        };
        if (projects) {
          const completion = snapshots().at(-1);
          expect(completion.params.readState.firstUnread).toMatchObject({
            type: "turn",
          });
          await fromApp({
            id: -2,
            method: "thread/read",
            params: { threadId: "child-1" },
          });
          const read = await fromServer({
            id: -2,
            result: {
              thread: { id: "child-1" },
              readState: backing === "read" ? nativeUnread : null,
            },
          });
          expect(read.result.readState).toEqual(
            backing === "read" ? nativeUnread : completion.params.readState,
          );
          if (manual) {
            const loading = holdHistory();
            await fromApp({
              id: -6,
              method: "thread/read",
              params: { threadId: "child-1", includeTurns: true },
            });
            const olderRead = fromServer({
              id: -6,
              result: { thread: { id: "child-1" }, readState: null },
            });
            await until(loading.waiting);
            expect(
              await fromApp({
                id: -3,
                method: "thread/readState/update",
                params: {
                  threadId: "child-1",
                  operation: { type: "unread" },
                  expectedRevision: read.result.readState.revision,
                },
              }),
            ).toBeNull();
            expect(snapshots().at(-1).params.readState.firstUnread).toEqual({
              type: "threadStart",
            });
            loading.release();
            expect((await olderRead).result.readState).toEqual(
              snapshots().at(-1).params.readState,
            );
            await fromApp({
              id: -5,
              method: "thread/readState/update",
              params: {
                threadId: "child-1",
                operation: { type: "read" },
                expectedRevision: read.result.readState.revision,
              },
            });
            expect(sent.at(-1)).toMatchObject({
              id: -5,
              error: {
                code: -32600,
                data: {
                  reason: "readStateConflict",
                  readState: { firstUnread: { type: "threadStart" } },
                },
              },
            });
          }

          await fromApp({ id: -4, method: "thread/list", params: {} });
          const other = {
            revision: "native-version",
            firstUnread: { type: "turn", turnId: "native-turn" },
          };
          const listed = await fromServer({
            id: -4,
            result: {
              data: [{ id: "child-1" }, { id: "other" }],
              readStates: {
                other,
                ...(backing === "list" && { "child-1": nativeRead }),
                ...(backing === "read" && { "child-1": nativeUnread }),
              },
            },
          });
          expect(listed.result.readStates).toEqual({
            other,
            "child-1":
              backing === "list"
                ? nativeRead
                : backing === "read"
                  ? nativeUnread
                  : snapshots().at(-1).params.readState,
          });
        }

        if (backing === "ack") setBackingState(nativeUnread);
        const mark = await call(WORKER_A, "autonomy_acknowledge", acknowledged);
        if (projects) {
          expect(mark).toMatchObject({ markedRead: cleared });
          if (backing !== undefined)
            expect(
              snapshots().at(-1).params.readState.firstUnread,
            ).toMatchObject({ type: "turn" });
          else if (cleared)
            expect(snapshots().at(-1).params.readState.firstUnread).toBeNull();
          else
            expect(snapshots().at(-1).params.readState.firstUnread).toEqual({
              type: "threadStart",
            });
        } else {
          expect(mark).toMatchObject({ outcome: "rejected" });
          expect(snapshots()).toHaveLength(0);
        }

        if (manual) {
          lifecycle(path, "stop", WORKER_A, { generation });
          threads.closeAll();
          const restored = await orchestration(path);
          try {
            const frame = (message: object) =>
              Buffer.from(JSON.stringify(message) + "\n");
            await restored.threads.router.fromApp(
              frame({
                id: -1,
                method: "initialize",
                params: { capabilities: { experimentalApi: true } },
              }),
            );
            await restored.threads.router.fromServer(
              frame({
                id: -1,
                result: { userAgent: "Codex Desktop/0.174.0-alpha.17" },
              }),
            );
            await restored.threads.router.fromApp(
              frame({
                id: -2,
                method: "thread/read",
                params: { threadId: "child-1" },
              }),
            );
            const read = await restored.threads.router.fromServer(
              frame({
                id: -2,
                result: { thread: { id: "child-1" }, readState: null },
              }),
            );
            expect(JSON.parse(String(read))).toMatchObject({
              result: { readState: { firstUnread: { type: "threadStart" } } },
            });
            expect(
              await restored.call(
                WORKER_A,
                "autonomy_acknowledge",
                acknowledged,
              ),
            ).toMatchObject({
              outcome: "rejected",
            });
          } finally {
            restored.threads.closeAll();
          }
        }
      } finally {
        threads.closeAll();
      }
    },
  );

  test("asks the server to rename a thread after the conversation picked with /resume", async () => {
    const requests: { method: string; params: unknown }[] = [];
    const sent: Sent[] = [];
    const threads = await connectWith(requests, sent, {
      listConversations: async () => Result.ok([PICKABLE]),
    });
    const fromApp = (message: object) =>
      threads.router.fromApp(Buffer.from(`${JSON.stringify(message)}\n`));

    await fromApp(turnOf(1, "/resume"));
    await until(() => question(sent) !== undefined);
    await fromApp({
      id: question(sent).id,
      result: { answers: { conversation: { answers: ["Fixture title"] } } },
    });
    await until(() => requests.some((r) => r.method === "thread/name/set"));
    threads.closeAll();

    expect(requests).toContainEqual({
      method: "thread/name/set",
      params: { threadId: WORKER_A, name: "Fixture title" },
    });
  });
});

const orchestration = async (autonomyStatePath?: string) => {
  const opened = await openThreadStore(join(dir, "orchestration.json"));
  if (opened.isErr()) return expect.unreachable(opened.error.message);
  const store = opened.value;
  const sessions = new Map<string, ReturnType<typeof fakeClaude>>();
  const calls: { tool: string; arguments: Record<string, unknown> }[] = [];
  let sequence = 0;
  let child = 0;
  let backingState: object | undefined;
  let historyGate:
    | { promise: Promise<void>; release: () => void; awaited: boolean }
    | undefined;
  const sent: Sent[] = [];
  const threads = connect(store, sent, {
    ...(autonomyStatePath !== undefined && { autonomyStatePath }),
    readSession: async () => {
      if (historyGate) {
        historyGate.awaited = true;
        await historyGate.promise;
      }

      return Result.ok([]);
    },
    listConversations: async () => Result.ok([]),
    startSession: async (settings) => {
      const claude = fakeClaude(SUBSCRIPTION);
      sessions.set(settings.threadId, claude);
      return startClaudeSession(settings, claude.runtime);
    },
    request: async (method, params, options) => {
      if (method === "model/list") return Result.ok(MODELS);
      if (method === "thread/read")
        return Result.ok({
          readState: backingState ?? {
            revision: `initial:${(params as { threadId: string }).threadId}`,
            firstUnread: null,
          },
        });
      if (method !== "mcpServer/tool/call") return Result.ok({});
      options.guardWrite?.(() => {});
      const entry = params as {
        threadId: string;
        tool: string;
        arguments: Record<string, unknown>;
      };
      calls.push(entry);
      const args = entry.arguments;
      const id =
        entry.tool === "create_thread"
          ? `child-${++child}`
          : String(args.threadId);
      await threads.router.fromApp(
        Buffer.from(
          `${JSON.stringify({
            id: ++sequence,
            method: "turn/start",
            params: {
              threadId: id,
              model: args.model ?? store.get(id)?.model,
              effort: args.thinking,
              cwd: dir,
              input: [],
              toolOutput: {
                name: entry.tool,
                namespace: "codex_app",
                output: `<codex_delegation><source_thread_id>${entry.threadId}</source_thread_id><prompt>${args.prompt}</prompt></codex_delegation>`,
              },
            },
          })}\n`,
        ),
      );
      return Result.ok({
        content: [{ type: "text", text: JSON.stringify(PROVISIONAL) }],
      });
    },
  });
  return {
    threads,
    store,
    sessions,
    calls,
    sent,
    setBackingState: (state: object) => {
      backingState = state;
    },
    holdHistory: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      const gate = { promise, release: resolve, awaited: false };
      historyGate = gate;
      return { waiting: () => gate.awaited, release: gate.release };
    },
    start: () =>
      threads.router.fromApp(
        Buffer.from(`${JSON.stringify(turnOf(++sequence, "coordinate"))}\n`),
      ),
    call: async (
      threadId: string,
      tool: string,
      args: Record<string, unknown>,
    ) =>
      JSON.parse(
        await threads.callGateway.handle(
          JSON.stringify({
            ...(autonomyStatePath !== undefined && { version: 1 }),
            threadId,
            tool,
            arguments: args,
          }),
        ),
      ),
  };
};

const connectWith = async (
  requests: { method: string; params: unknown }[],
  sent: Sent[],
  { listConversations }: Pick<ThreadsDeps, "listConversations">,
) => {
  const opened = await openThreadStore(join(dir, "threads.json"));
  if (opened.isErr()) return expect.unreachable(opened.error.message);
  return connect(opened.value, sent, {
    request: async (method, params) => {
      requests.push({ method, params });
      return Result.ok({});
    },
    startSession: async () => expect.unreachable("Claude never starts"),
    listConversations,
  });
};

const question = (sent: Sent[]) =>
  sent.find((message) => message.method === "item/tool/requestUserInput");

const turnOf = (id: number, text: string) => ({
  id,
  method: "turn/start",
  params: {
    threadId: WORKER_A,
    model: MODEL,
    cwd: dir,
    input: [{ type: "text", text, text_elements: [] }],
  },
});

const workerA = async () => {
  const opened = await openThreadStore(join(dir, "threads.json"));
  if (opened.isErr()) return expect.unreachable(opened.error.message);
  const store = opened.value;
  const claude = fakeClaude(SUBSCRIPTION);
  const settings: ClaudeSessionSettings[] = [];
  const sent: Sent[] = [];
  let linesBeforeAnswer: object[] = [];
  const routed: (Buffer | Promise<Buffer | null> | null)[] = [];
  const requests: { method: string; params: unknown }[] = [];
  const request: ServerRequest = async (method, params) => {
    requests.push({ method, params });
    if (method === "model/list") return Result.ok(MODELS);
    if (method === "thread/inject_items") return Result.ok({});
    for (const line of linesBeforeAnswer) routed.push(fromApp(line));
    return Result.ok({
      content: [{ type: "text", text: JSON.stringify(PROVISIONAL) }],
    });
  };

  const threads = connect(store, sent, {
    request,
    startSession: async (session) => {
      settings.push(session);
      return startClaudeSession(session, claude.runtime);
    },
    listConversations: async () => Result.ok([]),
  });
  const fromApp = (message: object) =>
    threads.router.fromApp(Buffer.from(`${JSON.stringify(message)}\n`));
  await fromApp(turnOf(1, "work"));
  const createThreadAfter = async (
    lines: object[],
    beforeClose: () => Promise<void> = async () => {},
  ) => {
    await until(() => claude.started());
    linesBeforeAnswer = lines;
    const client = await linkClient(settings[0]);
    const created = await client.callTool({
      name: "create_thread",
      arguments: { prompt: "review", target: TARGET },
    });
    await beforeClose();
    threads.closeAll();
    return created;
  };

  return {
    store,
    sent,
    requests,
    started: async () => {
      await until(() => claude.started());
      threads.closeAll();
    },
    createThreadAfter,
    callAfter: async (lines: object[], call: object) => {
      linesBeforeAnswer = lines;
      const answer = await threads.callGateway.handle(JSON.stringify(call));
      threads.closeAll();
      return { answer: JSON.parse(answer), routed };
    },
    settingsOf: () => settings[0],
    sessions: () => settings.length,
  };
};

type ThreadsDeps = Parameters<typeof connectClaudeThreads>[0];

const connect = (
  store: ThreadsDeps["store"],
  sent: Sent[],
  deps: Pick<
    ThreadsDeps,
    "request" | "startSession" | "listConversations" | "autonomyStatePath"
  > &
    Partial<Pick<ThreadsDeps, "readSession">>,
) => {
  const catalog = createModelCatalog();
  return connectClaudeThreads({
    store,
    cloudLinks: createMemoryCloudLinks(),
    findSession: async () => Result.ok(true),
    lastRecordOf: async () => Result.ok(null),
    readSession: async () => Result.ok([]),
    readSubagents: async () => Result.ok([]),
    effortRule: effortRule({}, catalog.effortsOf),
    claudeModels: catalog.models,
    codexHome: "/fixture/.codex",
    cronRecord: createMemoryCronRecord(),
    send: (message) => sent.push(message),
    log: () => {},
    ...deps,
  });
};

const linkClient = async (session: ClaudeSessionSettings | undefined) => {
  const tools = session?.toolServers?.codex_link;
  if (tools === undefined) return expect.unreachable("no thread tools");
  const link = createSdkMcpServer({ name: "codex_link", tools });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await link.instance.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
};

const reviewerFirstTurn = () => ({
  id: 2,
  method: "turn/start",
  params: {
    threadId: REVIEWER,
    input: [],
    toolOutput: {
      name: "create_thread",
      namespace: "codex_app",
      output: `<codex_delegation>\n  <source_thread_id>${WORKER_A}</source_thread_id>\n  <prompt>review</prompt>\n</codex_delegation>`,
    },
  },
});

const codexWorkerFirstTurn = () => ({
  id: 4,
  method: "turn/start",
  params: {
    threadId: CODEX_WORKER,
    input: [],
    model: "gpt-other",
    effort: "low",
    toolOutput: {
      name: "create_thread",
      namespace: "codex_app",
      output: `<codex_delegation>\n  <source_thread_id>${CODEX_CALLER}</source_thread_id>\n  <prompt>work</prompt>\n</codex_delegation>`,
    },
  },
});

// No cwd, so the bridge cannot tell where the new Claude thread works and refuses its turn.
const claudeWorkerFirstTurn = () => ({
  id: 5,
  method: "turn/start",
  params: {
    threadId: CLAUDE_WORKER,
    input: [],
    model: MODEL,
    toolOutput: {
      name: "create_thread",
      namespace: "codex_app",
      output: `<codex_delegation>\n  <source_thread_id>${CODEX_CALLER}</source_thread_id>\n  <prompt>work</prompt>\n</codex_delegation>`,
    },
  },
});

const replyToWorkerB = () => ({
  id: REPLY_ID,
  method: "turn/start",
  params: {
    threadId: WORKER_B,
    input: [],
    toolOutput: {
      name: "send_message_to_thread",
      namespace: "codex_app",
      output: `<codex_delegation>\n  <source_thread_id>${REVIEWER}</source_thread_id>\n  <input>done</input>\n</codex_delegation>`,
    },
  },
});

const until = async (condition: () => boolean) => {
  for (let waited = 0; !condition(); waited += 2) {
    if (waited > 2000) return expect.unreachable("condition never held");
    await Bun.sleep(2);
  }
};

// oxlint-disable-next-line typescript/no-explicit-any -- messages are checked by shape in each test.
type Sent = any;

const WORKER_A = "th-fixture-worker-a";
const WORKER_B = "th-fixture-worker-b";
const REVIEWER = "th-fixture-reviewer-a";
const REPLY_ID = 3;
const CODEX_CALLER = "th-fixture-codex-caller";
const CODEX_WORKER = "th-fixture-codex-worker";
const CLAUDE_WORKER = "th-fixture-claude-worker";
const MODEL = "claude-sonnet-5";
const SUBSCRIPTION: AccountInfo = {
  subscriptionType: "Claude Max",
  apiProvider: "firstParty",
};
const MODELS = {
  data: [{ id: "gpt-fixture", model: "gpt-fixture", isDefault: true }],
  nextCursor: null,
};
const PICKABLE = {
  sessionId: "se-fixture",
  worktree: null,
  name: "Fixture title",
  title: "Fixture title",
  updatedAtMs: 1_700_000_000_000,
  entrypoint: "cli",
};
const PROVISIONAL = {
  clientThreadId: "client-new-thread:019a0000-0000-7000-8000-0000000000cc",
  hostId: "local",
};
const TARGET = {
  type: "project",
  projectId: "project-1",
  environment: { type: "local" },
};
