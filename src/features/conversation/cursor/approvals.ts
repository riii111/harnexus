import type {
  AgentOptions,
  ToolApprovalHandler,
  ToolApprovalRequest,
} from "@cursor/sdk";

import { isObject } from "../../../lib/object.ts";
import { ABORTED, waitForAbort } from "../../../lib/wait-for-abort.ts";
import { promptFor } from "../turn/permission.view.ts";
import type { RunningTurn } from "../turn/turn-runtime.ts";
import { answerValuesOf } from "../turn/user-input.view.ts";
import type { CursorDiagnostic } from "./diagnostics.ts";

export const cursorApprovals = <Tag extends string>({
  turn,
  mode,
  permissionMode,
  access = "read",
  signal,
  log = () => {},
}: {
  turn: Pick<RunningTurn<Tag>, "ask" | "isOpen" | "threadId" | "turnId">;
  mode: "plan" | "default";
  permissionMode: "default" | "auto";
  access?: "read" | "edit";
  signal: AbortSignal;
  log?: (kind: CursorDiagnostic) => void;
}): {
  mode: "plan" | "agent";
  tools: NonNullable<AgentOptions["tools"]>;
  local: Pick<
    NonNullable<AgentOptions["local"]>,
    "autoReview" | "onToolApproval" | "sandboxOptions"
  >;
} => {
  const onToolApproval: ToolApprovalHandler = async (request, context) => {
    const stopped = AbortSignal.any([signal, context.signal]);
    const input = approvalInput(request);
    if (
      input === null ||
      request.kind === "mcp" ||
      (mode === "plan" && request.kind !== "read") ||
      stopped.aborted ||
      !turn.isOpen()
    ) {
      log(approvalEvent(request, false));
      return rejected();
    }

    const approved = await askApproval(turn, request.kind, input, stopped);
    log(approvalEvent(request, approved));
    return approved ? { kind: "approved" } : rejected();
  };

  const edits = access === "edit" && mode !== "plan";
  const manual = permissionMode === "default";
  return {
    mode: mode === "plan" ? "plan" : "agent",
    tools: !edits
      ? [...READ_TOOLS]
      : manual
        ? // Cursor runs workspace edits without asking even in its ask-every-time mode, so manual approvals leave edits to shell commands, which are asked one by one.
          [...READ_TOOLS, ...SHELL_TOOLS, "delete"]
        : [...READ_TOOLS, "edit", ...SHELL_TOOLS, "delete"],
    local: {
      autoReview: permissionMode === "auto",
      onToolApproval,
      // A sandbox from ~/.cursor/sandbox.json switches Cursor to its allowlist mode, which runs what the sandbox permits without asking, so manual approvals turn it off.
      ...(edits && manual && { sandboxOptions: { enabled: false } }),
    },
  };
};

const READ_TOOLS: NonNullable<AgentOptions["tools"]> = [
  "read",
  "grep",
  "glob",
  "ls",
];

// The "shell" group also lets Cursor type into a running process, which is never asked, so an approved interpreter could run anything; only new commands are offered.
const SHELL_TOOLS: NonNullable<AgentOptions["tools"]> = ["shell_tool_call"];

const approvalEvent = (
  request: unknown,
  approved: boolean,
): CursorDiagnostic => {
  const raw = isObject(request) ? request.kind : null;
  const kind =
    raw === "read" ||
    raw === "write" ||
    raw === "delete" ||
    raw === "shell" ||
    raw === "mcp"
      ? raw
      : "unknown";
  return `approval_${kind}_${approved ? "approved" : "rejected"}`;
};

const approvalInput = (
  request: ToolApprovalRequest,
): Record<string, unknown> | null => {
  if (!isObject(request)) return null;
  switch (request.kind) {
    case "shell":
      return nonempty(request.command) && nonempty(request.workingDirectory)
        ? {
            command: request.command,
            workingDirectory: request.workingDirectory,
          }
        : null;
    case "write":
      return nonempty(request.path) &&
        typeof request.isNewFile === "boolean" &&
        typeof request.diff === "string" &&
        (request.isNewFile || request.diff.length > 0)
        ? {
            path: request.path,
            isNewFile: request.isNewFile,
            diff: request.diff,
          }
        : null;
    case "delete":
    case "read":
      return nonempty(request.path) ? { path: request.path } : null;
    case "mcp":
      return nonempty(request.serverName) &&
        nonempty(request.toolName) &&
        isObject(request.args)
        ? {
            serverName: request.serverName,
            toolName: request.toolName,
            args: request.args,
          }
        : null;
    default:
      return null;
  }
};

const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const rejected = () => ({
  kind: "rejected" as const,
  reason: "The operation was not approved in the app.",
});

const askApproval = async <Tag extends string>(
  turn: Pick<RunningTurn<Tag>, "ask" | "isOpen" | "threadId" | "turnId">,
  name: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
) => {
  if (signal.aborted || !turn.isOpen()) return false;
  const prompt = promptFor(
    {
      toolName: name,
      input,
      item: null,
      title: `Allow Cursor to use ${name}?`,
      reason: undefined,
      defaultToNo: false,
      suggestions: [],
      suppressAlwaysAllow: true,
    },
    {
      threadId: turn.threadId,
      turnId: turn.turnId,
      itemId: `${turn.turnId}-${crypto.randomUUID()}`,
      now: Date.now(),
    },
  );
  const answer = await waitForAbort(
    turn.ask(prompt.method, prompt.params, signal),
    signal,
  );
  const values = answerValuesOf(answer, "approval");
  return (
    answer !== ABORTED &&
    !signal.aborted &&
    turn.isOpen() &&
    values.length === 1 &&
    typeof values[0] === "string" &&
    prompt.decide(answer).behavior === "allow"
  );
};
