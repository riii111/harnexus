import { z } from "zod";

import {
  type ResultSource,
  type ResultTurn,
  withAcknowledgedResult,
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

const latestTurn = async (request: ServerRequest, threadId: string) => {
  const response = await request(
    "thread/turns/list",
    { threadId, limit: 1, sortDirection: "desc", itemsView: "full" },
    rpcTimeout,
  );
  if (response.isErr()) return undefined;

  const parsed = turns.safeParse(response.value);
  if (!parsed.success) return undefined;

  const latest = parsed.data.data.at(0);
  if (!latest) return undefined;

  // Desktop represents external inputs as function call outputs. More can
  // join the same active native turn without changing its id.
  const inputs = latest.items.filter(
    (item) => item.type === "userMessage" || item.type === "functionCallOutput",
  );
  const input = inputs.length === 1 ? inputs[0] : undefined;
  const inputId =
    input?.type === "functionCallOutput" &&
    (input.name === "create_thread" || input.name === "send_message_to_thread")
      ? input.id
      : undefined;
  return { id: latest.id, status: latest.status, inputId, input };
};

const originContext = z.object({
  threadId: z.string().min(1),
  generation: z.string().min(1),
  sourceThreadId: z.string().min(1),
  eventId: z.string().min(1),
});

export const readResultOrigin = (
  item: unknown,
): ResultSource["origin"] | undefined => {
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

export const captureResultTurn = async (
  request: ServerRequest,
  source: string,
): Promise<ResultSource | undefined> => {
  const latest = await latestTurn(request, source);
  if (latest?.status !== "inProgress" || latest.inputId === undefined)
    return undefined;

  const origin = readResultOrigin(latest.input);
  return origin && { id: latest.id, inputId: latest.inputId, origin };
};

const skipped = (reason: string) => ({
  outcome: "done" as const,
  markedRead: false,
  reason,
});

export const acknowledgeResult = async (
  request: ServerRequest,
  path: string,
  receiver: string,
  data: unknown,
  markProjected?: (
    source: string,
    revision: string,
    turn: ResultTurn,
  ) => boolean | undefined | Promise<boolean | undefined>,
) => {
  const accepted = withAcknowledgedResult(
    path,
    receiver,
    data,
    (source, turn) => ({
      source,
      turn,
    }),
  );
  if (!("value" in accepted)) return accepted;

  const { source, turn } = accepted.value;
  // The receiver can accept before the sender's terminal message. Wait only
  // for this exact turn, and never refresh a CAS after issuing the update.
  const deadline = Date.now() + 8_000;
  for (;;) {
    const state = await request(
      "thread/read",
      { threadId: source },
      rpcTimeout,
    );
    if (state.isErr()) return skipped("read state unavailable");

    const snapshot = readState.safeParse(state.value);
    const latest = await latestTurn(request, source);
    if (latest?.id !== turn.id || latest.inputId !== turn.inputId)
      return skipped("another turn or input is present");
    if (!snapshot.success) return skipped("read state unavailable");

    const { firstUnread, revision } = snapshot.data.readState;
    if (firstUnread?.type === "threadStart")
      return skipped("the thread was explicitly marked unread");
    if (latest?.status === "inProgress") {
      if (Date.now() >= deadline)
        return skipped("result turn did not complete within the wait");
      await Bun.sleep(250);
      continue;
    }

    // The native update clears the whole unread position, not a particular
    // turn. Require this completed turn to be both earliest unread and latest.
    if (latest?.status !== "completed" || firstUnread?.turnId !== turn.id)
      return skipped("the result is not the only unread turn");

    const projected = await markProjected?.(source, revision, turn);
    if (projected !== undefined)
      return projected
        ? { outcome: "done" as const, markedRead: true }
        : skipped("projected read state or delegation changed");

    const result = await request(
      "thread/readState/update",
      {
        threadId: source,
        expectedRevision: revision,
        operation: { type: "read" },
      },
      {
        ...rpcTimeout,
        guardWrite: (send) =>
          "value" in withAcknowledgedResult(path, receiver, data, send),
      },
    );
    if (result.isErr())
      return {
        outcome:
          result.error._tag === "ServerRequestUnanswered" ? "unknown" : "done",
        markedRead: false,
        reason: result.error.message,
      };

    const updated = readState.safeParse(result.value);
    return updated.success && updated.data.readState.firstUnread === null
      ? { outcome: "done" as const, markedRead: true }
      : { outcome: "unknown" as const, markedRead: false };
  }
};
