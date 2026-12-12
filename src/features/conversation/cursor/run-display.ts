import type { RunResult, SDKMessage, TokenUsage } from "@cursor/sdk";

import type { RunningTurn } from "../turn/turn-runtime.ts";
import {
  finishTextDelta,
  renderNotice,
  renderTextDelta,
  renderToolProgress,
} from "../turn/turn.view.ts";
import type { CursorLogEvent } from "./diagnostics.ts";

export const createRunDisplay = <Tag extends string>(
  turn: Pick<RunningTurn<Tag>, "state" | "apply">,
  selectedModel: string,
  now: () => number,
  log: (event: CursorLogEvent) => void,
) => {
  let thinkingShown = false;
  let hasPendingText = false;
  let reportedModel: string | undefined;
  let usage: TokenUsage | undefined;

  const notice = (
    text: string,
    phase: "commentary" | "final_answer" = "commentary",
  ) => turn.apply(renderNotice(turn.state(), text, phase, now()));

  const show = (message: SDKMessage) => {
    switch (message.type) {
      case "system":
        if (typeof message.model?.id === "string")
          reportedModel = message.model.id;
        return;
      case "assistant": {
        const text = message.message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
        if (text) {
          hasPendingText = true;
          turn.apply(renderTextDelta(turn.state(), text, now()));
        }

        return;
      }

      case "thinking":
        if (!thinkingShown) {
          thinkingShown = true;
          notice("Thinking…");
        }

        return;
      case "summary":
        notice(`Context summary: ${message.status}`);
        return;
      case "tool_call":
        if (
          !/^[\w.-]{1,80}$/.test(message.name) ||
          typeof message.call_id !== "string" ||
          message.call_id === "" ||
          (message.status !== "running" &&
            message.status !== "completed" &&
            message.status !== "error")
        )
          break;
        if (hasPendingText) {
          turn.apply(finishTextDelta(turn.state(), "commentary", now()));
          hasPendingText = false;
        }

        turn.apply(
          renderToolProgress(
            turn.state(),
            {
              id: message.call_id,
              name: message.name,
              status: message.status,
            },
            now(),
          ),
        );
        return;
      case "usage":
        usage = message.usage;
        return;
      case "user":
      case "status":
      case "request":
      case "task":
        return;
    }

    log({ event: "cursor_diagnostic", kind: "unknown_stream_item" });
  };

  const finish = (result: RunResult, phase: "commentary" | "final_answer") => {
    if (hasPendingText) turn.apply(finishTextDelta(turn.state(), phase, now()));
    else if (result.result) notice(result.result, phase);
    if (
      reportedModel &&
      !["auto", "auto-smart"].includes(selectedModel) &&
      reportedModel !== selectedModel
    ) {
      notice(`Cursor reported a different model: ${reportedModel}`);
    }

    notice("The actual model used by Cursor is unknown.");
    return result.usage ?? usage;
  };

  return { show, finish };
};
