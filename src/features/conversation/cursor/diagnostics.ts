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

export type CursorLogEvent = {
  event: "cursor_diagnostic";
  kind: CursorDiagnostic;
};
