import { z } from "zod";

import {
  type ResultTurn,
  withAcknowledgedResult,
} from "../../infra/autonomy.boundary.ts";
import type { ServerRequest } from "../../infra/codex/server-requests.ts";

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

  const inputs = latest.items
    // Desktop represents delegated inputs as function call outputs. A new
    // delegated message can join an active native turn without changing its id.
    .filter(
      (item) =>
        item.type === "userMessage" ||
        (item.type === "functionCallOutput" &&
          (item.name === "create_thread" ||
            item.name === "send_message_to_thread")),
    )
    .map((item) => item.id);
  return {
    id: latest.id,
    status: latest.status,
    inputs,
    manualInput: latest.items.some((item) => item.type === "userMessage"),
  };
};

export const captureResultTurn = async (
  request: ServerRequest,
  source: string,
): Promise<ResultTurn | undefined> => {
  const latest = await latestTurn(request, source);
  if (
    latest?.status !== "inProgress" ||
    latest.manualInput ||
    latest.inputs.length === 0
  )
    return undefined;
  return { id: latest.id, inputs: latest.inputs };
};

const sameTurn = (actual: ResultTurn | undefined, expected: ResultTurn) =>
  actual?.id === expected.id &&
  actual.inputs.length === expected.inputs.length &&
  actual.inputs.every((input, i) => input === expected.inputs[i]);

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
    if (!sameTurn(latest, turn))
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
