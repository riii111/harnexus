import type { LocalAgentRunStatus } from "@cursor/sdk";

import type { CursorErrorName } from "../../../infra/cursor/sdk.boundary.ts";

export type CursorDiagnostic =
  | "steer_delivered"
  | "steer_queued"
  | "steer_followup"
  | "steer_unconfirmed"
  | `approval_${"read" | "write" | "delete" | "shell" | "mcp" | "unknown"}_${"approved" | "rejected"}`
  | "recovery_started"
  | "recovery_unconfirmed"
  | "stop_requested"
  | "unknown_stream_item"
  | "history_incomplete";

export type CursorLogEvent =
  | {
      event: "cursor_diagnostic";
      kind: CursorDiagnostic;
    }
  | CursorTurnEvent;

// How far a Cursor turn got: the model was chosen, Cursor accepted the message, the run produced its first event, and the run's result arrived.
export type CursorStage =
  | "preparing"
  | "model_selected"
  | "sent"
  | "started"
  | "result_received";

// queued: the run never left the queue; not_started: it ended without starting, so nothing ran; failed: it ended in a known failure; unknown: it may have run.
export type CursorOutcome = "queued" | "not_started" | "failed" | "unknown";

export type CursorTurnEvent =
  | {
      event: "cursor_turn";
      step: Exclude<CursorStage, "preparing">;
    }
  | {
      event: "cursor_turn";
      step: "failed";
      stage: CursorStage;
      outcome: CursorOutcome;
      runStatus: LocalAgentRunStatus | null;
      error: CursorErrorName | null;
      code: string | null;
      httpStatus: number | null;
    };
