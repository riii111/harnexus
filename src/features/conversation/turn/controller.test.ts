import { describe, expect, test } from "bun:test";

import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type InferErr, Result } from "better-result";

import type { ClaudeSessionSettings } from "../../../infra/claude/session.ts";
import { fakeClaude } from "../../../infra/claude/testing/fake-claude.ts";
import type { ServerRequest } from "../../../infra/codex/server-requests.ts";
import {
  createEmptyFile,
  FileRemoveFailed,
  removeFile,
  writeFileAtomic,
} from "../../../lib/fs.boundary.ts";
import {
  answer,
  appRequest,
  askTool,
  completedItems,
  completedTurnStatuses,
  completedTurns,
  completeTurn,
  createGate,
  delegation,
  dir,
  diskFull,
  firstPrompt,
  harness,
  interrupt,
  MODEL,
  OTHER_DIR,
  OTHER_MODEL,
  OTHER_THREAD,
  OUTCOME_UNKNOWN,
  promptsUntil,
  REFUSED,
  readPrompts,
  reply,
  resolvedRequests,
  responseTo,
  restartedWithUnknownOutcome,
  result,
  type Sent,
  SUBSCRIPTION,
  sdk,
  settle,
  startedTurns,
  success,
  THREAD,
  turnCompleted,
  turnStart,
  twoWorkers,
  until,
  useTempDir,
  withEffort,
  withMessageId,
} from "../testing/harness.ts";
import type { createTurnController } from "./controller.ts";

useTempDir();

describe("turn/start on a Claude thread", () => {
  test("answers with the turn, sends the prompt, completes from Claude's result and logs it as finished", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, store, settings, events } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => responseTo(sent, 10) !== undefined);
    expect(await firstPrompt(claude.prompt())).toBe("hello");
    claude.emit(sdk(answer("msg-1", "hi")));
    claude.emit(sdk(success()));
    await until(() => turnCompleted(sent) !== undefined);

    expect(sent.slice(0, 3).map((m) => m.method ?? "response")).toEqual([
      "thread/status/changed",
      "turn/started",
      "response",
    ]);
    expect(responseTo(sent, 10)?.result.turn).toMatchObject({
      id: "turn-1",
      status: "inProgress",
    });
    expect(settings[0]).toMatchObject({ cwd: dir, model: MODEL });
    expect(turnCompleted(sent)).toMatchObject({ status: "completed" });
    await until(() => store.get(THREAD)?.runState === "idle");
    expect(store.get(THREAD)).toMatchObject({
      sessionId: "se-1",
      worktree: dir,
      model: MODEL,
    });
    expect(
      events.filter(
        (event) => event.event === "claude_turn" && event.step === "finished",
      ),
    ).toEqual([
      {
        event: "claude_turn",
        step: "finished",
        status: "completed",
        error: null,
      },
    ]);
  });

  test("names the running turn and its prompt's record until the turn ends", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => responseTo(sent, 10) !== undefined);
    await firstPrompt(claude.prompt());
    const running = turns.liveTurnOf(THREAD);
    claude.emit(sdk(answer("msg-1", "hi")));
    claude.emit(sdk(success()));
    await until(() => turnCompleted(sent) !== undefined);

    expect(running).toMatchObject({ turnId: "turn-1" });
    expect(typeof running?.record).toBe("string");
    expect(turns.liveTurnOf(THREAD)).toBeNull();
  });

  test("names a turn queued behind one that ended as running until it starts", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const gap: unknown[] = [];
    let readGap = () => {};
    const { turns, sent } = await harness([claude], {
      onSend: (message) => {
        if (message.method === "turn/completed") readGap();
      },
    });
    readGap = () => gap.push(turns.liveTurnOf(THREAD));

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => responseTo(sent, 10) !== undefined);
    turns.startTurn(turnStart(11, "again"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    claude.emit(sdk(answer("msg-1", "hi")));
    claude.emit(sdk(success()));
    await until(() => gap.length > 0);

    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });
    expect(gap).toEqual([
      { turnId: "turn-2", record: null, startedAtMs: expect.any(Number) },
    ]);
  });

  test("fails the turn without sending the prompt when Claude refuses the effort", async () => {
    const claude = fakeClaude(SUBSCRIPTION, {
      effortError: new Error("no control channel"),
    });
    const { turns, sent, events } = await harness([claude]);

    turns.startTurn(withEffort(turnStart(10, "hello"), "high"), undefined);
    await until(() => turnCompleted(sent) !== undefined);

    expect(turnCompleted(sent)).toMatchObject({ status: "failed" });
    expect(events).toContainEqual(
      expect.objectContaining({
        step: "finished",
        error: "ClaudeEffortFailed",
      }),
    );
    expect(claude.closes()).toBe(1);
    expect(await claude.prompts()).toEqual([]);
  });
});

describe("continuing a rewound conversation", () => {
  test.each([
    {
      name: "a retained reply",
      at: "kept-reply",
      expected: { resume: "se-1", forkSession: true, resumeAt: "kept-reply" },
    },
    {
      name: "an empty history",
      at: null,
      expected: {
        resume: undefined,
        forkSession: undefined,
        resumeAt: undefined,
      },
    },
  ])(
    "starts a separate session after rewinding to $name",
    async ({ at, expected }) => {
      const first = fakeClaude(SUBSCRIPTION);
      const second = fakeClaude(SUBSCRIPTION);
      const { turns, sent, store, settings, runtime } = await harness([
        first,
        second,
      ]);
      await completeTurn(turns, sent, first, 10);
      const saved = await store.setRewind(THREAD, { sessionId: "se-1", at });
      expect(saved.isOk()).toBe(true);
      runtime.closeSession(THREAD);
      turns.startTurn(
        withMessageId(turnStart(11, "edited prompt"), "edited-message"),
        undefined,
      );
      await until(() => second.started());
      expect(await firstPrompt(second.prompt())).toBe("edited prompt");
      second.emit(sdk({ ...success(), session_id: "se-2" }));
      await until(() => store.get(THREAD)?.runState === "idle");
      expect({
        resume: settings[1]?.resume,
        forkSession: settings[1]?.forkSession,
        resumeAt: settings[1]?.resumeAt,
      }).toEqual(expected);
      expect(store.get(THREAD)?.sessionId).toBe("se-2");
      expect(store.get(THREAD)?.rewind).toBeUndefined();
      expect(first.closes()).toBe(1);
    },
  );

  test("blocks new turns while a conversation change is being saved", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await harness([first]);
    const gate = createGate();
    const changing = turns.changeConversation(THREAD, async () => {
      await gate.promise;
      return true;
    });
    turns.startTurn(turnStart(10, "race"), undefined);
    expect(responseTo(sent, 10)?.error.message).toBe(
      "the Claude thread cannot start a turn",
    );
    expect(first.started()).toBe(false);
    gate.open();
    expect(await changing).toBe(true);
    await completeTurn(turns, sent, first, 11);
    expect(completedTurnStatuses(sent)).toEqual(["completed"]);
  });
});

