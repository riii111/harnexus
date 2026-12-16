import type {
  LocalAgentRunDocument,
  LocalAgentRunEventDocument,
  LocalAgentRunStatus,
} from "@cursor/sdk";

import { leadingErrorCode } from "../../../lib/error-code.ts";
import { isObject } from "../../../lib/object.ts";
import {
  historyTurnId,
  noteItems,
  type HistoryItem,
  type HistoryTurn,
} from "../history/history.view.ts";
import {
  closeTurnUnchecked,
  renderNotice,
  renderToolProgress,
  renderTurnStarted,
  type Rendered,
} from "../turn/turn.view.ts";

export const cursorHistory = (
  entries: readonly {
    run: LocalAgentRunDocument;
    events: readonly LocalAgentRunEventDocument[];
  }[],
  thread: { threadId: string; cwd: string },
): { turns: HistoryTurn[]; incomplete: number } => {
  let incompleteTurns = 0;
  const turns = [...entries]
    .sort((a, b) => a.run.turnNumber - b.run.turnNumber)
    .map(({ run, events }) => {
      const id = historyTurnId(run.runId);
      const started = renderTurnStarted({
        ...thread,
        turnId: id,
        now: run.createdAt,
      });
      let state = started.state;
      const items = new Map<string, HistoryItem>();
      const collect = (rendered: Rendered) => {
        state = rendered.state;
        noteItems(items, rendered.notifications);
      };

      let pendingText = "";
      let damaged = false;
      const finishText = (phase: "commentary" | "final_answer", at: number) => {
        if (pendingText) collect(renderNotice(state, pendingText, phase, at));
        pendingText = "";
        damaged = false;
      };

      for (const event of events) {
        if (
          event.runId !== run.runId ||
          event.eventType !== "run_stream_event" ||
          !isObject(event.payload)
        ) {
          damaged = true;
          continue;
        }

        const payload = event.payload;
        if (
          payload.schemaVersion !== 1 ||
          payload.agentId !== run.agentId ||
          payload.runId !== run.runId
        ) {
          damaged = true;
          continue;
        }

        if (payload.type === "done" || payload.type === "result") continue;
        if (payload.type !== "sdk_message" || !isObject(payload.message)) {
          damaged = true;
          continue;
        }

        const message = payload.message;
        if (message.agent_id !== run.agentId || message.run_id !== run.runId) {
          damaged = true;
          continue;
        }

        if (message.type === "tool_call") {
          if (
            typeof message.name !== "string" ||
            !/^[\w.-]{1,80}$/.test(message.name) ||
            typeof message.call_id !== "string" ||
            message.call_id === "" ||
            (message.status !== "running" &&
              message.status !== "completed" &&
              message.status !== "error")
          ) {
            damaged = true;
            continue;
          }

          finishText("commentary", event.createdAt);
          collect(
            renderToolProgress(
              state,
              {
                id: message.call_id,
                name: message.name,
                status: message.status,
              },
              event.createdAt,
            ),
          );
          continue;
        }

        if (message.type !== "assistant") {
          if (message.type === "user") {
            if (
              !isObject(message.message) ||
              message.message.role !== "user" ||
              !Array.isArray(message.message.content) ||
              message.message.content.some(
                (part: unknown) =>
                  !isObject(part) ||
                  part.type !== "text" ||
                  typeof part.text !== "string",
              )
            )
              damaged = true;
            else finishText("commentary", event.createdAt);
          } else if (
            typeof message.type !== "string" ||
            ![
              "system",
              "usage",
              "thinking",
              "status",
              "request",
              "task",
              "summary",
            ].includes(message.type)
          )
            damaged = true;
          continue;
        }

        if (
          !isObject(message.message) ||
          message.message.role !== message.type ||
          !Array.isArray(message.message.content)
        ) {
          damaged = true;
          continue;
        }

        const content = message.message.content;
        if (
          content.some(
            (part: unknown) =>
              !isObject(part) ||
              (part.type !== "tool_use" &&
                (part.type !== "text" || typeof part.text !== "string")),
          )
        ) {
          damaged = true;
          continue;
        }

        const texts = content.filter(
          (part: unknown) =>
            isObject(part) &&
            part.type === "text" &&
            typeof part.text === "string",
        );
        const text = texts.map((part: { text: string }) => part.text).join("");
        pendingText += text;
      }

      const phase = run.status === "finished" ? "final_answer" : "commentary";
      if (damaged && run.status === "finished" && run.result)
        pendingText = run.result;
      if (pendingText) finishText(phase, run.updatedAt);
      else if (run.result)
        collect(renderNotice(state, run.result, phase, run.updatedAt));
      // The public user event has no identity proving it is the original input rather than injected context.
      incompleteTurns++;
      collect(
        renderNotice(
          state,
          "Cursor input is unavailable; some history or its outcome may also be unavailable.",
          "commentary",
          run.updatedAt,
        ),
      );

      const outcome =
        run.status === "finished"
          ? { status: "completed" as const }
          : run.status === "cancelled"
            ? { status: "interrupted" as const }
            : {
                status: "failed" as const,
                message: unfinishedMessage(
                  run.status,
                  run.startedAt != null || events.length > 0,
                  leadingErrorCode(run.error),
                ),
              };
      const closed = closeTurnUnchecked(state, outcome, run.updatedAt);
      noteItems(items, closed.notifications);
      return { turn: closed.turn, items: [...items.values()] };
    });
  return { turns, incomplete: incompleteTurns };
};

// A run that never started ran nothing, so it can be sent again; one that started may have changed files before it stopped.
const unfinishedMessage = (
  status: LocalAgentRunStatus,
  started: boolean,
  code: string | null,
) => {
  const message =
    !started && status === "queued"
      ? "The Cursor run was still waiting to start; check its outcome before sending it again."
      : !started &&
          (status === "cancelled" || status === "error" || status === "expired")
        ? "The Cursor run ended before it started, so nothing ran."
        : status === "error"
          ? "The Cursor run failed after it started; some changes may already have been applied."
          : status === "expired"
            ? "The Cursor run expired after it started; some changes may already have been applied."
            : "The Cursor run did not report a result; some changes may already have been applied.";
  return code === null ? message : `${message} Cursor reported ${code}.`;
};
