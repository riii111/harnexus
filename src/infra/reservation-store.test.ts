import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { reservationKey, reservationTaskId } from "./reservation-identity.ts";
import { type ConsumeCheck, type Reservation } from "./reservation-state.ts";
import {
  approveReservation,
  admitReservationNotification,
  cancelApprovedReservation,
  cancelConsumedReservation,
  consumeReservation,
  findReservation,
  registerReservationSlot,
  reservationNotificationStatus,
  settleReservationNotification,
  reserveManualIdentities,
  RESERVATION_SCHEMA,
} from "./reservation-store.ts";

const reservation = (): Reservation => ({
  id: "r1",
  revision: "v1",
  parent: "parent",
  taskId: "org/repo#7",
  slotId: "morning",
  grant: {
    purpose: "research",
    scope: "one issue",
    repositories: ["org/repo"],
    issues: ["org/repo#7"],
    operations: ["research", "implementation", "draft_pr", "github_write"],
  },
  startsAt: 100,
  endsAt: 200,
  expiresAt: 190,
  target: "draft_pr",
  state: { kind: "approved" },
});
const check = (): Omit<ConsumeCheck, "slot"> => ({
  revision: "v1",
  caller: "parent",
  now: 150,
  occupied: false,
});
const store = () => {
  const db = new Database(":memory:");
  db.exec(RESERVATION_SCHEMA);
  registerReservationSlot(db, {
    id: "morning",
    startsAt: 100,
    endsAt: 200,
    capacity: 1,
  });
  db.exec(
    "CREATE TABLE parents (thread TEXT PRIMARY KEY, generation TEXT NOT NULL)",
  );
  return db;
};

const register = (db: Database, r: Reservation, generation: string) =>
  db.run("INSERT INTO parents VALUES (?,?)", [r.parent, generation]);

describe("reservation identity", () => {
  test("normalizes issue URLs and derives the report task ID", () => {
    expect(reservationKey("https://github.com/Org/Repo/issues/7")).toBe(
      "gh:org/repo#7",
    );
    expect(reservationTaskId("gh:Org/Repo#7")).toBe("org/repo#7");
    expect(reservationTaskId("manual:example")).toBe("manual/example");
    expect(reservationKey("gh:org/repo/issues/7")).toBeNull();
    expect(reservationKey("manual:Example")).toBe("manual:example");
    expect(reservationKey("https://github.com/Org/Repo/issues/7/")).toBe(
      "gh:org/repo#7",
    );
  });
});