describe("a thread whose last turn has an unknown outcome", () => {
  test("shows the unknown outcome and runs the first new user message while checking the current state", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    let undecided = true;
    const { turns, sent, store, events } = await harness([first, second], {
      unsettledWrite: () => undecided,
    });
    await completeTurn(turns, sent, first, 10);
    await until(() => store.get(THREAD)?.runState === "outcomeUnknown");
    undecided = false;

    turns.startTurn(withMessageId(turnStart(11, "go on"), "m-1"), undefined);
    await until(() => second.prompted());
    const prompt = await firstPrompt(second.prompt());
    expect(prompt).toEqual([
      { type: "text", text: "go on" },
      { type: "text", text: expect.stringContaining("<harnexus_recovery>") },
    ]);
    expect(completedItems(sent).at(-1)).toMatchObject({
      type: "agentMessage",
      phase: "commentary",
      text: expect.stringContaining(
        "Changes or messages may already have been applied",
      ),
    });
    expect(
      completedItems(sent)
        .filter((item) => item.type === "userMessage")
        .at(-1),
    ).toMatchObject({
      content: [{ type: "text", text: "go on", text_elements: [] }],
    });
    second.emit(sdk(success()));
    await until(() => store.get(THREAD)?.runState === "idle");

    expect(responseTo(sent, 11)?.error).toBeUndefined();
    expect(completedTurnStatuses(sent)).toEqual(["completed", "completed"]);
    expect(events).toContainEqual({
      event: "claude_turn",
      step: "outcome_unknown",
    });
    expect(events).toContainEqual({
      event: "claude_turn",
      step: "outcome_cleared",
    });
  });

  test.each([
    { name: "Composer submission", trigger: "composer" },
    { name: "queued user message", trigger: "composer_queue" },
    {
      name: "manually started queued message",
      trigger: "composer_queue_run_now",
    },
  ])(
    "resumes the saved Claude conversation on the first $name after a restart",
    async ({ trigger }) => {
      const second = fakeClaude(SUBSCRIPTION);
      const after = await restartedWithUnknownOutcome([second]);

      const request = withMessageId(turnStart(11, "continue"), "m-1");
      after.turns.startTurn(
        { ...request, params: { ...request.params, turnTrigger: trigger } },
        undefined,
      );
      await until(() => second.prompted());
      second.emit(sdk(success()));
      await until(() => after.store.get(THREAD)?.runState === "idle");

      expect(responseTo(after.sent, 11)?.error).toBeUndefined();
      expect(responseTo(after.sent, 11)?.result.turn.id).toBeDefined();
      expect(completedTurnStatuses(after.sent)).toEqual(["completed"]);
      expect(after.settings[0]).toMatchObject({ resume: "se-1" });
    },
  );

  test.each([
    {
      name: "another thread's message",
      request: () => withMessageId(reply(12, THREAD, NEW_REVIEWER), "m-2"),
    },
    {
      name: "an automatic safety-buffer retry with a fresh client id",
      request: () => {
        const retry = withMessageId(turnStart(12, "again"), "m-2");
        return {
          ...retry,
          params: { ...retry.params, turnTrigger: "safety_buffer_retry" },
        };
      },
    },
    {
      name: "a message without a client message id",
      request: () => turnStart(12, "again"),
    },
    {
      name: "a submission with missing origin metadata",
      request: () => {
        const request = withMessageId(turnStart(12, "again"), "m-2");
        return {
          ...request,
          params: { ...request.params, turnTrigger: undefined },
        };
      },
    },
  ])(
    "does not take $name as the user's decision to continue",
    async ({ request }) => {
      const second = fakeClaude(SUBSCRIPTION);
      const after = await restartedWithUnknownOutcome([second]);
      after.turns.startTurn(request(), undefined);
      await until(() => responseTo(after.sent, 12) !== undefined);
      expect(after.store.get(THREAD)?.runState).toBe("outcomeUnknown");
      expect(second.started()).toBe(false);
      await completeTurn(after.turns, after.sent, second, 13, "m-3");

      expect(responseTo(after.sent, 12)?.error.message).toBe(OUTCOME_UNKNOWN);
      expect(after.settings).toHaveLength(1);
      expect(completedTurnStatuses(after.sent)).toEqual(["completed"]);
    },
  );

  test("blocks a retry of the original interrupted message and accepts a new instruction", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const before = await harness([first], { unsettledWrite: () => true });
    await completeTurn(before.turns, before.sent, first, 10, "original-id");
    await until(() => before.store.get(THREAD)?.runState === "outcomeUnknown");
    const second = fakeClaude(SUBSCRIPTION);
    const after = await harness([second]);
    after.turns.startTurn(
      withMessageId(turnStart(11, "again"), "original-id"),
      undefined,
    );
    await until(() => responseTo(after.sent, 11) !== undefined);
    expect(responseTo(after.sent, 11)).toEqual(DUPLICATE(11));
    expect(second.started()).toBe(false);
    expect(after.store.get(THREAD)?.runState).toBe("outcomeUnknown");
    await completeTurn(after.turns, after.sent, second, 12, "new-id");
    expect(completedTurnStatuses(after.sent)).toEqual(["completed"]);
  });

  test("continues on a new Claude session whose thread tools write again after a write whose answer was lost", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    let lost = true;
    const { turns, sent, store, settings, toolCalls } = await harness(
      [first, second],
      {
        linkRequest: async () =>
          lost ? Result.err(UNANSWERED) : Result.ok(TOOL_ANSWER),
      },
    );
    turns.startTurn(turnStart(10, "ask the reviewer"), undefined);
    await until(() => first.prompted());
    const lostSend = await messageReviewer(settings[0]);
    first.emit(sdk(success()));
    await until(() => store.get(THREAD)?.runState === "outcomeUnknown");
    lost = false;

    turns.startTurn(
      withMessageId(turnStart(11, "what happened?"), "m-1"),
      undefined,
    );
    await until(() => second.started());
    const resent = await messageReviewer(settings[1]);
    second.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    await until(() => store.get(THREAD)?.runState !== "running");

    expect(lostSend.isError).toBe(true);
    expect(responseTo(sent, 11)?.error).toBeUndefined();
    expect(first.closes()).toBe(1);
    expect(settings[1]).toMatchObject({ resume: "se-1" });
    expect(resent.isError).toBeFalsy();
    expect(toolCalls).toHaveLength(2);
    expect(store.get(THREAD)?.runState).toBe("idle");
  });

  test("continues on a new Claude session after a turn stopped mid-write, which a late answer neither breaks nor sends again", async () => {
    const first = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const second = fakeClaude(SUBSCRIPTION);
    const late = createGate();
    const { turns, sent, store, settings, toolCalls } = await harness(
      [first, second],
      {
        linkRequest: async () => {
          if (toolCalls.length === 1) await late.promise;
          return Result.ok(TOOL_ANSWER);
        },
      },
    );
    turns.startTurn(turnStart(10, "ask the reviewer"), undefined);
    await until(() => first.prompted());
    const waiting = messageReviewer(settings[0]);
    await until(() => toolCalls.length === 1);
    turns.interruptTurn(interrupt(20, "turn-1"));
    await until(() => first.interrupts() === 1);
    first.emit(
      sdk(result({ subtype: "error_during_execution", is_error: true })),
    );
    await until(() => store.get(THREAD)?.runState === "outcomeUnknown");

    turns.startTurn(
      withMessageId(turnStart(11, "what happened?"), "m-1"),
      undefined,
    );
    await until(() => second.started());
    late.open();
    await waiting;
    const next = await messageReviewer(settings[1]);
    second.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    await until(() => store.get(THREAD)?.runState !== "running");

    expect(responseTo(sent, 11)?.error).toBeUndefined();
    expect(first.closes()).toBe(1);
    expect(second.closes()).toBe(0);
    expect(next.isError).toBeFalsy();
    expect(toolCalls).toHaveLength(2);
    expect(completedTurnStatuses(sent)).toEqual(["interrupted", "completed"]);
    expect(store.get(THREAD)?.runState).toBe("idle");
  });

  test("recovers a queued user instruction after the preceding turn leaves an unknown outcome", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    let undecided = true;
    const { turns, sent, store } = await harness([first, second], {
      unsettledWrite: () => undecided,
    });
    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => first.started());
    turns.startTurn(withMessageId(turnStart(11, "reply"), "m-1"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    first.emit(sdk(success()));
    await until(() => second.prompted());
    undecided = false;
    second.emit(sdk(success()));
    await until(() => store.get(THREAD)?.runState === "idle");

    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });
    expect(completedTurns(sent)[1]).toMatchObject({
      id: "turn-2",
      status: "completed",
    });
    expect(completedTurnStatuses(sent)).toEqual(["completed", "completed"]);
    expect(
      sent
        .filter((m) => m.method === "thread/status/changed")
        .map((m) => m.params.status.type),
    ).toEqual(["active", "idle", "active", "idle"]);
  });

  test("keeps the durable unknown outcome if the resumed turn completes but its marker cannot be removed", async () => {
    const second = fakeClaude(SUBSCRIPTION);
    const after = await restartedWithUnknownOutcome([second], {
      files: {
        removeMarker: async (path) =>
          Result.err(
            new FileRemoveFailed({ path, cause: null, message: "read-only" }),
          ),
      },
    });

    await completeTurn(after.turns, after.sent, second, 11, "m-1");
    await until(() => after.store.get(THREAD)?.runState === "outcomeUnknown");
    expect(completedTurnStatuses(after.sent)).toEqual(["completed"]);
    expect(after.events).toContainEqual({
      event: "claude_turn",
      step: "run_state_not_saved",
      error: "RunStateNotSaved",
    });
    expect(after.store.get(THREAD)?.runState).toBe("outcomeUnknown");
    const reloaded = await harness([]);
    expect(reloaded.store.get(THREAD)?.runState).toBe("outcomeUnknown");
  });

  test("keeps the recovery context across a message-save failure and continues when the same input can be saved", async () => {
    const second = fakeClaude(SUBSCRIPTION);
    let fail = true;
    const after = await restartedWithUnknownOutcome([second], {
      files: {
        writeState: (path, content) =>
          fail ? diskFull(path) : writeFileAtomic(path, content),
      },
    });
    after.turns.startTurn(
      withMessageId(turnStart(11, "go on"), "m-1"),
      undefined,
    );
    await until(() => responseTo(after.sent, 11) !== undefined);
    expect(responseTo(after.sent, 11)?.error.message).toBe(
      "the message id could not be saved, so the message was not run to avoid running it twice",
    );
    expect(second.started()).toBe(false);
    await until(() => after.store.get(THREAD)?.runState === "outcomeUnknown");
    expect((await harness([])).store.get(THREAD)?.runState).toBe(
      "outcomeUnknown",
    );
    fail = false;
    await completeTurn(after.turns, after.sent, second, 12, "m-1");
    await until(() => after.store.get(THREAD)?.runState === "idle");
    expect(await firstPrompt(second.prompt())).toEqual([
      { type: "text", text: "prompt 12" },
      { type: "text", text: expect.stringContaining("<harnexus_recovery>") },
    ]);
  });

  test("keeps the unknown outcome when a queued user instruction is stopped before it starts", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    const { turns, sent, store } = await harness([first, second], {
      unsettledWrite: () => true,
    });
    turns.startTurn(turnStart(10, "work"), undefined);
    await until(() => first.prompted());
    turns.startTurn(
      withMessageId(turnStart(11, "go on"), "queued-id"),
      undefined,
    );
    const turnId = responseTo(sent, 11).result.turn.id;
    turns.interruptTurn(interrupt(20, turnId));
    expect(responseTo(sent, 20)?.result).toEqual({});
    first.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    expect(store.get(THREAD)?.runState).toBe("outcomeUnknown");
    expect(second.started()).toBe(false);
    expect(completedTurns(sent)[1]).toMatchObject({
      status: "failed",
      error: { message: OUTCOME_UNKNOWN },
    });
  });
});

