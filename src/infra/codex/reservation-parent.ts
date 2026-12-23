import { isAbsolute } from "node:path";

import { isObject } from "../../lib/object.ts";
import type { Provisioner } from "../reservation-provision.boundary.ts";
import type { ServerRequest } from "./server-requests.ts";

const TIMEOUT_MS = 30_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Read the server's complete empty history before using the parent as a reservation.
export const verifyReservationParent = async (
  request: ServerRequest,
  threadId: string,
) => {
  const read = await request(
    "thread/read",
    { threadId, includeTurns: true },
    { timeoutMs: TIMEOUT_MS },
  );
  if (read.isErr() || !isObject(read.value) || !isObject(read.value.thread))
    return false;
  const thread = read.value.thread;
  if (
    thread.id !== threadId ||
    thread.ephemeral !== false ||
    typeof thread.path !== "string" ||
    !isAbsolute(thread.path) ||
    !isObject(thread.status) ||
    !["idle", "notLoaded"].includes(String(thread.status.type)) ||
    !Array.isArray(thread.turns) ||
    thread.turns.length !== 0
  )
    return false;
  const turns = await request(
    "thread/turns/list",
    { threadId, limit: 1 },
    { timeoutMs: TIMEOUT_MS },
  );
  return (
    turns.isOk() &&
    isObject(turns.value) &&
    Array.isArray(turns.value.data) &&
    turns.value.data.length === 0 &&
    turns.value.nextCursor === null
  );
};

export const reservationParentProvisioner =
  (request: ServerRequest, cwd: string): Provisioner =>
  async (attempt) => {
    if (!isAbsolute(cwd)) return null;
    const started = await request(
      "thread/start",
      { cwd, ephemeral: false },
      { timeoutMs: TIMEOUT_MS },
    );
    if (
      started.isErr() ||
      !isObject(started.value) ||
      !isObject(started.value.thread)
    )
      return null;
    const parent = started.value.thread.id;
    if (
      typeof parent !== "string" ||
      !uuid.test(parent) ||
      !attempt.recordParent(parent)
    )
      return null;
    if (!(await verifyReservationParent(request, parent))) return null;
    return {
      requestId: attempt.requestId,
      reservationId: attempt.reservationId,
      revision: attempt.revision,
      parent,
      idle: true,
    };
  };
