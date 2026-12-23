import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

test("a persisted sending attempt cannot send again after reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-notify-"));
  try {
    const path = join(dir, "db.sqlite");
    let db = new Database(path);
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
    const host = {
      clock: () => new Date(now),
      observe: async () => ({
        reservationId: "r1",
        revision: "v1",
        validUntil: now + 5000,
        clear: true,
      }),
    };
    expect(
      registerReservationSlot(db, {
        id: "s1",
        startsAt: now - 1000,
        endsAt: now + 10000,
        capacity: 1,
      }),
    ).toEqual({ ok: true });
    expect(
      approveReservation(db, reservation, ["manual:example"], null),
    ).toEqual({ ok: true });
    expect(await admitVerifiedNotification(db, "r1", "v1", host)).toEqual({
      ok: true,
    });
    let sends = 0;
    expect(
      await beginVerifiedNotification(db, "r1", "v1", host, () => ++sends),
    ).toEqual({ ok: true, value: 1, attempt: 1 });
    db.close();
    db = new Database(path);
    expect(
      await beginVerifiedNotification(db, "r1", "v1", host, () => ++sends),
    ).toEqual({ ok: false, reason: "not_pending" });
    expect(sends).toBe(1);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notification is fenced by current approval, deadline and one delivery attempt", async () => {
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
  const clock = () => new Date(now);
  const host = {
    clock,
    observe: async () => ({
      reservationId: "r1",
      revision: "v1",
      validUntil: now + 5000,
      clear: true,
    }),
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
  expect(await admitVerifiedNotification(db, "r1", "v1", { clock })).toEqual({
    ok: false,
    reason: "observation_unavailable",
  });
  db.run("UPDATE reservation_slots SET used=capacity WHERE id='s1'");
  expect(await admitVerifiedNotification(db, "r1", "v1", host)).toEqual({
    ok: false,
    reason: "slot_unavailable",
  });
  db.run("UPDATE reservation_slots SET used=0 WHERE id='s1'");
  expect(await admitVerifiedNotification(db, "r1", "v1", host)).toEqual({
    ok: true,
  });
  let sends = 0;
  db.exec(
    "CREATE TABLE unique_test (id INTEGER PRIMARY KEY); INSERT INTO unique_test VALUES (1)",
  );
  let nested: ReturnType<typeof beginVerifiedNotification> | undefined;
  expect(() =>
    db
      .transaction(() => {
        nested = beginVerifiedNotification(db, "r1", "v1", host, () => ++sends);
        db.run("INSERT INTO unique_test VALUES (1)");
      })
      .immediate(),
  ).toThrow();
  expect(await nested).toEqual({ ok: false, reason: "outer_transaction" });
  expect(sends).toBe(0);
  const delayed = beginVerifiedNotification(
    db,
    "r1",
    "v1",
    host,
    () => ++sends,
  );
  db.exec("BEGIN IMMEDIATE");
  expect(await delayed).toEqual({ ok: false, reason: "outer_transaction" });
  db.exec("ROLLBACK");
  expect(sends).toBe(0);
  expect(
    await beginVerifiedNotification(db, "r1", "v1", host, () => ++sends),
  ).toEqual({ ok: true, value: 1, attempt: 1 });
  expect(
    await beginVerifiedNotification(db, "r1", "v1", host, () => ++sends),
  ).toEqual({ ok: false, reason: "not_pending" });
  expect(settleReservationNotification(db, "r1", "v1", 1, "not_sent")).toEqual({
    ok: true,
  });
  expect(await admitVerifiedNotification(db, "r1", "v1", host)).toEqual({
    ok: true,
  });
  expect(settleReservationNotification(db, "r1", "v1", 1, "done")).toEqual({
    ok: false,
    reason: "not_pending",
  });
  expect(cancelApprovedReservation(db, "r1", "v1")).toEqual({ ok: true });
  expect(
    await beginVerifiedNotification(db, "r1", "v1", host, () => ++sends),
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
    JSON.stringify({ repositories: ["ORG/REPO"], issues: [] }),
  ]);
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "parent", {
      clock,
      observe,
    }),
  ).toEqual({ ok: false, reason: "active_registration_conflict" });
  db.run("UPDATE registrations SET active=0 WHERE threadId='manual'");
  db.run("INSERT INTO registrations VALUES (?,?,1,?,NULL)", [
    "manual2",
    "m2",
    JSON.stringify({ repositories: ["org/other"], issues: ["org/repo#7"] }),
  ]);
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "parent", {
      clock,
      observe,
    }),
  ).toEqual({ ok: false, reason: "active_registration_conflict" });
  db.run("UPDATE registrations SET active=0 WHERE threadId='manual2'");
  db.run("INSERT INTO registrations VALUES (?,?,0,?,NULL)", [
    "parent",
    "old-generation",
    JSON.stringify({ repositories: ["org/repo"], issues: ["org/repo#7"] }),
  ]);
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "parent", {
      clock,
      observe,
    }),
  ).toEqual({ ok: false, reason: "parent_unavailable" });
  expect(
    db
      .query("SELECT generation FROM registrations WHERE threadId='parent'")
      .get(),
  ).toEqual({ generation: "old-generation" });
  expect(
    db.query("SELECT used FROM reservation_slots WHERE id='s1'").get(),
  ).toEqual({ used: 0 });
  db.run("DELETE FROM registrations WHERE threadId='parent'");
  let observed = 0;
  db.exec("BEGIN IMMEDIATE");
  expect(
    await consumeVerifiedReservation(db, "r1", "v1", "parent", {
      clock,
      observe: async () => {
        observed++;
        return observe();
      },
    }),
  ).toEqual({ ok: false, reason: "outer_transaction" });
  db.exec("ROLLBACK");
  expect(observed).toBe(0);
  const delayed = consumeVerifiedReservation(db, "r1", "v1", "parent", {
    clock,
    observe,
  });
  db.exec("BEGIN IMMEDIATE");
  expect(await delayed).toEqual({ ok: false, reason: "outer_transaction" });
  db.exec("ROLLBACK");
  expect(findReservation(db, "r1")?.state).toEqual({ kind: "approved" });
  expect(
    db.query("SELECT used FROM reservation_slots WHERE id='s1'").get(),
  ).toEqual({ used: 0 });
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
    await admitVerifiedNotification(db, "r1", "v1", {
      clock: () => new Date(now),
      observe: async () => ({
        reservationId: "r1",
        revision: "v1",
        validUntil: now + 5000,
        clear: true,
      }),
    }),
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
  expect(
    await admitVerifiedNotification(db, "r1", "v2", {
      clock: () => new Date(now),
      observe: async () => {
        expect(cancelApprovedReservation(db, "r1", "v2")).toEqual({ ok: true });
        return {
          reservationId: "r1",
          revision: "v2",
          clear: true,
          validUntil: now + 5000,
        };
      },
    }),
  ).toEqual({ ok: false, reason: "revision_changed" });
  expect(
    db
      .query("SELECT * FROM reservation_notifications WHERE revision='v2'")
      .all(),
  ).toEqual([]);
  db.close();
});