describe("reservation store", () => {
  test("keeps an uncertain notification for reconciliation without admitting it twice", () => {
    const db = store();
    expect(
      approveReservation(db, reservation(), ["gh:org/repo#7"], null),
    ).toEqual({ ok: true });
    expect(admitReservationNotification(db, "r1", "v1")).toEqual({ ok: true });
    expect(admitReservationNotification(db, "r1", "v1")).toEqual({
      ok: false,
      reason: "already_admitted",
    });
    expect(settleReservationNotification(db, "r1", "v1", 1, "unknown")).toEqual(
      {
        ok: true,
      },
    );
    expect(reservationNotificationStatus(db, "r1", "v1")).toEqual({
      outcome: "unknown",
      attempt: 1,
    });
    expect(admitReservationNotification(db, "r1", "v1")).toEqual({
      ok: false,
      reason: "already_admitted",
    });
    expect(settleReservationNotification(db, "r1", "v1", 1, "done")).toEqual({
      ok: false,
      reason: "not_pending",
    });
    db.close();
  });
  test("rejects operations that do not authorize the target", () => {
    const db = store();
    const original = reservation();
    const inconsistent = {
      ...original,
      grant: { ...original.grant, operations: ["research"] },
    };
    expect(
      approveReservation(db, inconsistent, ["gh:org/repo#7"], null),
    ).toEqual({ ok: false, reason: "invalid_reservation" });
    expect(findReservation(db, "r1")).toBeNull();
    expect(reserveManualIdentities(db, "other", ["gh:org/repo#7"])).toEqual({
      ok: true,
    });
    db.close();
  });
  test("serializes manual and reservation claims across aliases", () => {
    const db = store();
    expect(
      approveReservation(
        db,
        reservation(),
        ["gh:org/repo#7", "manual:example"],
        null,
      ),
    ).toEqual({ ok: true });
    expect(reserveManualIdentities(db, "other", ["manual:example"])).toEqual({
      ok: false,
      reason: "occupied",
    });
    expect(cancelApprovedReservation(db, "r1", "v1")).toEqual({ ok: true });
    expect(reserveManualIdentities(db, "other", ["manual:example"])).toEqual({
      ok: true,
    });
    expect(
      approveReservation(
        db,
        { ...reservation(), id: "r2", parent: "p2" },
        ["gh:org/repo#7", "manual:example"],
        null,
      ),
    ).toEqual({ ok: false, reason: "occupied" });
    db.close();
  });

  test("invalidates the old revision and never permits its reuse", () => {
    const db = store();
    const first = reservation();
    expect(
      approveReservation(db, first, ["gh:org/repo#7", "manual:old"], null),
    ).toEqual({ ok: true });
    expect(
      approveReservation(
        db,
        { ...first, revision: "v2" },
        ["gh:org/repo#7", "manual:new"],
        "v1",
      ),
    ).toEqual({ ok: true });
    expect(consumeReservation(db, "r1", check(), "gen", register)).toEqual({
      ok: false,
      reason: "identity_mismatch",
    });
    expect(approveReservation(db, first, ["gh:org/repo#7"], "v2")).toEqual({
      ok: false,
      reason: "revision_reused",
    });
    expect(reserveManualIdentities(db, "other", ["manual:old"])).toEqual({
      ok: true,
    });
    expect(reserveManualIdentities(db, "other", ["manual:new"])).toEqual({
      ok: false,
      reason: "occupied",
    });
    db.close();
  });

  test("keeps one parent per reservation and the same task across revisions", () => {
    const db = store();
    const first = reservation();
    expect(approveReservation(db, first, ["gh:org/repo#7"], null)).toEqual({
      ok: true,
    });
    expect(
      approveReservation(
        db,
        { ...first, id: "r2", taskId: "org/repo#8" },
        ["gh:org/repo#8"],
        null,
      ),
    ).toEqual({ ok: false, reason: "parent_occupied" });
    expect(
      approveReservation(
        db,
        { ...first, revision: "v2", taskId: "org/repo#8" },
        ["gh:org/repo#8"],
        "v1",
      ),
    ).toEqual({ ok: false, reason: "task_changed" });
    expect(findReservation(db, "r1")).toEqual(first);
    expect(reserveManualIdentities(db, "other", ["gh:org/repo#8"])).toEqual({
      ok: true,
    });
    db.close();
  });

  test("rejects a stale update without restoring a longer deadline or changing claims", () => {
    const db = store();
    const first = reservation();
    expect(
      approveReservation(db, first, ["gh:org/repo#7", "manual:old"], null),
    ).toEqual({ ok: true });
    const shortened = { ...first, revision: "v2", expiresAt: 160 };
    expect(
      approveReservation(
        db,
        shortened,
        ["gh:org/repo#7", "manual:current"],
        "v1",
      ),
    ).toEqual({ ok: true });
    const stale = { ...first, revision: "v3" };
    expect(
      approveReservation(db, stale, ["gh:org/repo#7", "manual:stale"], "v1"),
    ).toEqual({ ok: false, reason: "revision_changed" });
    expect(findReservation(db, "r1")).toEqual(shortened);
    expect(reserveManualIdentities(db, "other", ["manual:current"])).toEqual({
      ok: false,
      reason: "occupied",
    });
    expect(reserveManualIdentities(db, "other", ["manual:stale"])).toEqual({
      ok: true,
    });
    db.close();
  });

  test("saves the parent generation and consumption in one transaction", () => {
    const db = store();
    approveReservation(db, reservation(), ["gh:org/repo#7"], null);
    expect(() =>
      consumeReservation(db, "r1", check(), "gen", (db, r, gen) => {
        register(db, r, gen);
        register(db, r, gen);
      }),
    ).toThrow();
    expect(db.query("SELECT * FROM parents").all()).toEqual([]);
    expect(db.query("SELECT used FROM reservation_slots").get()).toEqual({
      used: 0,
    });
    expect(findReservation(db, "r1")?.state).toEqual({ kind: "approved" });
    expect(consumeReservation(db, "r1", check(), "gen", register)).toEqual({
      ok: true,
    });
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "consumed",
      generation: "gen",
    });
    expect(db.query("SELECT used FROM reservation_slots").get()).toEqual({
      used: 1,
    });
    expect(consumeReservation(db, "r1", check(), "gen2", register)).toEqual({
      ok: false,
      reason: "already_consumed",
    });
    expect(cancelApprovedReservation(db, "r1", "v1")).toEqual({
      ok: false,
      reason: "stop_required",
    });
    expect(reserveManualIdentities(db, "other", ["gh:org/repo#7"])).toEqual({
      ok: false,
      reason: "occupied",
    });
    expect(() =>
      cancelConsumedReservation(db, "r1", "v1", (db, parent, generation) => {
        db.run("DELETE FROM parents WHERE thread=? AND generation=?", [
          parent,
          generation,
        ]);
        db.run("INSERT INTO parents VALUES (NULL, NULL)");
      }),
    ).toThrow();
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "consumed",
      generation: "gen",
    });
    expect(db.query("SELECT * FROM parents").all()).toEqual([
      { thread: "parent", generation: "gen" },
    ]);
    expect(
      cancelConsumedReservation(db, "r1", "v1", (db, parent, generation) => {
        db.run("DELETE FROM parents WHERE thread=? AND generation=?", [
          parent,
          generation,
        ]);
      }),
    ).toEqual({ ok: true });
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "cancelled",
      generation: "gen",
    });
    expect(reserveManualIdentities(db, "other", ["gh:org/repo#7"])).toEqual({
      ok: false,
      reason: "occupied",
    });
    db.close();
  });

  test("shares the persisted slot capacity across reservations", () => {
    const db = store();
    approveReservation(db, reservation(), ["gh:org/repo#7"], null);
    const other = {
      ...reservation(),
      id: "r2",
      parent: "p2",
      taskId: "org/repo#8",
    };
    approveReservation(db, other, ["gh:org/repo#8"], null);
    expect(consumeReservation(db, "r1", check(), "g1", register)).toEqual({
      ok: true,
    });
    expect(
      consumeReservation(
        db,
        "r2",
        { ...check(), caller: "p2" },
        "g2",
        register,
      ),
    ).toEqual({ ok: false, reason: "slot_full" });
    db.close();
  });

  test.each([
    {
      name: "another caller",
      change: { caller: "other" },
      reason: "identity_mismatch",
    },
    {
      name: "a stale revision",
      change: { revision: "v2" },
      reason: "identity_mismatch",
    },
    {
      name: "before the window",
      change: { now: 99 },
      reason: "outside_window",
    },
    { name: "at the expiry", change: { now: 190 }, reason: "outside_window" },
    {
      name: "an occupied task",
      change: { occupied: true },
      reason: "occupied_or_unknown",
    },
  ])("refuses consumption with $name", ({ change, reason }) => {
    const db = store();
    approveReservation(db, reservation(), ["gh:org/repo#7"], null);
    expect(
      consumeReservation(db, "r1", { ...check(), ...change }, "gen", register),
    ).toEqual({ ok: false, reason });
    expect(db.query("SELECT * FROM parents").all()).toEqual([]);
    db.close();
  });
});
