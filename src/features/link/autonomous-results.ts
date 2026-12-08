import { z } from "zod";

import {
  completionDeliveryPending,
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
  const [latest] = await listTurns(request, source, 1);
  if (latest?.status !== "inProgress") return undefined;

  const input = turnInput(latest);
  const origin = readResultOrigin(input);
  return input && origin && { id: latest.id, inputId: input.id, origin };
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
    firstUnreadTurnId: string,
  ) => boolean | undefined | Promise<boolean | undefined>,
) => {
  const deadline = Date.now() + 8_000;
  const findCompletion = () =>
    withAcknowledgedResult(path, receiver, data, (source, turn) => ({
      source,
      turn,
    }));
  let accepted = findCompletion();

  // The receiver can handle the result before the tool receipt settles or
  // the child finishes its turn. Wait only for this exact receipt and turn.
  while (
    !("value" in accepted) &&
    accepted.message === completionDeliveryPending
  ) {
    if (Date.now() >= deadline) return skipped(completionDeliveryPending);
    await Bun.sleep(250);
    accepted = findCompletion();
  }

  if (!("value" in accepted)) return accepted;

  const { source, turn } = accepted.value;
  for (;;) {
    const state = await request(
      "thread/read",
      { threadId: source },
      rpcTimeout,
    );
    if (state.isErr()) return skipped("read state unavailable");

    const snapshot = readState.safeParse(state.value);
    if (!snapshot.success) return skipped("read state unavailable");

    const { firstUnread, revision } = snapshot.data.readState;
    if (firstUnread?.type === "threadStart")
      return skipped("the thread was explicitly marked unread");

    const needsHistory =
      firstUnread?.type === "turn" && firstUnread.turnId !== turn.id;
    const history = await listTurns(
      request,
      source,
      needsHistory ? unreadTurnLimit : 1,
    );
    const [latest] = history;
    if (latest?.id !== turn.id || turnInput(latest)?.id !== turn.inputId)
      return skipped("another turn or input is present");
    if (latest?.status === "inProgress") {
      if (Date.now() >= deadline)
        return skipped("result turn did not complete within the wait");
      await Bun.sleep(250);
      continue;
    }

    if (latest.status !== "completed" || firstUnread?.type !== "turn")
      return skipped("no completed unread result");

    // Read-state updates clear the entire unread suffix. Prove any earlier
    // unread turns belong to this one delegation before clearing the result.
    const older: ResultSource["origin"][] = [];
    if (needsHistory) {
      const first = history.findIndex(
        (entry) => entry.id === firstUnread.turnId,
      );
      if (first < 1) return skipped("the full unread history is unavailable");

      for (const entry of history.slice(1, first + 1)) {
        const origin = readResultOrigin(turnInput(entry));
        if (entry.status !== "completed" || !origin)
          return skipped("an earlier unread turn is not a managed completion");
        older.push(origin);
      }

      const checked = withAcknowledgedResult(
        path,
        receiver,
        data,
        () => true,
        older,
      );
      if (!("value" in checked))
        return skipped("an earlier unread turn is not from this delegation");
    }

    const projected = await markProjected?.(
      source,
      revision,
      turn,
      firstUnread.turnId,
    );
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