describe("keeping the thread on the server's disk", () => {
  test("asks the server once per thread while the bridge runs", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, materialized } = await harness([claude]);

    await completeTurn(turns, sent, claude, 10);
    await completeTurn(turns, sent, claude, 11);

    expect(materialized).toEqual([THREAD]);
  });

  test("asks again at the next turn after a failure and logs it", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, materialized, events, store } = await harness(
      [claude],
      { materializeFailures: 1 },
    );

    await completeTurn(turns, sent, claude, 10);
    await until(() => store.get(THREAD)?.runState === "idle");
    await completeTurn(turns, sent, claude, 11);

    expect(materialized).toEqual([THREAD, THREAD]);
    expect(events).toContainEqual({
      event: "claude_turn",
      step: "thread_not_materialized",
      error: "ServerRequestUnanswered",
    });
  });
});

describe("releaseThread", () => {
  test("forgets the record a finished turn named but keeps the session once the thread is archived", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, events, runtime, idled } = await harness([claude]);
    await completeTurn(turns, sent, claude, 10);
    await until(() => idled.includes(THREAD));
    expect(runtime.recordOf(THREAD, "turn-1")).not.toBeNull();

    turns.releaseThread(THREAD, "archived");

    expect(runtime.recordOf(THREAD, "turn-1")).toBeNull();
    expect(claude.closes()).toBe(0);
    expect(events).toContainEqual({
      event: "claude_turn",
      step: "thread_released",
      ended: "archived",
      kept: false,
    });
  });

  test("forgets the record and closes the session once the thread is deleted", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, runtime, idled } = await harness([claude]);
    await completeTurn(turns, sent, claude, 10);
    await until(() => idled.includes(THREAD));

    turns.releaseThread(THREAD, "deleted");

    expect(runtime.recordOf(THREAD, "turn-1")).toBeNull();
    expect(claude.closes()).toBe(1);
  });

  test.each([
    { name: "archived", ended: "archived" as const, left: 1 },
    { name: "deleted", ended: "deleted" as const, left: 0 },
  ])(
    "leaves $left finished agents of a $name thread, since an archived one resumes the same session",
    async ({ ended, left }) => {
      const claude = fakeClaude(SUBSCRIPTION);
      const { turns, subagents } = await harness([claude]);
      subagents.start({
        threadId: THREAD,
        turnId: null,
        toolUseId: "toolu-1",
        taskId: "task-1",
        description: "look",
        agentType: "Explore",
        cwd: dir,
        prompt: "look",
        depth: 1,
      });
      subagents.complete(THREAD, "task-1", { status: "completed" });

      turns.releaseThread(THREAD, ended);

      expect(subagents.childrenOf(THREAD)).toHaveLength(left);
    },
  );

  test.each([
    { name: "archived", ended: "archived" as const },
    { name: "deleted", ended: "deleted" as const },
  ])(
    "keeps the record and the session of a $name thread while its turn runs",
    async ({ ended }) => {
      const claude = fakeClaude(SUBSCRIPTION);
      const { turns, sent, events, runtime } = await harness([claude]);
      turns.startTurn(turnStart(10, "hello"), undefined);
      await until(() => responseTo(sent, 10) !== undefined);
      await firstPrompt(claude.prompt());

      turns.releaseThread(THREAD, ended);

      expect(runtime.recordOf(THREAD, "turn-1")).not.toBeNull();
      expect(claude.closes()).toBe(0);
      expect(events).toContainEqual({
        event: "claude_turn",
        step: "thread_released",
        ended,
        kept: true,
      });
    },
  );
});

describe("releaseThread and restoreThread of a Cloud thread", () => {
  const CLOUD = { sessionId: "session_01Cloud", shown: null };

  test("holds the thread as archived once it is archived and as copied again once it is restored", async () => {
    const { turns, store } = await harness([fakeClaude(SUBSCRIPTION)]);
    await store.register({
      threadId: "th-cloud",
      model: "claude-opus-5-5",
      worktree: dir,
    });
    await store.linkCloud("th-cloud", CLOUD, "copy-1");
    expect(store.cloudThreadIds()).toEqual(["th-cloud"]);

    turns.releaseThread("th-cloud", "archived");
    await until(() => store.archivedCloudThreadIds().length === 1);
    expect(store.cloudThreadIds()).toEqual([]);

    turns.restoreThread("th-cloud");
    await until(() => store.cloudThreadIds().length === 1);

    expect(store.archivedCloudThreadIds()).toEqual([]);
    expect(store.get("th-cloud")?.cloud).toEqual(CLOUD);
  });

  test("opens no turn of Claude's own for an archived thread", async () => {
    const { turns, store, sent, startOwnTurn } = await harness([
      fakeClaude(SUBSCRIPTION),
    ]);
    await store.register({
      threadId: "th-cloud",
      model: "claude-opus-5-5",
      worktree: dir,
    });
    await store.linkCloud("th-cloud", CLOUD, "copy-1");
    turns.releaseThread("th-cloud", "archived");
    await until(() => store.archivedCloudThreadIds().length === 1);

    expect(startOwnTurn("th-cloud")).toBe(false);

    expect(turnStartedNotices(sent)).toEqual([]);
  });

  test("starts nothing of a turn of Claude's own accepted before its thread was archived", async () => {
    const marking = { held: false };
    const gate = createGate();
    const { turns, store, sent, idled, startOwnTurn } = await harness(
      [fakeClaude(SUBSCRIPTION)],
      {
        files: {
          createMarker: async (path) => {
            if (marking.held) await gate.promise;
            return createEmptyFile(path);
          },
        },
      },
    );
    await store.register({
      threadId: "th-cloud",
      model: "claude-opus-5-5",
      worktree: dir,
    });
    await store.linkCloud("th-cloud", CLOUD, "copy-1");
    marking.held = true;
    expect(startOwnTurn("th-cloud")).toBe(true);
    turns.releaseThread("th-cloud", "archived");
    await until(() => store.archivedCloudThreadIds().length === 1);

    gate.open();
    await until(() => idled.includes("th-cloud"));

    expect(turnStartedNotices(sent)).toEqual([]);
  });

  test("leaves a thread that is deleted copied until its runtime unlinks it", async () => {
    const { turns, store } = await harness([fakeClaude(SUBSCRIPTION)]);
    await store.register({
      threadId: "th-cloud",
      model: "claude-opus-5-5",
      worktree: dir,
    });
    await store.linkCloud("th-cloud", CLOUD, "copy-1");

    turns.releaseThread("th-cloud", "deleted");

    expect(store.archivedCloudThreadIds()).toEqual([]);
    expect(store.cloudThreadIds()).toEqual(["th-cloud"]);
  });
});

