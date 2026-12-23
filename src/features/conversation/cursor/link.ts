import type { SDKCustomTool, SDKJsonValue } from "@cursor/sdk";
import { z } from "zod";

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
  "autonomy_send",
  "autonomy_delegate",
]);
const AUTONOMY_TOOLS = {
  autonomy_send: {
    description:
      "Send to a directly delegated thread. A review return requires its registered reviewId and review. An unknown outcome must not be resent.",
    required: ["threadId", "prompt"],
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
  isOpen,
  turnSignal,
}: {
  threadId: string;
  mode: "plan" | "default";
  link: ReturnType<typeof createCodexLink>;
  call: (line: string) => Promise<string>;
  isOpen: () => boolean;
  turnSignal: AbortSignal;
}) => {
  let stopped = false;
  if (mode === "plan") link.stopWrites();
  const invoke = async (
    name: string,
    args: Record<string, SDKJsonValue>,
    signal?: AbortSignal,
  ) => {
    if (
      stopped ||
      signal?.aborted ||
      (WRITE_TOOLS.has(name) && (turnSignal.aborted || !isOpen()))
    )
      return JSON.stringify({
        outcome: "not_sent",
        message: "The turn has ended.",
      });
    if (
      name === "autonomy_send" &&
      Object.keys(args).some(
        (key) => !["threadId", "prompt", "reviewId", "review"].includes(key),
      )
    )
      return JSON.stringify({
        outcome: "invalid",
        message: "autonomy_send does not accept management fields",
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
          ...(name === "autonomy_delegate"
            ? {
                generation: { type: "string" },
                eventId: { type: "string" },
                threadId: { type: "string" },
                parentThreadId: { type: "string" },
                arguments: { type: "object", additionalProperties: true },
              }
            : {}),
          threadId: { type: "string" },
          prompt: { type: "string" },
          reviewId: { type: "string" },
          review: {
            type: "object",
            properties: {
              base: { type: "string", pattern: "^[0-9a-f]{40}$" },
              head: { type: "string", pattern: "^[0-9a-f]{40}$" },
              verdict: { type: "string", enum: ["lgtm", "changes", "pending"] },
              findingIds: { type: "array", items: { type: "string" } },
              evidence: { type: "string" },
            },
            required: ["base", "head", "verdict", "findingIds", "evidence"],
            additionalProperties: false,
          },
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
