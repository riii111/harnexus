import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import {
  admitVerifiedNotification,
  beginVerifiedNotification,
  consumeVerifiedReservation,
} from "./reservation-host.boundary.ts";
import {
  admitReservationNotification,
  approveReservation,
  cancelApprovedReservation,
  findReservation,
  registerReservationSlot,
  RESERVATION_SCHEMA,
  settleReservationNotification,
} from "./reservation-store.ts";

test("notification is fenced by current approval, deadline and one delivery attempt", () => {
  const db = new Database(":memory:");
  db.exec(RESERVATION_SCHEMA);
  const now = new Date(2030, 0, 1, 6).getTime();
  const reservation = {
    id: "r1",
    revision: "v1",
    parent: "parent",
    taskId: "manual/example",
    slotId: "s1",
    grant: {
      purpose: "work",
      scope: "task",
      repositories: ["org/repo"],
      issues: [],
      operations: ["research"],
    },
    startsAt: now - 1000,
    endsAt: now + 10000,
    expiresAt: now + 10000,
    target: "research" as const,
    state: { kind: "approved" as const },
  };
  const clock = () => new Date(now);
  expect(approveReservation(db, reservation, ["manual:example"], null)).toEqual(
    { ok: true },
  );
  expect(admitVerifiedNotification(db, "r1", "v1", clock)).toEqual({
    ok: true,
  });
  let sends = 0;
  expect(
    beginVerifiedNotification(db, "r1", "v1", clock, () => ++sends),
  ).toEqual({ ok: true, value: 1 });
  expect(
    beginVerifiedNotification(db, "r1", "v1", clock, () => ++sends),
  ).toEqual({ ok: false, reason: "not_pending" });
  expect(settleReservationNotification(db, "r1", "v1", "not_sent")).toEqual({
    ok: true,
  });
  expect(admitVerifiedNotification(db, "r1", "v1", clock)).toEqual({
    ok: true,
  });
  expect(cancelApprovedReservation(db, "r1", "v1")).toEqual({ ok: true });
  expect(
    beginVerifiedNotification(db, "r1", "v1", clock, () => ++sends),
  ).toEqual({ ok: false, reason: "expired_or_not_permitted" });
  expect(sends).toBe(1);
  db.close();
});

test("consumption requires current external evidence and rejects active manual work in the same repository", async () => {
  const db = new Database(":memory:");
  db.exec(RESERVATION_SCHEMA);
  db.exec(
    "CREATE TABLE registrations (threadId TEXT PRIMARY KEY, generation TEXT NOT NULL, active INTEGER NOT NULL, config TEXT NOT NULL, expires INTEGER)",
  );
  const now = new Date(2030, 0, 1, 6).getTime();
  const reservation = {
    id: "r1",
    revision: "v1",
    parent: "parent",
    taskId: "org/repo#7",
    slotId: "s1",
    grant: {
      purpose: "work",
      scope: "issue",
      repositories: ["org/repo"],
      issues: ["org/repo#7"],
      operations: ["research"],
    },
    startsAt: now - 1000,
    endsAt: now + 10000,
    expiresAt: now + 10000,
    target: "research" as const,
    state: { kind: "approved" as const },
  };
  expect(
    registerReservationSlot(db, {
      id: "s1",
      startsAt: now - 1000,
      endsAt: now + 10000,
      capacity: 1,
    }),
  ).toEqual({ ok: true });
  expect(approveReservation(db, reservation, ["gh:org/repo#7"], null)).toEqual({
    ok: true,
  });
  expect(admitReservationNotification(db, "r1", "v1")).toEqual({ ok: true });
  const clock = () => new Date(now);
  const observe = async () => ({
    reservationId: "r1",
    revision: "v1",
    clear: true,
    validUntil: now + 5000,
  });
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "parent", { clock }),
  ).toEqual({ ok: false, reason: "observation_unavailable" });
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "parent", {
      clock,
      observe: async () => ({
        reservationId: "r1",
        revision: "v1",
        clear: true,
        validUntil: now,
      }),
    }),
  ).toEqual({ ok: false, reason: "expired_or_not_permitted" });
  db.run("INSERT INTO registrations VALUES (?,?,1,?,NULL)", [
    "manual",
    "m1",
    JSON.stringify({ repositories: ["ORG/REPO"] }),
  ]);
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "parent", {
      clock,
      observe,
    }),
  ).toEqual({ ok: false, reason: "active_registration_conflict" });
  db.run("UPDATE registrations SET active=0 WHERE threadId='manual'");
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "other", {
      clock,
      observe,
    }),
  ).toEqual({ ok: false, reason: "expired_or_not_permitted" });
  const result = await consumeVerifiedReservation(db, "r1", "v1", "parent", {
    clock,
    observe,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return expect.unreachable("consume failed");
  expect(findReservation(db, "r1")?.state).toEqual({
    kind: "consumed",
    generation: result.generation,
  });
  expect(
    db
      .query("SELECT threadId,generation FROM registrations WHERE active=1")
      .all(),
  ).toEqual([{ threadId: "parent", generation: result.generation }]);
  expect(
    (
      await consumeVerifiedReservation(db, "r1", "v1", "parent", {
        clock,
        observe,
      })
    ).ok,
  ).toBe(false);
  db.close();
});

test("does not consume when approval changes while external observation is fetched", async () => {
  const db = new Database(":memory:");
  db.exec(RESERVATION_SCHEMA);
  db.exec(
    "CREATE TABLE registrations (threadId TEXT PRIMARY KEY, generation TEXT NOT NULL, active INTEGER NOT NULL, config TEXT NOT NULL, expires INTEGER)",
  );
  const now = new Date(2030, 0, 1, 6).getTime();
  const reservation = {
    id: "r1",
    revision: "v1",
    parent: "parent",
    taskId: "manual/example",
    slotId: "s1",
    grant: {
      purpose: "work",
      scope: "task",
      repositories: ["org/repo"],
      issues: [],
      operations: ["research"],
    },
    startsAt: now - 1000,
    endsAt: now + 10000,
    expiresAt: now + 10000,
    target: "research" as const,
    state: { kind: "approved" as const },
  };
  expect(
    registerReservationSlot(db, {
      id: "s1",
      startsAt: now - 1000,
      endsAt: now + 10000,
      capacity: 1,
    }),
  ).toEqual({ ok: true });
  expect(approveReservation(db, reservation, ["manual:example"], null)).toEqual(
    { ok: true },
  );
  expect(
    admitVerifiedNotification(db, "r1", "v1", () => new Date(now)),
  ).toEqual({ ok: true });
  const result = await consumeVerifiedReservation(db, "r1", "v1", "parent", {
    clock: () => new Date(now),
    observe: async () => {
      expect(
        approveReservation(
          db,
          { ...reservation, revision: "v2", expiresAt: now + 1000 },
          ["manual:example"],
          "v1",
        ),
      ).toEqual({ ok: true });
      return {
        reservationId: "r1",
        revision: "v1",
        clear: true,
        validUntil: now + 5000,
      };
    },
  });
  expect(result).toEqual({ ok: false, reason: "revision_changed" });
  expect(db.query("SELECT * FROM registrations").all()).toEqual([]);
  expect(findReservation(db, "r1")?.revision).toBe("v2");
  db.close();
});
