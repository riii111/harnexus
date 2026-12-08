import { z } from "zod";

import {
  type ResultOrigin,
  type ResultTurn,
  whileDelegated,
} from "../../infra/autonomy.boundary.ts";
import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { parseJson } from "../../lib/json.boundary.ts";
import { delegatedMessage, delegationFields } from "./delegations.ts";

const turns = z.object({
  data: z.array(
    z.object({
      id: z.string().min(1),
      status: z.string(),
      items: z.array(
        z.object({
          id: z.string(),
          type: z.string(),
          name: z.string().optional(),
          output: z.unknown().optional(),
        }),
      ),
    }),
  ),
});
const readState = z.object({
  readState: z.object({
    revision: z.string().min(1),
    firstUnread: z
      .discriminatedUnion("type", [
        z.object({ type: z.literal("turn"), turnId: z.string() }),
        z.object({ type: z.literal("threadStart") }),
      ])
      .nullable(),
  }),
});
const rpcTimeout = { timeoutMs: 1_000 };

export const unreadTurnLimit = 16;

const listTurns = async (
  request: ServerRequest,
  threadId: string,
  limit: number,
) => {
  const response = await request(
    "thread/turns/list",
    { threadId, limit, sortDirection: "desc", itemsView: "full" },
    rpcTimeout,
  );
  if (response.isErr()) return [];

  const parsed = turns.safeParse(response.value);
  return parsed.success ? parsed.data.data : [];
};

const turnInput = (turn: z.infer<typeof turns>["data"][number]) => {
  // Desktop can steer external inputs into an active turn without changing its id.
  const inputs = turn.items.filter(
    (item) => item.type === "userMessage" || item.type === "functionCallOutput",
  );
  const input = inputs.length === 1 ? inputs[0] : undefined;
  return input?.type === "functionCallOutput" ? input : undefined;
};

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

export const markDeliveredTurnRead = async (
  request: ServerRequest,
  path: string,
  event: ResultOrigin,
  turnId: string,
  markProjected?: (
    revision: string,
    firstUnreadTurnId: string,
    turn: ResultTurn,
  ) => boolean | undefined | Promise<boolean | undefined>,
) => {
  const source = event.sourceThreadId;
  const state = await request("thread/read", { threadId: source }, rpcTimeout);
  const snapshot = readState.safeParse(state.isOk() ? state.value : null);
  if (!snapshot.success) return false;

  const { firstUnread, revision } = snapshot.data.readState;
  if (firstUnread?.type !== "turn") return false;

  const history = await listTurns(
    request,
    source,
    firstUnread.turnId === turnId ? 1 : unreadTurnLimit,
  );
  const first = history.findIndex((entry) => entry.id === firstUnread.turnId);
  const input = history[0] && turnInput(history[0]);
  if (history[0]?.id !== turnId || first < 0 || !input) return false;

  // A read-state update clears the whole unread suffix, so every unread turn must come from this delegation.
  const origins: ResultOrigin[] = [];
  for (const entry of history.slice(0, first + 1)) {
    const origin = readResultOrigin(turnInput(entry));
    if (entry.status !== "completed" || !origin) return false;
    origins.push(origin);
  }

  if (!("value" in whileDelegated(path, event, () => true, origins)))
    return false;

  const projected = await markProjected?.(revision, firstUnread.turnId, {
    id: turnId,
    inputId: input.id,
  });
  if (projected !== undefined) return projected;

  const result = await request(
    "thread/readState/update",
    {
      threadId: source,
      expectedRevision: revision,
      operation: { type: "read" },
    },
    {
      ...rpcTimeout,
      guardWrite: (send) => "value" in whileDelegated(path, event, send),
    },
  );
  return result.isOk();
};
