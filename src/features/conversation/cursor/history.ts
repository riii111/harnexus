import { Result } from "better-result";

import { ClaudeRecordUnreadable } from "../../../infra/claude/sdk.boundary.ts";
import type { createCursorAgents } from "../../../infra/cursor/agent.boundary.ts";
import { sameCursorIdentity } from "../../../infra/cursor/identity.ts";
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
  if (identity.isErr() || !sameCursorIdentity(identity.value, prior))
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
    !sameCursorIdentity(rechecked.value, prior) ||
    current?.worktree !== thread.worktree ||
    current.cursor?.agentId !== prior.agentId ||
    !sameCursorIdentity(current.cursor, prior)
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
