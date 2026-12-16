import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AgentOptions,
  Run,
  SDKAgent,
  SDKMessage,
  SteerAckOutcome,
  TokenUsage,
} from "@cursor/sdk";
import { Result } from "better-result";

import type { CursorRunState } from "../../../infra/cursor/agent.boundary.ts";
import { openThreadStore } from "../../../infra/thread-store.ts";
import type { RunningTurn, TurnRuntime } from "../turn/turn-runtime.ts";
import { renderTurnStarted } from "../turn/turn.view.ts";
import { createCursorRuntime } from "./runtime.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("Cursor runtime", () => {
  test("stops a run and keeps its outcome unknown when side chat state cannot be saved", async () => {
    const rig = await fixture();
    rig.confirmSideChat = async () => false;
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
    expect(rig.calls.filter((call) => call === "cancel")).toHaveLength(1);
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
  });
  test("sends side chat instructions and the parent reference on the first Cursor run only", async () => {
    const rig = await fixture();
    rig.sideChat = {
      instructions: "aside instructions",
      reference: "parent reference",
    };

    await rig.runtime.run(rig.turn);
    const record = rig.store.get("thread");
    if (!record) return expect.unreachable("thread missing");
    await rig.runtime.run({ ...rig.turn, record });

    expect(rig.sentTexts).toHaveLength(2);
    expect(rig.sentTexts[0]).toContain("aside instructions");
    expect(rig.sentTexts[0]).toContain("parent reference");
    expect(rig.sentTexts[1]).toContain("aside instructions");
    expect(rig.sentTexts[1]).not.toContain("parent reference");
  });

  test("retains usage across archive and clears it when the thread is deleted", async () => {
    const rig = await fixture();
    rig.usage = {
      inputTokens: 2,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 3,
    };

    await rig.runtime.run(rig.turn);
    rig.runtime.forgetThread("thread", "archived");
    await rig.runtime.run(rig.turn);
    rig.runtime.forgetThread("thread", "deleted");
    await rig.runtime.run(rig.turn);

    expect(rig.usageTotals).toEqual([3, 6, 3]);
  });

  test("opens Cursor able to edit files and run commands", async () => {
    const rig = await fixture();
    await rig.runtime.run(rig.turn);
    expect(rig.approval()?.tools).toEqual([
      "read",
      "grep",
      "glob",
      "ls",
      "edit",
      "shell_tool_call",
      "delete",
    ]);
  });

  test("opens Cursor read-only for a plan turn", async () => {
    const rig = await fixture();
    await rig.runtime.run({
      ...rig.turn,
      input: { ...rig.turn.input, permissionMode: "plan" },
    });
    expect(rig.approval()?.tools).toEqual(["read", "grep", "glob", "ls"]);
  });

  test("saves the local conversation before sending once and completes the run", async () => {
    const rig = await fixture();
    await rig.runtime.run(rig.turn);
    expect(rig.calls).toEqual(["open", "send:agent-1", "wait", "close"]);
    expect(rig.terminal).toEqual(["completed"]);
    expect(rig.store.get("thread")?.cursor).toEqual({
      agentId: "agent-1",
      ...rig.identity,
    });
    expect(rig.output.join(" ")).toContain("answer");
    expect(rig.unknown()).toBe(false);
    expect(rig.runtime.recordOf("thread", "turn")).toBe("run");
  });

  test("does not send when interrupted while the agent is opening", async () => {
    const rig = await fixture();
    const gate = deferred();
    rig.beforeOpen = () => gate.promise;
    const running = rig.runtime.run(rig.turn);
    await rig.opened.promise;
    rig.runtime.interrupt(rig.turn, false);
    gate.resolve();
    await running;
    expect(rig.calls).toEqual(["open", "close"]);
    expect(rig.terminal).toEqual(["interrupted"]);
    expect(rig.store.get("thread")?.cursor).toBeUndefined();
  });

  test("cancels only the current run once after a stop during send", async () => {
    const rig = await fixture();
    const gate = deferred();
    rig.beforeSend = () => gate.promise;
    const running = rig.runtime.run(rig.turn);
    await rig.sending.promise;
    rig.runtime.interrupt(rig.turn, false);
    rig.runtime.interrupt(rig.turn, true);
    gate.resolve();
    await running;
    expect(rig.calls.filter((call) => call === "cancel")).toHaveLength(1);
    expect(rig.calls.filter((call) => call === "wait")).toHaveLength(1);
    expect(rig.terminal).toHaveLength(1);
    expect(rig.diagnostics).toEqual(["stop_requested"]);
  });

  test("records each stage a completed turn reaches", async () => {
    const rig = await fixture();
    await rig.runtime.run(rig.turn);
    expect(rig.turnEvents).toEqual([
      { event: "cursor_turn", step: "model_selected" },
      { event: "cursor_turn", step: "sent" },
      { event: "cursor_turn", step: "started" },
      { event: "cursor_turn", step: "result_received" },
    ]);
  });

  test("lets a message be sent again when its run ended without starting", async () => {
    const rig = await fixture();
    rig.streamThrows = sdkError("NetworkError", "unavailable", 503);
    rig.beforeWait = () => new Promise(() => {});
    rig.runState = { status: "cancelled", started: false, code: null };
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(false);
    expect(rig.terminal).toEqual(["failed"]);
    expect(rig.failureMessages).toEqual([
      "Cursor accepted the message but the run never started, so nothing ran; it can be sent again. Cursor reported unavailable.",
    ]);
    expect(rig.calls.filter((call) => call === "cancel")).toHaveLength(1);
    expect(rig.calls.indexOf("cancel")).toBeLessThan(
      rig.calls.indexOf("runState"),
    );
    expect(rig.turnEvents.at(-1)).toEqual({
      event: "cursor_turn",
      step: "failed",
      stage: "sent",
      outcome: "not_started",
      runStatus: "cancelled",
      error: "NetworkError",
      code: "unavailable",
      httpStatus: 503,
    });
    expect(JSON.stringify(rig.turnEvents)).not.toContain("secret");
  });

  test("keeps the outcome unknown when its run is still waiting to start", async () => {
    const rig = await fixture();
    rig.streamThrows = sdkError("NetworkError", "unavailable", 503);
    rig.runState = { status: "queued", started: false, code: null };
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.failureMessages[0]).toStartWith(
      "Cursor accepted the message but the run was still waiting to start",
    );
    expect(rig.turnEvents.at(-1)).toMatchObject({
      step: "failed",
      outcome: "queued",
      runStatus: "queued",
    });
  });

  test("keeps the outcome unknown when its run had started", async () => {
    const rig = await fixture();
    rig.streamThrows = new Error("secret");
    rig.runState = { status: "running", started: true, code: null };
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.failureMessages).toEqual([
      "The Cursor stream ended unexpectedly; check its outcome before continuing.",
    ]);
    expect(rig.turnEvents.at(-1)).toEqual({
      event: "cursor_turn",
      step: "failed",
      stage: "sent",
      outcome: "unknown",
      runStatus: "running",
      error: "other",
      code: null,
      httpStatus: null,
    });
  });

  test("keeps a recovery unknown even when its run ended without starting", async () => {
    const rig = await fixture();
    await rig.store.bindCursor(
      "thread",
      { ...rig.identity, agentId: "agent-1" },
      new AbortController().signal,
    );
    const record = rig.store.get("thread");
    if (!record) return expect.unreachable("thread missing");
    rig.turn.record = record;
    rig.turn.recovering = true;
    rig.streamThrows = sdkError("NetworkError", "unavailable", 503);
    rig.beforeWait = () => new Promise(() => {});
    rig.runState = { status: "cancelled", started: false, code: null };
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.calls).not.toContain("runState");
  });

  test("keeps the outcome unknown when a steer was queued before the run failed", async () => {
    const rig = await fixture();
    const initial = deferred();
    rig.beforeStream = () => initial.promise;
    rig.beforeWait = () => new Promise(() => {});
    rig.steer = async () => ({
      outcome: "queued",
      run: { ...rig.initialRun(), id: "steered" },
    });
    rig.runState = { status: "cancelled", started: false, code: null };
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBeNull();
    await Promise.resolve();
    rig.streamThrows = sdkError("NetworkError", "unavailable", 503);
    initial.resolve();
    await running;
    expect(rig.unknown()).toBe(true);
    expect(rig.calls).not.toContain("runState");
  });

  test("keeps the outcome unknown when cancelling the run never settles", async () => {
    const rig = await fixture();
    rig.streamThrows = sdkError("NetworkError", "unavailable", 503);
    rig.beforeWait = () => new Promise(() => {});
    rig.onCancel = () => new Promise(() => {});
    rig.runState = { status: "cancelled", started: false, code: null };
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
  });

  test("keeps the outcome unknown when the run showed output before failing", async () => {
    const rig = await fixture();
    rig.waitStatus = "error";
    rig.waitErrorCode = "internal";
    rig.runState = { status: "error", started: false, code: "internal" };
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.calls).not.toContain("runState");
  });

  test("keeps the outcome unknown when the run's state cannot be read", async () => {
    const rig = await fixture();
    rig.waitThrows = sdkError("UnknownAgentError", "internal", null);
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.turnEvents.at(-1)).toMatchObject({
      stage: "sent",
      outcome: "unknown",
      runStatus: null,
      error: "UnknownAgentError",
      code: "internal",
    });
  });

  test("names the code of a failed run that never started", async () => {
    const rig = await fixture();
    rig.silent = true;
    rig.waitStatus = "error";
    rig.waitErrorCode = "model_unavailable";
    rig.runState = {
      status: "error",
      started: false,
      code: "model_unavailable",
    };
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(false);
    expect(rig.failureMessages).toEqual([
      "Cursor accepted the message but the run never started, so nothing ran; it can be sent again. Cursor reported model_unavailable.",
    ]);
    expect(rig.turnEvents.at(-1)).toMatchObject({
      stage: "result_received",
      outcome: "not_started",
      runStatus: "error",
    });
  });

  test("fails a run that stopped at a known limit without asking for a check", async () => {
    const rig = await fixture();
    rig.waitStatus = "error";
    rig.waitErrorCode = "run_limit_reached";
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(false);
    expect(rig.failureMessages).toEqual([
      "The Cursor run failed. Cursor reported run_limit_reached.",
    ]);
    expect(rig.calls).not.toContain("runState");
  });

  test("keeps the outcome unknown when sending fails", async () => {
    const rig = await fixture();
    rig.sendFails = true;
    await rig.runtime.run(rig.turn);
    expect(rig.unknown()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
  });

  test("does not operate on an initial run from another conversation", async () => {
    const rig = await fixture();
    const operations: string[] = [];
    rig.firstRun = {
      id: "foreign-run",
      agentId: "foreign-agent",
      stream: async function* () {
        operations.push("stream");
        yield {
          type: "status",
          agent_id: "foreign-agent",
          run_id: "foreign-run",
          status: "RUNNING",
        };
      },
      wait: async () => {
        operations.push("wait");
        return { id: "foreign-run", status: "finished" };
      },
      cancel: async () => {
        operations.push("cancel");
      },
    } as unknown as Run;
    await rig.runtime.run(rig.turn);
    expect(operations).toEqual([]);
    expect(rig.unknown()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
  });

  test("accepts a steer before its acknowledgement and sends an explicitly reverted followup once", async () => {
    const rig = await fixture(true);
    const stream = deferred();
    const acknowledgement = deferredValue<SteerAckOutcome>();
    rig.beforeStream = () => stream.promise;
    rig.beforeWait = () => stream.promise;
    rig.steer = () => acknowledgement.promise;
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBeNull();
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
    stream.resolve();
    acknowledgement.resolve("revert_to_followup");
    await running;
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(2);
    expect(rig.terminal).toEqual(["completed"]);
    expect(rig.unknown()).toBe(false);
  });

  test("does not send a reverted followup when a thread write is unconfirmed", async () => {
    const rig = await fixture(true);
    const initial = deferred();
    rig.beforeStream = () => initial.promise;
    rig.beforeWait = () => initial.promise;
    rig.steer = async () => "revert_to_followup";
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBeNull();
    rig.unsettled = true;
    initial.resolve();
    await running;
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
    expect(rig.unknown()).toBe(true);
    expect(rig.linkStopped()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
  });

  test("stops an acquired queued run when an earlier followup cannot be sent", async () => {
    const rig = await fixture(true);
    const initial = deferred();
    let cancelled = 0;
    let calls = 0;
    const queued = {
      id: "queued",
      agentId: "agent-1",
      stream: async function* () {
        yield {
          type: "status",
          agent_id: "agent-1",
          run_id: "queued",
          status: "RUNNING",
        };
      },
      wait: async () => ({ id: "queued", status: "finished" }),
      cancel: async () => {
        cancelled++;
      },
    } as unknown as Run;
    rig.beforeStream = () => initial.promise;
    rig.beforeWait = () => initial.promise;
    rig.steer = async () =>
      ++calls === 1 ? "revert_to_followup" : { outcome: "queued", run: queued };
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    expect(
      await rig.runtime.steer(rig.turn, { text: "one", images: [] }),
    ).toBeNull();
    expect(
      await rig.runtime.steer(rig.turn, { text: "two", images: [] }),
    ).toBeNull();
    rig.unsettled = true;
    initial.resolve();
    await running;
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
    expect(cancelled).toBe(1);
    expect(rig.unknown()).toBe(true);
  });

  test("reads a queued followup without sending again and stops that run", async () => {
    const rig = await fixture(true);
    const initial = deferred();
    const followed = deferred();
    const blocked = deferred();
    let cancelled = 0;
    const followup = {
      id: "run-2",
      agentId: "agent-1",
      stream: async function* () {
        followed.resolve();
        await blocked.promise;
        yield {
          type: "thinking",
          agent_id: "agent-1",
          run_id: "run-2",
          text: "late",
        };
      },
      wait: async () => {
        await blocked.promise;
        return { id: "run-2", status: "cancelled" };
      },
      cancel: async () => {
        cancelled++;
      },
    } as unknown as Run;
    rig.beforeStream = () => initial.promise;
    rig.beforeWait = () => initial.promise;
    rig.steer = async () => ({ outcome: "queued", run: followup });
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBeNull();
    rig.unsettled = true;
    initial.resolve();
    await followed.promise;
    rig.runtime.interrupt(rig.turn, false);
    await running;
    blocked.resolve();
    expect(cancelled).toBe(1);
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
    expect(rig.terminal).toHaveLength(1);
    expect(rig.unknown()).toBe(true);
  });

  test("keeps a queued steer with no run unknown without sending again", async () => {
    const rig = await fixture();
    const initial = deferred();
    rig.beforeStream = () => initial.promise;
    rig.beforeWait = () => initial.promise;
    rig.steer = async () => ({ outcome: "queued" });
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBeNull();
    await running;
    initial.resolve();
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
    expect(rig.unknown()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
    expect(rig.failureMessages.join(" ")).toContain(
      "additional instruction is unconfirmed",
    );
  });

  test("does not read a run twice when a reverted followup returns the same ID", async () => {
    const rig = await fixture();
    const initial = deferred();
    rig.beforeStream = () => initial.promise;
    rig.beforeWait = () => initial.promise;
    rig.steer = async () => "revert_to_followup";
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    rig.followupRun = rig.initialRun();
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBeNull();
    initial.resolve();
    await running;
    expect(rig.calls.filter((call) => call === "wait")).toHaveLength(1);
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(2);
    expect(rig.unknown()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
  });

  test("does not read a reverted followup returned for another conversation", async () => {
    const rig = await fixture();
    const initial = deferred();
    rig.beforeStream = () => initial.promise;
    rig.beforeWait = () => initial.promise;
    rig.steer = async () => "revert_to_followup";
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    rig.followupRun = {
      ...rig.initialRun(),
      id: "other-run",
      agentId: "other-agent",
    };
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBeNull();
    initial.resolve();
    await running;
    expect(rig.calls.filter((call) => call === "wait")).toHaveLength(1);
    expect(rig.calls.filter((call) => call === "cancel")).toHaveLength(0);
    expect(rig.unknown()).toBe(true);
    expect(rig.terminal).toEqual(["failed"]);
  });

  test("refuses an unknown-outcome recovery before sending and keeps it unknown", async () => {
    const rig = await fixture();
    rig.turn.recovering = true;
    await rig.runtime.run(rig.turn);
    expect(rig.calls).toEqual([]);
    expect(rig.terminal).toEqual(["failed"]);
    expect(rig.unknown()).toBe(true);
  });

  test("recovers with a new prompt after the saved agent and workspace can be inspected", async () => {
    const rig = await fixture();
    await rig.store.bindCursor(
      "thread",
      { ...rig.identity, agentId: "agent-1" },
      new AbortController().signal,
    );
    const record = rig.store.get("thread");
    if (!record) return expect.unreachable("thread missing");
    rig.turn.record = record;
    rig.turn.recovering = true;
    await rig.runtime.run(rig.turn);
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
    expect(rig.runtime.recordOf("thread", "turn")).toBe("run");
    expect(rig.terminal).toEqual(["completed"]);
    expect(rig.unknown()).toBe(false);
  });

  test("does not send a recovery prompt when stopped during the final ownership check", async () => {
    const rig = await fixture();
    await rig.store.bindCursor(
      "thread",
      { ...rig.identity, agentId: "agent-1" },
      new AbortController().signal,
    );
    const record = rig.store.get("thread");
    if (!record) return expect.unreachable("thread missing");
    rig.turn.record = record;
    rig.turn.recovering = true;
    const checking = deferred();
    const gate = deferred();
    rig.canResume = async () => {
      checking.resolve();
      await gate.promise;
      return true;
    };

    const running = rig.runtime.run(rig.turn);
    await checking.promise;
    rig.runtime.interrupt(rig.turn, false);
    gate.resolve();
    await running;
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(0);
    expect(rig.unknown()).toBe(true);
  });

  test("allows an orphaned run to be cleared by resume", async () => {
    const rig = await fixture();
    await rig.store.bindCursor(
      "thread",
      { ...rig.identity, agentId: "agent-1" },
      new AbortController().signal,
    );
    const record = rig.store.get("thread");
    if (!record) return expect.unreachable("thread missing");
    rig.turn.record = record;
    rig.turn.recovering = true;
    let active = true;
    rig.beforeOpen = async () => {
      active = false;
    };

    rig.canResume = async () => !active;
    await rig.runtime.run(rig.turn);
    expect(rig.calls.filter((call) => call.startsWith("send"))).toHaveLength(1);
    expect(rig.terminal).toEqual(["completed"]);
  });

  test("refuses recovery when the owner remains active after resume", async () => {
    const rig = await fixture();
    await rig.store.bindCursor(
      "thread",
      { ...rig.identity, agentId: "agent-1" },
      new AbortController().signal,
    );
    const record = rig.store.get("thread");
    if (!record) return expect.unreachable("thread missing");
    rig.turn.record = record;
    rig.turn.recovering = true;
    rig.canResume = async () => false;
    await rig.runtime.run(rig.turn);
    expect(rig.calls).toEqual(["open", "close"]);
    expect(rig.unknown()).toBe(true);
  });

  test("does not treat the requested model echoed by wait as the actual model", async () => {
    const rig = await fixture();
    rig.systemModel = "different-model";
    await rig.runtime.run(rig.turn);
    expect(rig.output.join(" ")).toContain(
      "Cursor reported a different model: different-model",
    );
    expect(rig.output.join(" ")).toContain(
      "actual model used by Cursor is unknown",
    );
    expect(rig.terminal).toEqual(["completed"]);
  });

  test("stops a blocked stream and waits once for its terminal result", async () => {
    const rig = await fixture();
    const streamGate = deferred();
    const waitGate = deferred();
    rig.beforeStream = () => streamGate.promise;
    rig.beforeWait = () => waitGate.promise;
    rig.onCancel = () => waitGate.resolve();
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    rig.runtime.interrupt(rig.turn, false);
    await running;
    streamGate.resolve();
    expect(rig.calls.filter((call) => call === "cancel")).toHaveLength(1);
    expect(rig.calls.filter((call) => call === "wait")).toHaveLength(1);
    expect(rig.terminal).toHaveLength(1);
    expect(rig.output.join(" ")).not.toContain("answer");
  });

  test("keeps a confirmed cancellation when the stream is still open", async () => {
    const rig = await fixture();
    const streamGate = deferred();
    const waited = deferred();
    rig.beforeStream = () => streamGate.promise;
    rig.beforeWait = async () => {
      waited.resolve();
    };

    rig.waitStatus = "cancelled";
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    await waited.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    rig.runtime.interrupt(rig.turn, false);
    await running;
    streamGate.resolve();
    expect(rig.terminal).toEqual(["interrupted"]);
    expect(rig.unknown()).toBe(false);
  });

  test("refuses to resume under another login before opening the agent", async () => {
    const rig = await fixture();
    await rig.store.bindCursor(
      "thread",
      { ...rig.identity, loginId: "old-login", agentId: "agent-1" },
      new AbortController().signal,
    );
    const record = rig.store.get("thread");
    if (!record) return expect.unreachable("thread missing");
    rig.turn.record = record;
    await rig.runtime.run(rig.turn);
    expect(rig.calls).toEqual([]);
    expect(rig.terminal).toEqual(["failed"]);
  });

  test("does not send when workspace instructions are a symbolic link", async () => {
    const rig = await fixture();
    const target = join(tmpdir(), `cursor-instructions-${crypto.randomUUID()}`);
    await writeFile(target, "outside workspace");
    dirs.push(target);
    await symlink(target, join(rig.turn.record.worktree, "AGENTS.md"));
    await rig.runtime.run(rig.turn);
    expect(rig.calls).toEqual(["open", "close"]);
    expect(rig.terminal).toEqual(["failed"]);
  });

  test("rejects a late app approval after the run is interrupted", async () => {
    const rig = await fixture();
    const streamGate = deferred();
    const waitGate = deferred();
    const asked = deferred();
    let reply!: (value: unknown) => void;
    rig.turn.ask = () => {
      asked.resolve();
      return new Promise((resolve) => {
        reply = resolve;
      });
    };

    rig.beforeStream = () => streamGate.promise;
    rig.beforeWait = () => waitGate.promise;
    rig.onCancel = () => waitGate.resolve();
    const running = rig.runtime.run(rig.turn);
    await rig.streaming.promise;
    const approval = rig.approval()?.local?.onToolApproval;
    if (!approval) return expect.unreachable("approval handler missing");

    const decision = approval(
      { kind: "read", path: "/outside/file" },
      { signal: new AbortController().signal },
    );
    await asked.promise;
    expect(
      await rig.runtime.steer(rig.turn, { text: "more", images: [] }),
    ).toBe("approvals_not_steerable");
    rig.runtime.interrupt(rig.turn, false);
    reply({ answers: { approval: { answers: ["Allow"] } } });
    expect((await decision).kind).toBe("rejected");
    await running;
    streamGate.resolve();
    expect(rig.calls.filter((call) => call === "cancel")).toHaveLength(1);
  });
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const deferredValue = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const sdkError = (name: string, code: string, status: number | null) =>
  Object.assign(new Error("secret prompt text"), {
    name,
    code,
    ...(status !== null && { status }),
  });

const fixture = async (withLink = false) => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-runtime-"));
  dirs.push(dir);
  const openedStore = await openThreadStore(join(dir, "threads.json"));
  if (openedStore.isErr()) return expect.unreachable("store failed");
  const store = openedStore.value;
  await store.register({
    threadId: "thread",
    model: "cursor-model",
    worktree: dir,
  });
  const record = store.get("thread");
  if (!record) return expect.unreachable("thread missing");
  const calls: string[] = [];
  const terminal: string[] = [];
  const output: string[] = [];
  const failureMessages: string[] = [];
  const diagnostics: string[] = [];
  const turnEvents: object[] = [];
  const usageTotals: number[] = [];
  let unknown = false;
  let stoppedLink = false;
  let approval: Pick<AgentOptions, "tools" | "local"> | undefined;
  let state = renderTurnStarted({
    threadId: "thread",
    turnId: "turn",
    cwd: dir,
    now: 1,
  }).state;
  const identity = { loginId: "login", userId: 42, teamId: 7 };
  const opened = deferred();
  const sending = deferred();
  const streaming = deferred();
  const rig = {
    calls,
    terminal,
    output,
    failureMessages,
    store,
    identity,
    opened,
    sending,
    streaming,
    beforeOpen: async () => {},
    beforeSend: async () => {},
    beforeStream: async () => {},
    beforeWait: async () => {},
    onCancel: (): void | Promise<void> => {},
    ownsAgent: async () => true,
    canResume: async () => true,
    confirmSideChat: async () => true,
    followupRun: undefined as Run | undefined,
    firstRun: undefined as Run | undefined,
    unsettled: false,
    waitStatus: "finished" as "finished" | "cancelled" | "error",
    waitErrorCode: undefined as string | undefined,
    waitThrows: null as Error | null,
    streamThrows: null as Error | null,
    silent: false,
    runState: null as CursorRunState | null,
    steer: undefined as
      | ((text: string) => Promise<SteerAckOutcome>)
      | undefined,
    systemModel: "",
    sendFails: false,
    sideChat: null as {
      instructions: string | null;
      reference: string | null;
    } | null,
    sentTexts: [] as string[],
    usage: undefined as TokenUsage | undefined,
  };
  const run = {
    id: "run",
    agentId: "agent-1",
    get steer() {
      return rig.steer;
    },
    stream: async function* () {
      streaming.resolve();
      await rig.beforeStream();
      // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports failure by throwing.
      if (rig.streamThrows) throw rig.streamThrows;
      if (rig.silent) return;
      if (rig.systemModel)
        yield {
          type: "system",
          agent_id: "agent-1",
          run_id: "run",
          model: { id: rig.systemModel },
        } as SDKMessage;
      yield {
        type: "assistant",
        agent_id: "agent-1",
        run_id: "run",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "answer" }],
        },
      } as SDKMessage;
    },
    wait: async () => {
      calls.push("wait");
      await rig.beforeWait();
      // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports failure by throwing.
      if (rig.waitThrows) throw rig.waitThrows;
      return {
        id: "run",
        status: rig.waitStatus,
        ...(rig.waitErrorCode !== undefined && {
          error: { message: "secret detail", code: rig.waitErrorCode },
        }),
        model: { id: "model" },
        usage: rig.usage,
      };
    },
    cancel: async () => {
      calls.push("cancel");
      await rig.onCancel();
    },
  } as unknown as Run;
  let sends = 0;
  const agent = {
    agentId: "agent-1",
    send: async (text: string) => {
      calls.push(`send:${store.get("thread")?.cursor?.agentId}`);
      sending.resolve();
      await rig.beforeSend();
      if (rig.sendFails)
        // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports send failure by throwing.
        throw new Error("synthetic");
      sends++;
      rig.sentTexts.push(text);
      return sends === 1
        ? (rig.firstRun ?? run)
        : (rig.followupRun ?? { ...run, id: `run-${sends}` });
    },
    close: () => {
      calls.push("close");
    },
  } as unknown as SDKAgent;
  const session = {
    forTurn: async () =>
      Result.ok({
        options: { apiKey: "synthetic", teamId: 7 },
        identity,
        catalog: Result.ok([{ id: "model", displayName: "Model" }]),
      }),
    withSession: async (operation: (context: unknown) => unknown) =>
      operation({
        api: {
          Cursor: {
            models: {
              list: async () => [{ id: "model", displayName: "Model" }],
            },
          },
        },
        options: { apiKey: "synthetic", teamId: 7 },
        identity,
      }),
  };
  const agents = {
    history: async () => Result.ok(Array.from({ length: sends })),
    ownsAgent: async () => Result.ok(await rig.ownsAgent()),
    canResume: async () => Result.ok(await rig.canResume()),
    hasRun: async () => Result.ok(true),
    runState: async () => {
      calls.push("runState");
      return Result.ok(rig.runState);
    },
    open: async (options: {
      approval: Pick<AgentOptions, "tools" | "local">;
    }) => {
      approval = options.approval;
      calls.push("open");
      opened.resolve();
      await rig.beforeOpen();
      return Result.ok(agent);
    },
    dispose: async () => Result.ok(),
  };
  const inner = {
    run: async () => {},
    recordOf: () => null,
    forgetThread: () => {},
    steer: async () => null,
    interrupt: () => {},
    closeAll: () => {},
  } as unknown as TurnRuntime<never>;
  const runtime = createCursorRuntime(inner, {
    session: session as never,
    agents: agents as never,
    store,
    sideChatOf: () => rig.sideChat,
    confirmSideChat: () => rig.confirmSideChat(),
    inspectTimeoutMs: 20,
    send: (message) => {
      const notification = message as {
        params: { tokenUsage: { total: { totalTokens: number } } };
      };
      usageTotals.push(notification.params.tokenUsage.total.totalTokens);
    },
    log: (entry) => {
      if (entry.event === "cursor_diagnostic") diagnostics.push(entry.kind);
      else turnEvents.push(entry);
    },
    ...(withLink && {
      links: {
        open: () => ({
          link: {
            server: { tools: [] },
            hasUnsettledWrite: () => rig.unsettled,
            archiveAfterTurn: () => {},
            stopWrites: () => {
              stoppedLink = true;
            },
            finishTurn: () => {},
          } as never,
          close: () => {},
        }),
        call: async () => "{}",
      },
    }),
  });
  const turn: RunningTurn<"CursorFailed"> = {
    threadId: "thread",
    turnId: "turn",
    record,
    model: "cursor-model",
    compaction: false,
    startedAtMs: 1,
    input: {
      text: "question",
      items: [],
      images: [],
      toolOutput: null,
      tabCandidates: [],
      permissionMode: "default",
      effort: null,
      startedBy: "app",
    },
    state: () => state,
    apply: (rendered) => {
      state = rendered.state;
      output.push(JSON.stringify(rendered.notifications));
    },
    finish: (outcome) => {
      terminal.push(outcome.status);
    },
    fail: (error) => {
      failureMessages.push(error.message);
      terminal.push("failed");
    },
    markOutcomeUnknown: () => {
      unknown = true;
    },
    isOpen: () => true,
    useLink: () => {},
    ask: async () => null,
  };
  return {
    ...rig,
    usageTotals,
    get usage() {
      return rig.usage;
    },
    set usage(value) {
      rig.usage = value;
    },
    diagnostics,
    turnEvents,
    runtime,
    sentTexts: rig.sentTexts,
    get sideChat() {
      return rig.sideChat;
    },
    set sideChat(value) {
      rig.sideChat = value;
    },
    get confirmSideChat() {
      return rig.confirmSideChat;
    },
    set confirmSideChat(value: () => Promise<boolean>) {
      rig.confirmSideChat = value;
    },
    turn,
    initialRun: () => run,
    linkStopped: () => stoppedLink,
    unknown: () => unknown,
    approval: () => approval,
    get beforeOpen() {
      return rig.beforeOpen;
    },
    set beforeOpen(value) {
      rig.beforeOpen = value;
    },
    get beforeSend() {
      return rig.beforeSend;
    },
    set beforeSend(value) {
      rig.beforeSend = value;
    },
    get beforeStream() {
      return rig.beforeStream;
    },
    set beforeStream(value) {
      rig.beforeStream = value;
    },
    get beforeWait() {
      return rig.beforeWait;
    },
    set beforeWait(value) {
      rig.beforeWait = value;
    },
    get onCancel() {
      return rig.onCancel;
    },
    set onCancel(value) {
      rig.onCancel = value;
    },
    get ownsAgent() {
      return rig.ownsAgent;
    },
    set ownsAgent(value) {
      rig.ownsAgent = value;
    },
    get canResume() {
      return rig.canResume;
    },
    set canResume(value) {
      rig.canResume = value;
    },
    get followupRun() {
      return rig.followupRun;
    },
    set followupRun(value) {
      rig.followupRun = value;
    },
    get firstRun() {
      return rig.firstRun;
    },
    set firstRun(value) {
      rig.firstRun = value;
    },
    get unsettled() {
      return rig.unsettled;
    },
    set unsettled(value) {
      rig.unsettled = value;
    },
    get waitStatus() {
      return rig.waitStatus;
    },
    set waitStatus(value) {
      rig.waitStatus = value;
    },
    get steer() {
      return rig.steer;
    },
    set steer(value) {
      rig.steer = value;
    },
    get systemModel() {
      return rig.systemModel;
    },
    set systemModel(value) {
      rig.systemModel = value;
    },
    get waitErrorCode() {
      return rig.waitErrorCode;
    },
    set waitErrorCode(value) {
      rig.waitErrorCode = value;
    },
    get waitThrows() {
      return rig.waitThrows;
    },
    set waitThrows(value) {
      rig.waitThrows = value;
    },
    get streamThrows() {
      return rig.streamThrows;
    },
    set streamThrows(value) {
      rig.streamThrows = value;
    },
    get silent() {
      return rig.silent;
    },
    set silent(value) {
      rig.silent = value;
    },
    get runState() {
      return rig.runState;
    },
    set runState(value) {
      rig.runState = value;
    },
    get sendFails() {
      return rig.sendFails;
    },
    set sendFails(value) {
      rig.sendFails = value;
    },
  };
};
