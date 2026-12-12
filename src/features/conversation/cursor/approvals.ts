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

export const cursorApprovals = <Tag extends string>({
  turn,
  mode,
  permissionMode,
  cwd,
  signal,
}: {
  turn: Pick<RunningTurn<Tag>, "ask" | "isOpen" | "threadId" | "turnId">;
  mode: "plan" | "default";
  permissionMode: "default" | "auto";
  cwd: string;
  signal: AbortSignal;
}): {
  mode: "plan" | "agent";
  tools: NonNullable<AgentOptions["tools"]>;
  local: Pick<
    NonNullable<AgentOptions["local"]>,
    "autoReview" | "onToolApproval"
  > & {
    cwd: string;
    settingSources: NonNullable<
      NonNullable<AgentOptions["local"]>["settingSources"]
    >;
  };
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
      return rejected();
    }

    const prompt = promptFor(
      {
        toolName: request.kind,
        input,
        item: null,
        title: `Allow Cursor to use ${request.kind}?`,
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
      turn.ask(prompt.method, prompt.params, stopped),
      stopped,
    );
    const values = answerValuesOf(answer, "approval");
    return answer !== ABORTED &&
      !stopped.aborted &&
      turn.isOpen() &&
      values.length === 1 &&
      typeof values[0] === "string" &&
      prompt.decide(answer).behavior === "allow"
      ? { kind: "approved" }
      : rejected();
  };

  return {
    mode: mode === "plan" ? "plan" : "agent",
    // Organization settings can enable sandbox rules that bypass individual approvals, so side-effecting tools remain unavailable until that behavior is verified.
    tools: ["read", "grep", "glob", "ls"],
    local: {
      cwd,
      settingSources: ["team", "mdm"],
      autoReview: permissionMode === "auto",
      onToolApproval,
    },
  };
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

export const cursorLinkApproval =
  <Tag extends string>({
    turn,
    signal,
  }: {
    turn: Pick<RunningTurn<Tag>, "ask" | "isOpen" | "threadId" | "turnId">;
    signal: AbortSignal;
  }) =>
  async (
    name: string,
    args: Record<string, unknown>,
    toolSignal?: AbortSignal,
  ) => {
    const stopped =
      toolSignal === undefined ? signal : AbortSignal.any([signal, toolSignal]);
    if (stopped.aborted || !turn.isOpen()) return false;
    const prompt = promptFor(
      {
        toolName: name,
        input: args,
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
      turn.ask(prompt.method, prompt.params, stopped),
      stopped,
    );
    const values = answerValuesOf(answer, "approval");
    return (
      answer !== ABORTED &&
      !stopped.aborted &&
      turn.isOpen() &&
      values.length === 1 &&
      typeof values[0] === "string" &&
      prompt.decide(answer).behavior === "allow"
    );
  };
