import type { SDKCustomTool, SDKJsonValue } from "@cursor/sdk";
import { z } from "zod";

import { ABORTED, waitForAbort } from "../../../lib/wait-for-abort.ts";
import type { createCodexLink } from "../../link/codex-link.ts";

const THREAD_TOOLS = [
  "list_projects",
  "create_thread",
  "send_message_to_thread",
  "read_thread",
  "wait_threads",
] as const;
const WRITE_TOOLS = new Set<string>([
  "create_thread",
  "send_message_to_thread",
]);
const AUTONOMY_TOOLS = {
  autonomy_event: {
    description:
      "Send a result or question to the directly delegated parent using the original generation and a stable eventId. An unknown outcome must not be resent.",
    required: ["generation", "eventId", "threadId", "prompt"],
  },
  autonomy_continue: {
    description:
      "Continue a directly delegated child using the original generation and a stable eventId. An unknown outcome must not be resent.",
    required: ["generation", "eventId", "threadId", "prompt"],
  },
  autonomy_delegate: {
    description:
      "Delegate a new child with create_thread arguments under the original generation and a stable eventId. An unknown outcome must not be resent.",
    required: ["generation", "eventId", "arguments"],
  },
} as const;

export const cursorLink = ({
  threadId,
  mode,
  link,
  call,
  approve,
}: {
  threadId: string;
  mode: "plan" | "default";
  link: ReturnType<typeof createCodexLink>;
  call: (line: string) => Promise<string>;
  approve: (
    name: string,
    args: Record<string, SDKJsonValue>,
    signal?: AbortSignal,
  ) => Promise<boolean>;
}) => {
  let stopped = false;
  if (mode === "plan") link.stopWrites();
  const invoke = async (
    name: string,
    args: Record<string, SDKJsonValue>,
    signal?: AbortSignal,
  ) => {
    if (stopped || signal?.aborted)
      return JSON.stringify({
        outcome: "not_sent",
        message: "The turn has ended.",
      });
    if (WRITE_TOOLS.has(name)) {
      const approval = approve(name, args, signal);
      const allowed =
        signal === undefined
          ? await approval
          : await waitForAbort(approval, signal);

      if (allowed === ABORTED || !allowed)
        return JSON.stringify({
          outcome: "not_sent",
          message: "The operation was not approved.",
        });
    }

    if (stopped || signal?.aborted)
      return JSON.stringify({
        outcome: "not_sent",
        message: "The turn has ended.",
      });
    return call(
      JSON.stringify({ version: 1, threadId, tool: name, arguments: args }),
    );
  };

  const tools: Record<string, SDKCustomTool> = {};
  for (const name of THREAD_TOOLS) {
    if (mode === "plan" && WRITE_TOOLS.has(name)) continue;
    const definition = link.server.tools.find((entry) => entry.name === name);
    if (definition === undefined) continue;
    tools[name] = {
      description: definition.description,
      inputSchema: z.toJSONSchema(z.object(definition.inputSchema)) as Record<
        string,
        SDKJsonValue
      >,
      execute: (args, context) => invoke(name, args, context.signal),
    };
  }

  for (const [name, spec] of Object.entries(AUTONOMY_TOOLS)) {
    if (mode === "plan") continue;
    tools[name] = {
      description: spec.description,
      inputSchema: {
        type: "object",
        properties: {
          generation: { type: "string" },
          eventId: { type: "string" },
          threadId: { type: "string" },
          parentThreadId: { type: "string" },
          prompt: { type: "string" },
          arguments: { type: "object", additionalProperties: true },
          model: { type: "string" },
          thinking: { type: "string" },
        },
        required: [...spec.required],
        additionalProperties: false,
      },
      execute: (args, context) => invoke(name, args, context.signal),
    };
  }

  tools.current_thread_id = {
    description: "Return the current thread ID for a local delegation command.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: () => (stopped ? "The turn has ended." : threadId),
  };

  return {
    tools,
    turnLink: {
      hasUnsettledWrite: link.hasUnsettledWrite,
      archiveAfterTurn: link.archiveAfterTurn,
      stopWrites: () => {
        stopped = true;
        link.stopWrites();
      },
      finishTurn: () => {
        stopped = true;
        link.finishTurn();
      },
    },
  };
};
