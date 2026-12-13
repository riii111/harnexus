import { Result } from "better-result";

import { ClaudeRecordUnreadable } from "../../../infra/claude/sdk.boundary.ts";
import type { createCursorAgents } from "../../../infra/cursor/agent.boundary.ts";
import {
  sameCursorIdentity,
  type CursorIdentity,
} from "../../../infra/cursor/identity.ts";
import type { cursorSession } from "../../../infra/cursor/session.ts";
import type { ThreadStore } from "../../../infra/thread-store.ts";
import type { LiveTurn } from "../history/history.view.ts";
import { isCursorModel } from "../model-target.ts";
import type { Thread } from "../thread-request.ts";

export type CursorSideChatPoint = {
  threadId: string;
  cwd: string;
  model: string;
  identity: CursorIdentity;
  agentId: string | null;
  runIds: string[];
};

export const createCursorSideChatHistory = ({
  store,
  session,
  agents,
  threadOf,
  liveTurnOf,
}: {
  store: ThreadStore;
  session: ReturnType<typeof cursorSession>;
  agents: ReturnType<typeof createCursorAgents>;
  threadOf: (threadId: string) => Thread | undefined;
  liveTurnOf: (threadId: string) => LiveTurn | null;
}) => {
  const read = async (threadId: string, expected?: CursorSideChatPoint) => {
    const thread = threadOf(threadId);
    const record = store.get(threadId);
    if (
      thread === undefined ||
      !isCursorModel(thread.model) ||
      (record && record.worktree !== thread.cwd) ||
      (record?.cursor === undefined &&
        record?.runState !== undefined &&
        record.runState !== "idle")
    )
      return Result.err(unreadable());
    const initial = await session.withSession(async ({ identity }) =>
      Result.ok(identity),
    );
    if (initial.isErr()) return Result.err(unreadable());
    const link = record?.cursor;
    if (
      (link !== undefined && !sameCursorIdentity(initial.value, link)) ||
      (expected !== undefined &&
        (thread.cwd !== expected.cwd ||
          !sameCursorIdentity(initial.value, expected.identity) ||
          (expected.agentId !== null && link?.agentId !== expected.agentId)))
    )
      return Result.err(unreadable());
    if (expected?.agentId === null && link !== undefined) {
      const owned = await agents.ownsAgent(link.agentId, thread.cwd);
      if (owned.isErr() || !owned.value) return Result.err(unreadable());
    }

    const entries =
      link === undefined || expected?.agentId === null
        ? Result.ok([])
        : await agents.history(link.agentId, thread.cwd, "runs");
    if (entries.isErr()) return Result.err(unreadable());
    const final = await session.withSession(async ({ identity }) =>
      Result.ok(identity),
    );
    const current = store.get(threadId);
    const currentThread = threadOf(threadId);
    if (
      final.isErr() ||
      !sameCursorIdentity(initial.value, final.value) ||
      currentThread?.cwd !== thread.cwd ||
      !isCursorModel(currentThread.model) ||
      (current?.cursor?.agentId ?? null) !== (link?.agentId ?? null) ||
      (link !== undefined &&
        (current?.cursor === undefined ||
          !sameCursorIdentity(link, current.cursor))) ||
      (current !== undefined && current.worktree !== thread.cwd)
    )
      return Result.err(unreadable());
    return Result.ok({
      thread,
      identity: initial.value,
      agentId: link?.agentId ?? null,
      entries: entries.value,
    });
  };

  const capture = async (threadId: string) => {
    const live = liveTurnOf(threadId);
    if (live !== null && live.record === null) return Result.err(unreadable());
    const result = await read(threadId);
    if (result.isErr()) return Result.err(result.error);
    const { thread, identity, agentId, entries } = result.value;
    return Result.ok<CursorSideChatPoint>({
      threadId,
      cwd: thread.cwd,
      model: thread.model,
      identity,
      agentId,
      runIds: entries
        .filter(
          ({ run }) => run.status === "finished" && run.runId !== live?.record,
        )
        .sort((a, b) => a.run.turnNumber - b.run.turnNumber)
        .map(({ run }) => run.runId),
    });
  };

  const answers = async (point: CursorSideChatPoint) => {
    if (
      new Set(point.runIds).size !== point.runIds.length ||
      (point.agentId === null && point.runIds.length > 0)
    )
      return Result.err(unreadable());
    const result = await read(point.threadId, point);
    if (result.isErr()) return result;
    const byId = new Map(
      result.value.entries.map(({ run }) => [run.runId, run]),
    );
    const answers: string[] = [];
    for (const id of point.runIds) {
      const run = byId.get(id);
      if (run?.status !== "finished" || typeof run.result !== "string")
        return Result.err(unreadable());
      answers.push(run.result);
    }

    return Result.ok(answers);
  };

  const hasRuns = async (threadId: string) => {
    const result = await read(threadId);
    return result.isErr() ? result : Result.ok(result.value.entries.length > 0);
  };

  return { capture, answers, hasRuns };
};

const unreadable = () =>
  new ClaudeRecordUnreadable({
    cause: null,
    message: "Cursor side chat history cannot be confirmed",
  });