describe("turn/interrupt", () => {
  test("resumes the interrupted Claude session when the app sends no new input", async () => {
    const claude = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const { turns, sent } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());
    expect(await firstPrompt(claude.prompt())).toBe("hello");
    turns.interruptTurn(interrupt(20, "turn-1"));
    await until(() => claude.interrupts() === 1);
    claude.emit(
      sdk(result({ subtype: "error_during_execution", is_error: true })),
    );
    await until(() => turnCompleted(sent) !== undefined);
    expect(turnCompleted(sent)?.status).toBe("interrupted");

    const params = {
      threadId: THREAD,
      turnTrigger: "resume_interrupted_task",
      input: [],
    };
    expect(turns.startTurn({ id: 11, params }, undefined)).toBeNull();
    await until(() => responseTo(sent, 11) !== undefined);
    expect(await firstPrompt(claude.prompt())).toBe(
      "Continue from where you left off.",
    );
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    expect(completedTurnStatuses(sent)).toEqual(["interrupted", "completed"]);
    expect(
      completedItems(sent).filter((item) => item.type === "userMessage"),
    ).toHaveLength(1);
  });

  test("replies before the turn completes as interrupted", async () => {
    const claude = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const { turns, sent } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());
    turns.interruptTurn(interrupt(20, "turn-1"));
    await until(() => claude.interrupts() === 1);
    claude.emit(
      sdk(result({ subtype: "error_during_execution", is_error: true })),
    );
    await until(() => turnCompleted(sent) !== undefined);

    expect(turnCompleted(sent)).toMatchObject({ status: "interrupted" });
    const reply = sent.findIndex((m) => m.id === 20);
    const completed = sent.findIndex((m) => m.method === "turn/completed");
    expect(sent[reply]).toEqual({ id: 20, result: {} });
    expect(reply).toBeLessThan(completed);
    expect(claude.closes()).toBe(0);
  });

  test.each<{ name: string; options: Parameters<typeof fakeClaude>[1] }>([
    { name: "a send still queued", options: { stillQueued: ["uuid-queued"] } },
    { name: "no receipt from an older CLI", options: {} },
    {
      name: "an error",
      options: { interruptError: new Error("no control channel") },
    },
  ])(
    "closes Claude after an interrupt that answers with $name",
    async ({ options }) => {
      const claude = fakeClaude(SUBSCRIPTION, options);
      const { turns, sent } = await harness([claude]);

      turns.startTurn(turnStart(10, "hello"), undefined);
      await until(() => claude.prompted());
      turns.interruptTurn(interrupt(20, "turn-1"));
      await until(() => turnCompleted(sent) !== undefined);

      expect(turnCompleted(sent)).toMatchObject({ status: "interrupted" });
      expect(claude.closes()).toBe(1);
    },
  );

  test("waits for a late interrupt receipt before the next turn reuses the session", async () => {
    const gate = createGate();
    const first = fakeClaude(SUBSCRIPTION, {
      stillQueued: ["uuid-queued"],
      interruptAnswered: gate.promise,
    });
    const second = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings } = await harness([first, second]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => first.prompted());
    first.emit(sdk(answer("msg-1", "partial")));
    turns.interruptTurn(interrupt(20, "turn-1"));
    first.emit(
      sdk(result({ subtype: "error_during_execution", is_error: true })),
    );
    await until(() => turnCompleted(sent) !== undefined);
    turns.startTurn(turnStart(11, "again"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    expect(settings).toHaveLength(1);
    gate.open();
    await until(() => second.started());

    expect(turnCompleted(sent)).toMatchObject({ status: "interrupted" });
    expect(first.closes()).toBe(1);
    expect(settings[1]).toMatchObject({ resume: "se-1" });
  });

  test("stops a turn waiting on an earlier interrupt without asking Claude again", async () => {
    const gate = createGate();
    const first = fakeClaude(SUBSCRIPTION, {
      stillQueued: ["uuid-queued"],
      interruptAnswered: gate.promise,
    });
    const second = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings } = await harness([first, second]);
    await interruptBeforeReceipt(turns, sent, first);

    turns.startTurn(turnStart(11, "again"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    turns.interruptTurn(interrupt(21, "turn-2"));
    gate.open();
    await until(() => completedTurnStatuses(sent).length === 2);
    await completeTurn(turns, sent, second, 12);

    expect(responseTo(sent, 21)).toEqual({ id: 21, result: {} });
    expect(first.interrupts()).toBe(1);
    expect(completedTurnStatuses(sent)).toEqual([
      "interrupted",
      "interrupted",
      "completed",
    ]);
    expect(settings).toHaveLength(2);
  });

  test("starts no Claude for a waiting turn once the bridge is closing", async () => {
    const gate = createGate();
    const first = fakeClaude(SUBSCRIPTION, {
      stillQueued: ["uuid-queued"],
      interruptAnswered: gate.promise,
    });
    const { turns, sent, settings } = await harness([first]);
    await interruptBeforeReceipt(turns, sent, first);

    turns.startTurn(turnStart(11, "again"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    turns.closeAll();
    gate.open();
    await until(() => completedTurnStatuses(sent).length === 2);

    expect(completedTurnStatuses(sent)).toEqual(["interrupted", "failed"]);
    expect(settings).toHaveLength(1);
  });

  test("ends a stopped turn as interrupted when Claude's stream then fails", async () => {
    const claude = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const { turns, sent } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());
    turns.interruptTurn(interrupt(20, "turn-1"));
    await until(() => claude.interrupts() === 1);
    claude.fail(new Error("socket closed"));
    await until(() => turnCompleted(sent) !== undefined);

    expect(responseTo(sent, 20)).toEqual({ id: 20, result: {} });
    expect(turnCompleted(sent)).toMatchObject({ status: "interrupted" });
  });

  test("asks Claude once when the stop is sent twice", async () => {
    const claude = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const { turns, sent } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());
    turns.interruptTurn(interrupt(20, "turn-1"));
    await until(() => claude.interrupts() === 1);
    await Bun.sleep(0);
    turns.interruptTurn(interrupt(21, "turn-1"));
    await until(() => responseTo(sent, 21) !== undefined);

    expect(responseTo(sent, 21)).toEqual({ id: 21, result: {} });
    expect(claude.interrupts()).toBe(1);
  });

  test.each<{
    name: string;
    turnId: string;
    beforeInterrupt: (
      claude: ReturnType<typeof fakeClaude>,
      sent: Sent[],
    ) => Promise<void>;
  }>([
    {
      name: "a turn that already completed",
      turnId: "turn-1",
      beforeInterrupt: async (claude, sent) => {
        claude.emit(sdk(answer("msg-1", "hi")));
        claude.emit(sdk(success()));
        await until(() => turnCompleted(sent) !== undefined);
      },
    },
    {
      name: "a turn id that is not running",
      turnId: "turn-9",
      beforeInterrupt: async () => {},
    },
  ])(
    "refuses to stop $name without asking Claude",
    async ({ turnId, beforeInterrupt }) => {
      const claude = fakeClaude(SUBSCRIPTION);
      const { turns, sent } = await harness([claude]);
      turns.startTurn(turnStart(10, "hello"), undefined);
      await until(() => responseTo(sent, 10) !== undefined);
      await beforeInterrupt(claude, sent);

      turns.interruptTurn(interrupt(20, turnId));

      expect(responseTo(sent, 20)?.error).toBeDefined();
      expect(claude.interrupts()).toBe(0);
    },
  );
});

