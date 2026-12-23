import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Result } from "better-result";

import type { ServerRequest } from "./codex/server-requests.ts";
import {
  consumeReservationFromThread,
  notifyReservation,
} from "./reservation-execution.boundary.ts";
import {
  approveReservation,
  registerReservationSlot,
  RESERVATION_SCHEMA,
} from "./reservation-store.ts";

const now = new Date(2030, 0, 1, 10).getTime();
const reservation = {
  id: "r1",
  revision: "v1",
  parent: "parent",
  taskId: "manual/task",
  slotId: "slot",
  startsAt: now - 1000,
  endsAt: now + 10000,
  expiresAt: now + 10000,
  target: "research" as const,
  grant: {
    purpose: "study",
    scope: "task",
    repositories: ["org/repo"],
    issues: [],
    operations: ["research"],
  },
  state: { kind: "approved" as const },
};
const host = {
  clock: () => new Date(now),
  observe: async () => ({
    reservationId: "r1",
    revision: "v1",
    validUntil: now + 10000,
    clear: true,
  }),
};
const dbForTest = () => {
  const db = new Database(":memory:");
  db.exec(
    RESERVATION_SCHEMA +
      "CREATE TABLE registrations (threadId TEXT PRIMARY KEY,generation TEXT,active INTEGER,config TEXT,expires INTEGER)",
  );
  registerReservationSlot(db, {
    id: "slot",
    startsAt: reservation.startsAt,
    endsAt: reservation.endsAt,
    capacity: 1,
  });
  approveReservation(db, reservation, ["manual:task"], null);
  return db;
};

const input = { reservationId: "r1", revision: "v1" };

test("disabled execution never calls the app or consumes a reservation", async () => {
  const db = dbForTest();
  let calls = 0;
  const request: ServerRequest = async () => {
    calls++;
    return Result.ok(null);
  };

  expect(await notifyReservation(db, input, host, request, false)).toEqual({
    status: "unavailable",
  });
  expect(
    await consumeReservationFromThread(db, input, "parent", host, false),
  ).toEqual({ status: "unavailable" });
  expect(calls).toBe(0);
  expect(
    db.query("SELECT count(*) AS n FROM reservation_notifications").get(),
  ).toEqual({ n: 0 });
  db.close();
});

test("an isolated enabled host notifies and only its fixed parent consumes", async () => {
  const db = dbForTest();
  const methods: string[] = [];
  const request: ServerRequest = async (method, _params, options) => {
    methods.push(method);
    if (method === "thread/read")
      return Result.ok({
        thread: {
          id: "parent",
          ephemeral: false,
          path: "/tmp/thread",
          status: { type: "idle" },
          turns: [],
        },
      });
    if (method === "thread/turns/list")
      return Result.ok({ data: [], nextCursor: null });
    expect(options.guardWrite?.(() => {})).toBe(true);
    return Result.ok({ turn: { id: "turn-1" } });
  };

  expect(await notifyReservation(db, input, host, request, true)).toEqual({
    status: "done",
  });
  expect(methods).toEqual(["thread/read", "thread/turns/list", "turn/start"]);
  expect(
    await consumeReservationFromThread(db, input, "other", host, true),
  ).toMatchObject({ status: "expired_or_not_permitted" });
  expect(
    await consumeReservationFromThread(db, input, "parent", host, true),
  ).toMatchObject({ status: "consumed", generation: expect.any(String) });
  expect(
    await consumeReservationFromThread(db, input, "parent", host, true),
  ).not.toMatchObject({ status: "consumed" });
  db.close();
});
