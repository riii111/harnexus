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
  renderNotice,
  renderTurnStarted,
  renderUserInput,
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

      let user = false;
      let assistant = false;
      let incomplete = false;
      for (const event of events) {
        if (
          event.eventType !== "run_stream_event" ||
          !isObject(event.payload)
        ) {
          incomplete = true;
          continue;
        }

        const payload = event.payload;
        if (
          payload.schemaVersion !== 1 ||
          payload.agentId !== run.agentId ||
          payload.runId !== run.runId
        ) {
          incomplete = true;
          continue;
        }

        if (payload.type === "done" || payload.type === "result") continue;
        if (payload.type !== "sdk_message" || !isObject(payload.message)) {
          incomplete = true;
          continue;
        }

        const message = payload.message;
        if (message.type !== "user" && message.type !== "assistant") {
          if (message.type !== "system" && message.type !== "usage")
            incomplete = true;
          continue;
        }

        if (
          !isObject(message.message) ||
          message.message.role !== message.type ||
          !Array.isArray(message.message.content)
        ) {
          incomplete = true;
          continue;
        }

        const content = message.message.content;
        const texts = content.filter(
          (part: unknown) =>
            isObject(part) &&
            part.type === "text" &&
            typeof part.text === "string",
        );
        if (texts.length !== content.length) incomplete = true;
        const text = texts.map((part: { text: string }) => part.text).join("");
        if (message.type === "user") {
          user = true;
          collect(
            renderUserInput(
              state,
              [{ type: "text", text, text_elements: [] }],
              null,
              event.createdAt,
            ),
          );
        } else if (text) {
          assistant = true;
          collect(renderNotice(state, text, "commentary", event.createdAt));
        }
      }

      if (!assistant && run.result)
        collect(renderNotice(state, run.result, "final_answer", run.updatedAt));
      if (
        !user ||
        incomplete ||
        run.status === "queued" ||
        run.status === "running" ||
        run.status === "expired"
      ) {
        incompleteTurns++;
        collect(
          renderNotice(
            state,
            "Some Cursor history is unavailable or its outcome is unknown.",
            "commentary",
            run.updatedAt,
          ),
        );
      }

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