describe("model changes", () => {
  test("restart Claude on the new model at the next turn and resume the conversation at the same effort", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    const { turns, threads, sent, settings, store } = await harness([
      first,
      second,
    ]);

    await completeTurn(turns, sent, first, 10, undefined, "xhigh");
    threads.changeModel(THREAD, OTHER_MODEL);
    await completeTurn(turns, sent, second, 11);

    expect(first.closes()).toBe(1);
    expect(settings[1]).toMatchObject({ model: OTHER_MODEL, resume: "se-1" });
    expect(first.efforts()).toEqual(["xhigh"]);
    expect(second.efforts()).toEqual(["xhigh"]);
    expect(threads.threadOf(THREAD)?.model).toBe(OTHER_MODEL);
    await until(() => store.get(THREAD)?.model === OTHER_MODEL);
  });

  test("take the model a turn/start names from that turn", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings } = await harness([first, second]);
    await completeTurn(turns, sent, first, 10);

    const request = turnStart(11, "again");
    turns.startTurn(
      { ...request, params: { ...request.params, model: OTHER_MODEL } },
      undefined,
    );
    await until(() => second.started());

    expect(settings[1]).toMatchObject({ model: OTHER_MODEL, resume: "se-1" });
  });

  test("leave a turn accepted before the change on its model while it waits for an earlier stop", async () => {
    const gate = createGate();
    const first = fakeClaude(SUBSCRIPTION, {
      stillQueued: ["uuid-queued"],
      interruptAnswered: gate.promise,
    });
    const second = fakeClaude(SUBSCRIPTION);
    const third = fakeClaude(SUBSCRIPTION);
    const { turns, threads, sent, settings } = await harness([
      first,
      second,
      third,
    ]);
    await interruptBeforeReceipt(turns, sent, first);

    turns.startTurn(turnStart(11, "again"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    threads.changeModel(THREAD, OTHER_MODEL);
    gate.open();
    await until(() => second.prompted());
    second.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    await completeTurn(turns, sent, third, 12);

    expect(settings.map((session) => session.model)).toEqual([
      MODEL,
      MODEL,
      OTHER_MODEL,
    ]);
  });

  test("save a model picked while the thread's first turn registers it", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const firstWrite = createGate();
    let writes = 0;
    const { turns, threads, store } = await harness([claude], {
      files: {
        writeState: async (target, content) => {
          if (++writes === 1) await firstWrite.promise;
          return writeFileAtomic(target, content);
        },
      },
    });

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => writes === 1);
    threads.changeModel(THREAD, OTHER_MODEL);
    firstWrite.open();
    await until(() => store.get(THREAD)?.model === OTHER_MODEL);

    expect(threads.threadOf(THREAD)?.model).toBe(OTHER_MODEL);
  });

  test("run a turn that lost the race to register the thread on the model it asked for", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings } = await harness([first, second], {
      adopt: false,
    });
    const request = turnStart(10, "hello");
    const withModel = (id: number, model: string) => ({
      ...request,
      id,
      params: { ...request.params, model, cwd: dir },
    });

    turns.startTurn(withModel(10, MODEL), undefined);
    turns.startTurn(withModel(11, OTHER_MODEL), undefined);
    await until(() => first.prompted());
    first.emit(sdk(success()));
    await until(() => second.started());

    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });
    expect(settings.map((session) => session.model)).toEqual([
      MODEL,
      OTHER_MODEL,
    ]);
  });

  test("leave the running turn on its model", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, threads, sent, settings } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.started());
    threads.changeModel(THREAD, OTHER_MODEL);
    claude.emit(sdk(answer("msg-1", "hi")));
    claude.emit(sdk(success()));
    await until(() => turnCompleted(sent) !== undefined);

    expect(turnCompleted(sent)).toMatchObject({ status: "completed" });
    expect(claude.closes()).toBe(0);
    expect(settings).toHaveLength(1);
  });

  test("keep a model the store failed to save while the bridge runs", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    let writes = 0;
    const { turns, threads, sent, settings, events } = await harness(
      [first, second],
      {
        files: {
          writeState: async (target, content) =>
            ++writes <= 2 ? writeFileAtomic(target, content) : diskFull(target),
        },
      },
    );

    await completeTurn(turns, sent, first, 10);
    threads.changeModel(THREAD, OTHER_MODEL);
    await until(() => events.some((event) => event.step === "model_not_saved"));
    await completeTurn(turns, sent, second, 11);

    expect(events).toContainEqual({
      event: "claude_turn",
      step: "model_not_saved",
      error: "StatePersistFailed",
    });
    expect(settings[1]).toMatchObject({ model: OTHER_MODEL });
  });
});

describe("refused requests", () => {
  test.each([
    { name: "an empty composer message", override: { input: [] } },
    {
      name: "an automatic reconnect",
      override: { turnTrigger: "reconnect", input: [] },
    },
    {
      name: "audio input",
      override: { input: [{ type: "localAudio", path: "/tmp/note.wav" }] },
    },
    {
      name: "an image held only by a server",
      override: {
        input: [{ type: "image", url: "https://example.com/shot.png" }],
      },
    },
    { name: "a Codex model", override: { model: "gpt-fixture" } },
    { name: "another working directory", override: { cwd: "/elsewhere" } },
  ])(
    "refuses $name without starting Claude or asking the server",
    async ({ override }) => {
      const claude = fakeClaude(SUBSCRIPTION);
      const { turns, sent, materialized } = await harness([claude]);

      const request = turnStart(10, "hello");
      turns.startTurn(
        { ...request, params: { ...request.params, ...override } },
        undefined,
      );
      await settle();

      expect(sent).toEqual([REFUSED(10)]);
      expect(claude.started()).toBe(false);
      expect(materialized).toEqual([]);
    },
  );

  test("fails a turn asking for another directory that lost the race to register the thread", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings } = await harness([claude], {
      adopt: false,
    });
    const request = turnStart(10, "hello");
    const first = {
      ...request,
      params: { ...request.params, model: MODEL, cwd: dir },
    };

    turns.startTurn(first, undefined);
    turns.startTurn(
      { ...first, id: 11, params: { ...first.params, cwd: "/elsewhere" } },
      undefined,
    );
    await until(() => completedOn(sent, THREAD) !== undefined);
    await until(() => claude.started());

    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });
    expect(completedOn(sent, THREAD)).toMatchObject({
      id: "turn-2",
      status: "failed",
      error: {
        message:
          "changing the working directory of a Claude thread is not supported",
      },
    });
    expect(settings).toHaveLength(1);
    expect(settings[0]).toMatchObject({ cwd: dir });
  });

  test("switches a Codex thread to Claude only when its directory is known", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings } = await harness([claude], {
      adopt: false,
    });
    const request = turnStart(10, "hello");
    const withModel = {
      ...request,
      params: { ...request.params, model: MODEL },
    };

    turns.startTurn(withModel, undefined);
    turns.startTurn({ ...withModel, id: 11 }, dir);
    await until(() => claude.started());

    expect(responseTo(sent, 10)?.error).toBeDefined();
    expect(settings[0]).toMatchObject({ cwd: dir, model: MODEL });
  });
});

