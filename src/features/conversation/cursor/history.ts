import { Result } from "better-result";

import { ClaudeRecordUnreadable } from "../../../infra/claude/sdk.boundary.ts";
import type { createCursorAgents } from "../../../infra/cursor/agent.boundary.ts";
import type { cursorSession } from "../../../infra/cursor/session.ts";
import type { ThreadStore } from "../../../infra/thread-store.ts";
import type { CursorLogEvent } from "./diagnostics.ts";
import { cursorHistory } from "./history.view.ts";

export const readCursorHistory = async (
  threadId: string,
  store: ThreadStore,
  session: ReturnType<typeof cursorSession>,
  agents: ReturnType<typeof createCursorAgents>,
  log: (event: CursorLogEvent) => void = () => {},
) => {
  const thread = store.get(threadId);
  if (thread?.cursor === undefined) return Result.ok([]);
  const identity = await session.withSession(async (value) =>
    Result.ok(value.identity),
  );
  const prior = thread.cursor;
  if (
    identity.isErr() ||
    identity.value.loginId !== prior.loginId ||
    identity.value.userId !== prior.userId ||
    identity.value.teamId !== prior.teamId
  )
    return Result.err(
      new ClaudeRecordUnreadable({
        cause: null,
        message: "Cursor conversation ownership cannot be confirmed",
      }),
    );
  const loaded = await agents.history(prior.agentId, thread.worktree);
  if (loaded.isErr())
    return Result.err(
      new ClaudeRecordUnreadable({
        cause: null,
        message: "Cursor history is unavailable",
      }),
    );
  const rechecked = await session.withSession(async (value) =>
    Result.ok(value.identity),
  );
  const current = store.get(threadId);
  if (
    rechecked.isErr() ||
    rechecked.value.loginId !== prior.loginId ||
    rechecked.value.userId !== prior.userId ||
    rechecked.value.teamId !== prior.teamId ||
    current?.worktree !== thread.worktree ||
    current.cursor?.agentId !== prior.agentId ||
    current.cursor.loginId !== prior.loginId ||
    current.cursor.userId !== prior.userId ||
    current.cursor.teamId !== prior.teamId
  )
    return Result.err(
      new ClaudeRecordUnreadable({
        cause: null,
        message: "Cursor conversation ownership changed during the read",
      }),
    );
  const history = cursorHistory(loaded.value, {
    threadId,
    cwd: thread.worktree,
  });
  for (let i = 0; i < history.incomplete; i++)
    log({ event: "cursor_diagnostic", kind: "history_incomplete" });
  return Result.ok(history.turns);
};
