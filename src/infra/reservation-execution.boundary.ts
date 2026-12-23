import type { Database } from "bun:sqlite";

import { z } from "zod";

import { isObject } from "../lib/object.ts";
import { verifyReservationParent } from "./codex/reservation-parent.ts";
import type { ServerRequest } from "./codex/server-requests.ts";
import {
  admitVerifiedNotification,
  beginFencedReservationNotification,
  consumeVerifiedReservation,
} from "./reservation-host.boundary.ts";
import {
  findReservation,
  reservationNotificationStatus,
  settleReservationNotification,
} from "./reservation-store.ts";

const inputSchema = z.strictObject({
  reservationId: z.string().trim().min(1).max(256),
  revision: z.string().trim().min(1).max(256),
});
export const RESERVED_EXECUTION_ENABLED = false;
type Host = Parameters<typeof admitVerifiedNotification>[3];

export const notifyReservation = async (
  db: Database,
  input: unknown,
  host: Host,
  request: ServerRequest,
  executionEnabled: boolean,
) => {
  if (!executionEnabled) return { status: "unavailable" };
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { status: "unknown" };
  const { reservationId, revision } = parsed.data;
  const saved = findReservation(db, reservationId);
  if (!saved || saved.revision !== revision) return { status: "unknown" };
  const admitted = await admitVerifiedNotification(
    db,
    reservationId,
    revision,
    host,
  );
  if (!admitted.ok) return { status: admitted.reason };
  if (!(await verifyReservationParent(request, saved.parent))) {
    const attempt = reservationNotificationStatus(db, reservationId, revision);
    if (attempt?.outcome === "pending")
      settleReservationNotification(
        db,
        reservationId,
        revision,
        attempt.attempt,
        "not_sent",
      );
    return { status: "parent_unavailable" };
  }

  const prompt = `This is a scheduled reservation notification. Before doing any work, consume the reservation using harnexus autonomy reservation-consume with the following JSON on stdin: ${JSON.stringify(parsed.data)}. If it cannot be consumed, stop.`;
  const begun = await beginFencedReservationNotification(
    db,
    reservationId,
    revision,
    host,
    (guardWrite) =>
      request(
        "turn/start",
        {
          threadId: saved.parent,
          input: [{ type: "text", text: prompt, text_elements: [] }],
          turnTrigger: "scheduled_task",
        },
        { timeoutMs: 30_000, guardWrite },
      ),
  );
  if (!begun.ok) {
    const attempt = reservationNotificationStatus(db, reservationId, revision);
    if (attempt?.outcome === "pending")
      settleReservationNotification(
        db,
        reservationId,
        revision,
        attempt.attempt,
        "not_sent",
      );
    return { status: begun.reason };
  }

  const answer = await begun.value;
  const accepted =
    answer.isOk() &&
    isObject(answer.value) &&
    isObject(answer.value.turn) &&
    typeof answer.value.turn.id === "string" &&
    answer.value.turn.id !== "";
  const outcome = accepted ? "done" : begun.didWrite() ? "unknown" : "not_sent";
  const settled = settleReservationNotification(
    db,
    reservationId,
    revision,
    begun.attempt,
    outcome,
  );
  return { status: settled.ok ? outcome : "unknown" };
};

export const consumeReservationFromThread = async (
  db: Database,
  input: unknown,
  caller: string | undefined,
  host: Host,
  executionEnabled: boolean,
) => {
  if (!executionEnabled) return { status: "unavailable" };
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success || !caller) return { status: "unknown" };
  const result = await consumeVerifiedReservation(
    db,
    parsed.data.reservationId,
    parsed.data.revision,
    caller,
    host,
  );
  return result.ok
    ? { status: "consumed", generation: result.generation }
    : { status: result.reason };
};
