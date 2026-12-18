import { z } from "zod";

import type { ResultOrigin } from "../../infra/autonomy.boundary.ts";
import { parseJson } from "../../lib/json.boundary.ts";
import { delegatedMessage, delegationFields } from "./delegations.ts";

export const unreadTurnLimit = 16;

const originContext = z.object({
  threadId: z.string().min(1),
  generation: z.string().min(1),
  sourceThreadId: z.string().min(1),
  eventId: z.string().min(1),
});

export const readResultOrigin = (item: unknown): ResultOrigin | undefined => {
  const message = delegatedMessage({ toolOutput: item });
  if (!message?.sourceThreadId) return undefined;

  const input =
    delegationFields(message.text).input ||
    delegationFields(message.text, "prompt").input;
  const [header = "", ...lines] = input.trim().split("\n");
  const kind =
    message.tool === "create_thread" &&
    header.startsWith("[harnexus-delegation:")
      ? "delegate"
      : message.tool === "send_message_to_thread" &&
          header.startsWith("Autonomous assignment within the existing grant,")
        ? "continue"
        : message.tool === "send_message_to_thread" &&
            header.startsWith("Autonomy event.")
          ? "event"
          : undefined;
  if (kind === undefined) return undefined;

  const envelope = originContext.safeParse(
    parseJson(lines.at(-1) ?? "").unwrapOr(null),
  );
  if (
    !envelope.success ||
    envelope.data.sourceThreadId !== message.sourceThreadId
  )
    return undefined;

  return { kind, ...envelope.data };
};
