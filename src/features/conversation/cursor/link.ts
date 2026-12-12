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
]);
const AUTONOMY_TOOLS = [
  "autonomy_event",
  "autonomy_continue",
  "autonomy_delegate",
] as const;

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
  ) => Promise<boolean>;
}) => {
  let stopped = false;
  if (mode === "plan") link.stopWrites();
  const invoke = async (name: string, args: Record<string, SDKJsonValue>) => {
    if (stopped)
      return JSON.stringify({
        outcome: "not_sent",
        message: "The turn has ended.",
      });
    if (
      mode === "plan" &&
      (WRITE_TOOLS.has(name) || AUTONOMY_TOOLS.some((tool) => tool === name))
    )
      return JSON.stringify({
        outcome: "not_sent",
        message: "The operation is unavailable in plan mode.",
      });
    if (WRITE_TOOLS.has(name) && !(await approve(name, args)))
      return JSON.stringify({
        outcome: "not_sent",
        message: "The operation was not approved.",
      });
    if (stopped)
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
    const definition = link.server.tools.find((entry) => entry.name === name);
    if (definition === undefined) continue;
    tools[name] = {
      description: definition.description,
      inputSchema: z.toJSONSchema(z.object(definition.inputSchema)) as Record<
        string,
        SDKJsonValue
      >,
      execute: (args) => invoke(name, args),
    };
  }

  for (const name of AUTONOMY_TOOLS) {
    tools[name] = {
      description:
        "Use the existing autonomy grant and its fixed generation to deliver or delegate work.",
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
        required: ["generation", "eventId"],
        additionalProperties: false,
      },
      execute: (args) => invoke(name, args),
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
