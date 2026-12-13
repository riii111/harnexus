import type {
  LocalAgentRunDocument,
  LocalAgentRunEventDocument,
} from "@cursor/sdk";

import { isObject } from "../../../lib/object.ts";
import {
  historyTurnId,
  noteItems,
  type HistoryItem,
  type HistoryTurn,
} from "../history/history.view.ts";
import {
  closeTurnUnchecked,
  finishTextDelta,
  renderNotice,
  renderTextDelta,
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

      let pendingText = false;
      const finishText = (phase: "commentary" | "final_answer", at: number) => {
        if (!pendingText) return;
        collect(finishTextDelta(state, phase, at));
        pendingText = false;
      };

      for (const event of events) {
        if (
          event.runId !== run.runId ||
          event.eventType !== "run_stream_event" ||
          !isObject(event.payload)
        ) {
          finishText("commentary", event.createdAt);
          continue;
        }

        const payload = event.payload;
        if (
          payload.schemaVersion !== 1 ||
          payload.agentId !== run.agentId ||
          payload.runId !== run.runId
        ) {
          finishText("commentary", event.createdAt);
          continue;
        }

        if (payload.type === "done" || payload.type === "result") continue;
        if (payload.type !== "sdk_message" || !isObject(payload.message)) {
          finishText("commentary", event.createdAt);
          continue;
        }

        const message = payload.message;
        if (message.agent_id !== run.agentId || message.run_id !== run.runId) {
          finishText("commentary", event.createdAt);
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
            finishText("commentary", event.createdAt);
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
          if (
            message.type === "user" ||
            ![
              "system",
              "usage",
              "thinking",
              "status",
              "request",
              "task",
              "summary",
            ].includes(String(message.type))
          )
            finishText("commentary", event.createdAt);
          continue;
        }

        if (
          !isObject(message.message) ||
          message.message.role !== message.type ||
          !Array.isArray(message.message.content)
        ) {
          finishText("commentary", event.createdAt);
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
          finishText("commentary", event.createdAt);
          continue;
        }

        const texts = content.filter(
          (part: unknown) =>
            isObject(part) &&
            part.type === "text" &&
            typeof part.text === "string",
        );
        const text = texts.map((part: { text: string }) => part.text).join("");
        if (text) {
          pendingText = true;
          collect(renderTextDelta(state, text, event.createdAt));
        }
      }

      const phase = run.status === "finished" ? "final_answer" : "commentary";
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
                message: "Cursor run outcome is unavailable.",
              };
      const closed = closeTurnUnchecked(state, outcome, run.updatedAt);
      noteItems(items, closed.notifications);
      return { turn: closed.turn, items: [...items.values()] };
    });
  return { turns, incomplete: incompleteTurns };
};