describe("turn/start arriving on a busy thread", () => {
  test("answers at once, waits for the running turn and then continues the same Claude session", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings, events } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => responseTo(sent, 10) !== undefined);
    turns.startTurn(turnStart(11, "reply"), undefined);
    await settle();
    expect(responseTo(sent, 11)?.result.turn).toMatchObject({
      id: "turn-2",
      status: "inProgress",
    });
    expect(startedTurns(sent)).toEqual(["turn-1"]);
    claude.emit(sdk(answer("msg-1", "hi")));
    claude.emit(sdk(success()));
    await until(() => startedTurns(sent).length === 2);
    claude.emit(sdk(answer("msg-2", "ok")));
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);

    expect(sent.filter((m) => m.id === 11)).toHaveLength(1);
    expect(startedTurns(sent)).toEqual(["turn-1", "turn-2"]);
    expect(completedTurnStatuses(sent)).toEqual(["completed", "completed"]);
    expect(await promptsUntil(claude, 2)).toEqual(["hello", "reply"]);
    expect(settings).toHaveLength(1);
    expect(events).toContainEqual({ event: "claude_turn", step: "queued" });
  });

  test("stops an answered waiting turn before it reaches Claude and leaves the running turn's prompt open", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await harness([claude]);
    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.started());
    const decision = askTool(claude, "Bash", { command: "ls" });
    const request = await appRequest(sent);
    turns.startTurn(turnStart(11, "reply"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);

    turns.interruptTurn(interrupt(21, "turn-2"));

    expect(responseTo(sent, 21)).toEqual({ id: 21, result: {} });
    expect(resolvedRequests(sent)).toEqual([]);
    expect(claude.interrupts()).toBe(0);
    turns.answerRequest({ id: request.id, result: { decision: "accept" } });
    expect(await decision).toEqual({ behavior: "allow" });
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    expect(completedTurnStatuses(sent)).toEqual(["completed", "interrupted"]);
    await completeTurn(turns, sent, claude, 12);
    expect(await promptsUntil(claude, 2)).toEqual(["hello", "prompt 12"]);
  });

  test("stops a turn answered while the turn before it is still being cleared up", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const gate = createGate();
    let holdCleanup = false;
    const { turns, sent } = await harness([claude], {
      files: {
        removeMarker: async (target) => {
          if (holdCleanup) await gate.promise;
          return removeFile(target);
        },
      },
    });
    holdCleanup = true;
    await completeTurn(turns, sent, claude, 10);
    turns.startTurn(turnStart(11, "again"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);

    turns.interruptTurn(interrupt(21, "turn-2"));
    gate.open();
    await until(() => completedTurnStatuses(sent).length === 2);

    expect(responseTo(sent, 21)).toEqual({ id: 21, result: {} });
    expect(completedTurnStatuses(sent)).toEqual(["completed", "interrupted"]);
    await completeTurn(turns, sent, claude, 12);
    expect(await promptsUntil(claude, 2)).toEqual(["prompt 10", "prompt 12"]);
  });

  test("runs a turn answered after turn/completed only once the turn before it is cleared up", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const gate = createGate();
    let holdCleanup = false;
    const { turns, sent } = await harness([claude], {
      files: {
        removeMarker: async (target) => {
          if (holdCleanup) await gate.promise;
          return removeFile(target);
        },
      },
    });
    holdCleanup = true;
    await completeTurn(turns, sent, claude, 10);
    turns.startTurn(turnStart(11, "again"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    await settle();
    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });
    expect(startedTurns(sent)).toEqual(["turn-1"]);

    gate.open();
    await until(() => startedTurns(sent).length === 2);
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);

    expect(completedTurnStatuses(sent)).toEqual(["completed", "completed"]);
    expect(await promptsUntil(claude, 2)).toEqual(["prompt 10", "again"]);
  });

  test("fails a waiting turn without its thread status once the bridge is closing", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.started());
    turns.startTurn(turnStart(11, "reply"), undefined);
    turns.closeAll();
    await until(() => completedTurnStatuses(sent).length === 2);

    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });
    expect(completedTurnStatuses(sent)).toEqual(["failed", "failed"]);
    const waiting = sent.filter(
      (m) => m.params?.turnId === "turn-2" || m.params?.turn?.id === "turn-2",
    );
    expect(waiting.map((m) => m.method)).toEqual([
      "turn/started",
      "item/started",
      "item/completed",
      "error",
      "turn/completed",
    ]);
    expect(waiting[1]?.params.item).toMatchObject({
      type: "userMessage",
      content: [{ type: "text", text: "reply" }],
    });
    expect(waiting.at(-1)?.params.turn.error.message).toBe(
      "the bridge is shutting down",
    );
    expect(
      sent
        .filter((m) => m.method === "thread/status/changed")
        .map((m) => m.params.status.type),
    ).toEqual(["active", "idle"]);
  });
});

describe("clientUserMessageId", () => {
  test("refuses a copy of a message that is still waiting to run", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await harness([claude]);

    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.started());
    turns.startTurn(withMessageId(turnStart(11, "reply"), "m-1"), undefined);
    turns.startTurn(withMessageId(turnStart(12, "reply"), "m-1"), undefined);
    claude.emit(sdk(success()));
    await until(() => responseTo(sent, 11) !== undefined);
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    await until(() => responseTo(sent, 12) !== undefined);

    expect(responseTo(sent, 11)?.result).toBeDefined();
    expect(responseTo(sent, 12)).toEqual(DUPLICATE(12));
    expect(completedTurnStatuses(sent)).toEqual(["completed", "completed"]);
    const user = completedItems(sent).filter(
      (item) => item.type === "userMessage",
    );
    expect(user.map((item) => item.clientId)).toEqual([null, "m-1"]);
  });

  test("refuses a message delivered again after the bridge restarts", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const before = await harness([first]);
    before.turns.startTurn(
      withMessageId(turnStart(10, "reply"), "m-1"),
      undefined,
    );
    await until(() => responseTo(before.sent, 10) !== undefined);
    first.emit(sdk(success()));
    await until(() => before.store.get(THREAD)?.runState === "idle");
    expect(completedTurnStatuses(before.sent)).toEqual(["completed"]);
    const second = fakeClaude(SUBSCRIPTION);

    const after = await harness([second]);
    after.turns.startTurn(
      withMessageId(turnStart(11, "reply"), "m-1"),
      undefined,
    );
    await settle();

    expect(after.sent).toEqual([DUPLICATE(11)]);
    expect(second.started()).toBe(false);
  });

  test("refuses a message whose id cannot be saved without starting Claude", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    let writes = 0;
    const { turns, sent, store } = await harness([claude], {
      files: {
        writeState: async (target, content) =>
          ++writes === 2 ? diskFull(target) : writeFileAtomic(target, content),
      },
    });

    turns.startTurn(withMessageId(turnStart(10, "reply"), "m-1"), undefined);
    await until(() => responseTo(sent, 10) !== undefined);
    // The refusal is sent inside the guarded write, so the run state clears only after it.
    await until(() => store.get(THREAD)?.runState === "idle");
    await settle();

    expect(sent).toEqual([
      {
        id: 10,
        error: {
          code: -32600,
          message:
            "the message id could not be saved, so the message was not run to avoid running it twice",
        },
      },
    ]);
    expect(claude.started()).toBe(false);
  });

  test("accepts a message again after it was refused before running", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    let writes = 0;
    const { turns, sent } = await harness([claude], {
      files: {
        writeState: async (target, content) =>
          ++writes === 1 ? diskFull(target) : writeFileAtomic(target, content),
      },
    });

    turns.startTurn(withMessageId(turnStart(10, "reply"), "m-1"), undefined);
    await until(() => responseTo(sent, 10) !== undefined);
    turns.startTurn(withMessageId(turnStart(11, "reply"), "m-1"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);

    expect(responseTo(sent, 10)?.error.message).toBe(
      "the Claude thread could not be saved",
    );
    expect(responseTo(sent, 11)?.result.turn).toMatchObject({
      status: "inProgress",
    });
  });
});

describe("several workers", () => {
  test("run their turns at once, each in its own directory, session and thread tools", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    const { sent, store, settings, links } = await twoWorkers([first, second]);

    await until(() => second.started());
    second.emit(sdk({ ...answer("msg-b", "ok"), session_id: "se-b" }));
    second.emit(sdk({ ...success(), session_id: "se-b" }));
    await until(() => completedOn(sent, OTHER_THREAD) !== undefined);
    expect(completedOn(sent, THREAD)).toBeUndefined();
    first.emit(sdk(answer("msg-a", "ok")));
    first.emit(sdk(success()));
    await until(() => completedOn(sent, THREAD) !== undefined);
    await until(
      () =>
        store.get(THREAD)?.runState === "idle" &&
        store.get(OTHER_THREAD)?.runState === "idle",
    );

    expect(settings.map((session) => session.cwd)).toEqual([dir, OTHER_DIR]);
    expect(links).toEqual([THREAD, OTHER_THREAD]);
    expect(store.get(THREAD)).toMatchObject({
      sessionId: "se-1",
      worktree: dir,
    });
    expect(store.get(OTHER_THREAD)).toMatchObject({
      sessionId: "se-b",
      worktree: OTHER_DIR,
    });
  });

  test("leave the other worker's turn and prompt open when one is stopped", async () => {
    const first = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const second = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await twoWorkers([first, second]);
    await until(() => second.started());
    const decision = askTool(second, "Bash", { command: "ls" });
    const request = await appRequest(sent);

    turns.interruptTurn(interrupt(20, "turn-1"));
    first.emit(
      sdk(result({ subtype: "error_during_execution", is_error: true })),
    );
    await until(() => completedOn(sent, THREAD) !== undefined);

    expect(request.params.threadId).toBe(OTHER_THREAD);
    expect(resolvedRequests(sent)).toEqual([]);
    expect(second.interrupts()).toBe(0);
    turns.answerRequest({ id: request.id, result: { decision: "accept" } });
    expect(await decision).toEqual({ behavior: "allow" });
    second.emit(sdk(success()));
    await until(() => completedOn(sent, OTHER_THREAD) !== undefined);
    expect(completedOn(sent, THREAD)).toMatchObject({ status: "interrupted" });
    expect(completedOn(sent, OTHER_THREAD)).toMatchObject({
      status: "completed",
    });
  });

  test("keep the other worker running when one worker's Claude fails", async () => {
    const first = fakeClaude(SUBSCRIPTION);
    const second = fakeClaude(SUBSCRIPTION);
    const { sent } = await twoWorkers([first, second]);
    await until(() => second.started());

    first.fail(new Error("socket closed"));
    await until(() => completedOn(sent, THREAD) !== undefined);
    second.emit(sdk(success()));
    await until(() => completedOn(sent, OTHER_THREAD) !== undefined);

    expect(completedOn(sent, THREAD)).toMatchObject({ status: "failed" });
    expect(completedOn(sent, OTHER_THREAD)).toMatchObject({
      status: "completed",
    });
    expect(first.closes()).toBe(1);
    expect(second.closes()).toBe(0);
  });
});

describe("turn/start carrying another thread's message", () => {
  test("passes a message from a thread it has no relation to to Claude and shows it as the call output the app labels as sent from another thread", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await registeredWorkers([claude]);

    turns.startTurn(reply(10, OTHER_THREAD, OTHER_REVIEWER), undefined);
    await until(() => claude.started());

    expect(await firstPrompt(claude.prompt())).toBe(delegation(OTHER_REVIEWER));
    const shown = sent
      .filter((m) => m.method === "item/started")
      .map((m) => m.params.item);
    expect(shown).toEqual([
      {
        type: "functionCallOutput",
        id: expect.any(String),
        name: "send_message_to_thread",
        namespace: "codex_app",
        output: delegation(OTHER_REVIEWER),
      },
    ]);
  });

  test("lets Claude message both the Codex worker that delegated work and a thread it has no relation to", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, settings, toolCalls } = await harness([claude], {
      linkRequest: async () => Result.ok(TOOL_ANSWER),
    });

    turns.startTurn(reply(10, THREAD, CODEX_WORKER), undefined);
    await until(() => claude.started());
    const [answered, unrelated] = await messageThreads(settings[0], [
      CODEX_WORKER,
      "th-fixture-unrelated",
    ]);

    expect(answered?.isError).toBeFalsy();
    expect(unrelated?.isError).toBeFalsy();
    expect(toolCalls).toEqual([
      expect.objectContaining({
        arguments: { threadId: CODEX_WORKER, prompt: "review this" },
      }),
      expect.objectContaining({
        arguments: { threadId: "th-fixture-unrelated", prompt: "review this" },
      }),
    ]);
  });
});

describe("createTurnController archiving its own thread", () => {
  test("archives the thread once its completed turn is saved and nothing waits behind it", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const atArchive: { completed: string[]; runState: unknown }[] = [];
    const { turns, sent, store, settings, toolCalls, events } = await harness(
      [claude],
      {
        linkRequest: async () => {
          atArchive.push({
            completed: completedTurnStatuses(sent),
            runState: store.get(THREAD)?.runState,
          });
          return Result.ok(TOOL_ANSWER);
        },
      },
    );
    turns.startTurn(turnStart(10, "tidy up"), undefined);
    await until(() => claude.prompted());

    const asked = await archiveOwnThread(settings[0]);
    const duringTurn = toolCalls.length;
    claude.emit(sdk(answer("msg-1", "done")));
    claude.emit(sdk(success()));
    await until(() => atArchive.length === 1);
    await settle();

    expect(asked.isError).toBeFalsy();
    expect(duringTurn).toBe(0);
    expect(atArchive).toEqual([{ completed: ["completed"], runState: "idle" }]);
    expect(toolCalls).toEqual([
      expect.objectContaining({
        threadId: THREAD,
        tool: "set_thread_archived",
        arguments: { threadId: THREAD, archived: true },
      }),
    ]);
    expect(events).toContainEqual({
      event: "claude_turn",
      step: "archived_after_turn",
      outcome: "archived",
    });
  });

  test("keeps the thread when the turn that asked to archive it is interrupted", async () => {
    const claude = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const { turns, sent, store, settings, toolCalls } = await harness(
      [claude],
      { linkRequest: async () => Result.ok(TOOL_ANSWER) },
    );
    turns.startTurn(turnStart(10, "tidy up"), undefined);
    await until(() => claude.prompted());
    const asked = await archiveOwnThread(settings[0]);

    turns.interruptTurn(interrupt(20, "turn-1"));
    await until(() => claude.interrupts() === 1);
    claude.emit(
      sdk(result({ subtype: "error_during_execution", is_error: true })),
    );
    await until(() => store.get(THREAD)?.runState === "idle");
    await settle();

    expect(asked.isError).toBeFalsy();
    expect(completedTurnStatuses(sent)).toEqual(["interrupted"]);
    expect(toolCalls).toEqual([]);
  });

  test("keeps the thread when a background reply starts a turn as the thread becomes idle", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, settings, toolCalls } = await harness([claude], {
      linkRequest: async () => Result.ok(TOOL_ANSWER),
      onSend: (message) => {
        if (
          message.method === "turn/completed" &&
          message.params.turn.id === "turn-1"
        )
          claude.emit(sdk(answer("msg-background", "background reply")));
      },
    });
    turns.startTurn(turnStart(10, "tidy up"), undefined);
    await until(() => claude.prompted());
    const asked = await archiveOwnThread(settings[0]);
    claude.emit(sdk(success()));
    await until(() => startedTurns(sent).length === 2);
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    await settle();

    expect(asked.isError).toBeFalsy();
    expect(toolCalls).toEqual([]);
  });

  test("keeps the thread when another turn waits behind the one that asked to archive it", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, store, settings, toolCalls } = await harness(
      [claude],
      { linkRequest: async () => Result.ok(TOOL_ANSWER) },
    );
    turns.startTurn(turnStart(10, "tidy up"), undefined);
    await until(() => responseTo(sent, 10) !== undefined);
    const asked = await archiveOwnThread(settings[0]);
    turns.startTurn(turnStart(11, "one more thing"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);

    claude.emit(sdk(success()));
    await until(() => startedTurns(sent).length === 2);
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);
    await until(() => store.get(THREAD)?.runState === "idle");
    await settle();

    expect(asked.isError).toBeFalsy();
    expect(completedTurnStatuses(sent)).toEqual(["completed", "completed"]);
    expect(toolCalls).toEqual([]);
  });
});

describe("another thread's message arriving on a busy thread", () => {
  test("joins the running turn as Codex steers it and lets Claude answer the sender", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, events, settings } = await harness([claude], {
      linkRequest: async () => Result.ok(TOOL_ANSWER),
    });
    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());

    turns.startTurn(reply(11, THREAD, CODEX_WORKER), undefined);
    const [prompt, steered] = await readPrompts(claude, 2);

    expect(responseTo(sent, 11)).toEqual({
      id: 11,
      result: {
        turn: {
          id: "turn-1",
          rootTurnId: "turn-1",
          items: [],
          itemsView: "notLoaded",
          status: "inProgress",
          error: null,
          startedAt: expect.any(Number),
          completedAt: null,
          durationMs: null,
        },
      },
    });
    expect(steered?.message.content).toBe(delegation(CODEX_WORKER));
    expect(events).toContainEqual({ event: "claude_turn", step: "steered" });
    const shown = sent.filter(
      (m) =>
        m.method === "item/started" &&
        m.params.item.type === "functionCallOutput",
    );
    expect(shown.map((m) => [m.params.turnId, m.params.item])).toEqual([
      [
        "turn-1",
        {
          type: "functionCallOutput",
          id: expect.any(String),
          name: "send_message_to_thread",
          namespace: "codex_app",
          output: delegation(CODEX_WORKER),
        },
      ],
    ]);
    const [answered] = await messageThreads(settings[0], [CODEX_WORKER]);
    expect(answered?.isError).toBeFalsy();

    claude.emit(sdk(success([prompt?.uuid, steered?.uuid])));
    await until(() => completedTurnStatuses(sent).length === 1);
    await settle();
    expect(startedTurns(sent)).toEqual(["turn-1"]);
    expect(completedTurnStatuses(sent)).toEqual(["completed"]);
  });

  test("waits behind a turn already waiting so the messages run in the order they came", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await harness([claude]);
    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());
    turns.startTurn(turnStart(11, "next"), undefined);
    await until(() => responseTo(sent, 11) !== undefined);

    turns.startTurn(reply(12, THREAD, CODEX_WORKER), undefined);
    await until(() => responseTo(sent, 12) !== undefined);

    expect(responseTo(sent, 12)?.result.turn).toMatchObject({ id: "turn-3" });
    for (const turn of [1, 2, 3]) {
      await until(() => startedTurns(sent).length === turn);
      claude.emit(sdk(success()));
      await until(() => completedTurnStatuses(sent).length === turn);
    }

    expect(startedTurns(sent)).toEqual(["turn-1", "turn-2", "turn-3"]);
    expect(await promptsUntil(claude, 3)).toEqual([
      "hello",
      "next",
      delegation(CODEX_WORKER),
    ]);
  });

  test("runs as the next turn when the running turn is being stopped", async () => {
    const claude = fakeClaude(SUBSCRIPTION, { stillQueued: [] });
    const { turns, sent } = await harness([claude]);
    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());
    turns.interruptTurn(interrupt(20, "turn-1"));
    await until(() => claude.interrupts() === 1);

    turns.startTurn(reply(11, THREAD, CODEX_WORKER), undefined);
    await until(() => responseTo(sent, 11) !== undefined);
    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });

    claude.emit(
      sdk(result({ subtype: "error_during_execution", is_error: true })),
    );
    await until(() => startedTurns(sent).length === 2);
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);

    expect(completedTurnStatuses(sent)).toEqual(["interrupted", "completed"]);
    expect(await promptsUntil(claude, 2)).toEqual([
      "hello",
      delegation(CODEX_WORKER),
    ]);
  });

  test("waits as the next turn when it carries a message id, which is saved before the message runs", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent, store } = await harness([claude]);
    turns.startTurn(turnStart(10, "hello"), undefined);
    await until(() => claude.prompted());

    turns.startTurn(
      withMessageId(reply(11, THREAD, CODEX_WORKER), "msg-11"),
      undefined,
    );
    await until(() => responseTo(sent, 11) !== undefined);
    expect(responseTo(sent, 11)?.result.turn).toMatchObject({ id: "turn-2" });
    claude.emit(sdk(success()));
    await until(() => startedTurns(sent).length === 2);
    claude.emit(sdk(success()));
    await until(() => completedTurnStatuses(sent).length === 2);

    expect(store.get(THREAD)?.messageIds).toContain("msg-11");
    expect(await promptsUntil(claude, 2)).toEqual([
      "hello",
      delegation(CODEX_WORKER),
    ]);
  });
});

describe("closeAll", () => {
  test("refuses a turn that arrives after closing", async () => {
    const claude = fakeClaude(SUBSCRIPTION);
    const { turns, sent } = await harness([claude]);

    turns.closeAll();
    turns.startTurn(turnStart(11, "again"), undefined);
    await settle();

    expect(sent).toEqual([
      {
        id: 11,
        error: { code: -32600, message: "the bridge is shutting down" },
      },
    ]);
    expect(claude.started()).toBe(false);
  });
});

// Leaves turn-1 ended by its result while the interrupt receipt is still held back.
const interruptBeforeReceipt = async (
  turns: ReturnType<typeof createTurnController>,
  sent: Sent[],
  claude: ReturnType<typeof fakeClaude>,
) => {
  turns.startTurn(turnStart(10, "hello"), undefined);
  await until(() => claude.prompted());
  turns.interruptTurn(interrupt(20, "turn-1"));
  claude.emit(
    sdk(result({ subtype: "error_during_execution", is_error: true })),
  );
  await until(() => turnCompleted(sent) !== undefined);
  expect(turnCompleted(sent)).toMatchObject({ status: "interrupted" });
};

const registeredWorkers = async (fakes: ReturnType<typeof fakeClaude>[]) => {
  const started = await harness(fakes, { adopt: false });
  for (const [threadId, worktree] of [
    [THREAD, dir],
    [OTHER_THREAD, OTHER_DIR],
  ] as const) {
    const registered = await started.store.register({
      threadId,
      model: MODEL,
      worktree,
    });
    expect(registered.isOk() && registered.value.threadId).toBe(threadId);
  }

  return started;
};

const completedOn = (sent: Sent[], threadId: string) =>
  sent.find(
    (message) =>
      message.method === "turn/completed" &&
      message.params.threadId === threadId,
  )?.params.turn;

const OTHER_REVIEWER = "th-fixture-reviewer-2";

const NEW_REVIEWER = "th-fixture-reviewer-1";

const CODEX_WORKER = "th-fixture-codex-worker";

const messageReviewer = async (session: ClaudeSessionSettings | undefined) => {
  const [sent] = await messageThreads(session, [NEW_REVIEWER]);
  return sent ?? expect.unreachable("no message was sent");
};

const messageThreads = async (
  session: ClaudeSessionSettings | undefined,
  threadIds: string[],
) => {
  const client = await linkClient(session);
  const results = [];
  for (const threadId of threadIds) {
    results.push(
      await client.callTool({
        name: "send_message_to_thread",
        arguments: { threadId, prompt: "review this" },
      }),
    );
  }

  return results;
};

const archiveOwnThread = async (session: ClaudeSessionSettings | undefined) =>
  (await linkClient(session)).callTool({
    name: "set_thread_archived",
    arguments: { archived: true },
  });

// One server instance takes one connection, so every call goes through the same client.
const linkClient = async (session: ClaudeSessionSettings | undefined) => {
  const tools = session?.toolServers?.codex_link;
  if (tools === undefined) {
    return expect.unreachable("Claude has no thread tool server");
  }

  const server = createSdkMcpServer({ name: "codex_link", tools });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
};

const DUPLICATE = (id: number) => ({
  id,
  error: {
    code: -32600,
    message: "this message was already delivered to the Claude thread",
  },
});

const TOOL_ANSWER = { content: [{ type: "text", text: "sent" }] };

const UNANSWERED = {
  _tag: "ServerRequestUnanswered",
  method: "mcpServer/tool/call",
  message: "the server closed before answering mcpServer/tool/call",
} as InferErr<Awaited<ReturnType<ServerRequest>>>;

const turnStartedNotices = (sent: Sent[]) =>
  sent.filter(
    (message) =>
      message.method === "turn/started" ||
      message.method === "thread/status/changed",
  );
