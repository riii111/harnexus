import type { Database } from "bun:sqlite";

import { reservationKey, reservationTaskId } from "./reservation-identity.ts";
import { validReservationPermissions } from "./reservation-policy.ts";
import {
  cancelReservation,
  checkConsumption,
  type ConsumeCheck,
  type Reservation,
} from "./reservation-state.ts";

export const RESERVATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS reservation_records (
 id TEXT PRIMARY KEY, parent TEXT NOT NULL UNIQUE, record TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reservation_revisions (
 id TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(id, revision)
);
CREATE TABLE IF NOT EXISTS reservation_claims (
 identity TEXT PRIMARY KEY, owner TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reservation_slots (
 id TEXT PRIMARY KEY, startsAt INTEGER NOT NULL, endsAt INTEGER NOT NULL,
 capacity INTEGER NOT NULL, used INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS reservation_notifications (
 id TEXT NOT NULL, revision TEXT NOT NULL, outcome TEXT NOT NULL, attempt INTEGER NOT NULL,
 PRIMARY KEY(id, revision)
);
CREATE TABLE IF NOT EXISTS reservation_main_reports (
 id TEXT PRIMARY KEY, parent TEXT NOT NULL, generation TEXT NOT NULL, taskId TEXT NOT NULL,
 UNIQUE(parent, generation)
);
`;

type Decision = { ok: true } | { ok: false; reason: string };
const refuse = (reason: string): Decision => ({ ok: false, reason });
const ownerFor = (id: string) => `reservation:${id}`;

export const registerReservationSlot = (
  db: Database,
  slot: { id: string; startsAt: number; endsAt: number; capacity: number },
): Decision => {
  if (
    !slot.id.trim() ||
    ![slot.startsAt, slot.endsAt, slot.capacity].every(Number.isSafeInteger) ||
    slot.startsAt >= slot.endsAt ||
    slot.capacity < 0
  )
    return refuse("invalid_slot");
  return db
    .transaction(() => {
      const overlap = db
        .query(
          "SELECT 1 FROM reservation_slots WHERE startsAt < ? AND endsAt > ?",
        )
        .get(slot.endsAt, slot.startsAt);
      if (overlap) return refuse("slot_conflict");
      db.run("INSERT INTO reservation_slots VALUES (?,?,?,?,0)", [
        slot.id,
        slot.startsAt,
        slot.endsAt,
        slot.capacity,
      ]);
      return { ok: true } as const;
    })
    .immediate();
};

const read = (db: Database, id: string): Reservation | null => {
  const row = db
    .query<{ record: string }, [string]>(
      "SELECT record FROM reservation_records WHERE id=?",
    )
    .get(id);
  return row ? (JSON.parse(row.record) as Reservation) : null;
};

const save = (db: Database, reservation: Reservation) => {
  db.run(
    "INSERT INTO reservation_records VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET parent=excluded.parent, record=excluded.record",
    [reservation.id, reservation.parent, JSON.stringify(reservation)],
  );
};

const identities = (raw: string[]): string[] | null => {
  const keys = raw.map(reservationKey);
  if (keys.length === 0 || keys.some((key) => key === null)) return null;
  const valid = keys as string[];
  return new Set(valid).size === valid.length ? valid : null;
};

const claim = (db: Database, owner: string, keys: string[]): Decision => {
  for (const key of keys) {
    const row = db
      .query<{ owner: string }, [string]>(
        "SELECT owner FROM reservation_claims WHERE identity=?",
      )
      .get(key);
    if (row && row.owner !== owner) return refuse("occupied");
  }

  for (const key of keys)
    db.run("INSERT OR IGNORE INTO reservation_claims VALUES (?,?)", [
      key,
      owner,
    ]);
  return { ok: true };
};

export const reserveManualIdentities = (
  db: Database,
  parent: string,
  raw: string[],
): Decision => {
  const keys = identities(raw);
  if (!parent.trim() || keys === null) return refuse("invalid_identity");
  return db.transaction(() => claim(db, `manual:${parent}`, keys)).immediate();
};

export const admitReservationNotification = (
  db: Database,
  id: string,
  revision: string,
): Decision =>
  db
    .transaction(() => {
      const reservation = read(db, id);
      if (reservation === null) return refuse("not_found");
      if (reservation.revision !== revision) return refuse("revision_changed");
      if (reservation.state.kind !== "approved") return refuse("not_approved");
      if (
        db
          .query(
            "SELECT 1 FROM reservation_notifications WHERE id=? AND revision=?",
          )
          .get(id, revision)
      )
        return refuse("already_admitted");
      db.run("INSERT INTO reservation_notifications VALUES (?,?,?,1)", [
        id,
        revision,
        "pending",
      ]);
      return { ok: true } as const;
    })
    .immediate();

export const settleReservationNotification = (
  db: Database,
  id: string,
  revision: string,
  attempt: number,
  outcome: "done" | "unknown" | "not_sent",
): Decision =>
  db
    .transaction(() => {
      const changed = db.run(
        "UPDATE reservation_notifications SET outcome=? WHERE id=? AND revision=? AND attempt=? AND outcome IN ('pending','sending')",
        [outcome, id, revision, attempt],
      );
      return changed.changes === 1
        ? ({ ok: true } as const)
        : refuse("not_pending");
    })
    .immediate();

export const reservationNotificationStatus = (
  db: Database,
  id: string,
  revision: string,
) =>
  db
    .query<{ outcome: string; attempt: number }, [string, string]>(
      "SELECT outcome,attempt FROM reservation_notifications WHERE id=? AND revision=?",
    )
    .get(id, revision);

export const approveReservation = (
  db: Database,
  reservation: Reservation,
  rawIdentities: string[],
  expectedRevision: string | null,
): Decision => {
  const keys = identities(rawIdentities);
  if (
    !reservation.id.trim() ||
    !reservation.revision.trim() ||
    !reservation.parent.trim() ||
    !reservation.grant.purpose.trim() ||
    !reservation.grant.scope.trim() ||
    !validReservationPermissions(
      reservation.target,
      reservation.grant.operations,
    ) ||
    reservation.grant.repositories.some((repo) => !repo.trim()) ||
    reservation.grant.issues.some((issue) => !issue.trim()) ||
    reservation.state.kind !== "approved" ||
    keys === null ||
    !keys.some((key) => reservationTaskId(key) === reservation.taskId)
  )
    return refuse("invalid_reservation");
  return db
    .transaction(() => {
      const previous = read(db, reservation.id);
      if ((previous?.revision ?? null) !== expectedRevision)
        return refuse("revision_changed");
      if (
        previous !== null &&
        (!["approved", "pending"].includes(previous.state.kind) ||
          previous.parent !== reservation.parent)
      )
        return refuse("already_registered");
      if (previous !== null && previous.taskId !== reservation.taskId)
        return refuse("task_changed");
      const parentOwner = db
        .query<{ id: string }, [string]>(
          "SELECT id FROM reservation_records WHERE parent=?",
        )
        .get(reservation.parent);
      if (parentOwner && parentOwner.id !== reservation.id)
        return refuse("parent_occupied");
      if (
        db
          .query(
            "SELECT 1 FROM reservation_revisions WHERE id=? AND revision=?",
          )
          .get(reservation.id, reservation.revision)
      )
        return refuse("revision_reused");
      const result = claim(db, ownerFor(reservation.id), keys);
      if (!result.ok) return result;
      const oldClaims = db
        .query<{ identity: string }, [string]>(
          "SELECT identity FROM reservation_claims WHERE owner=?",
        )
        .all(ownerFor(reservation.id));
      for (const old of oldClaims)
        if (!keys.includes(old.identity))
          db.run(
            "DELETE FROM reservation_claims WHERE identity=? AND owner=?",
            [old.identity, ownerFor(reservation.id)],
          );
      save(db, reservation);
      db.run("INSERT INTO reservation_revisions VALUES (?,?)", [
        reservation.id,
        reservation.revision,
      ]);
      return { ok: true } as const;
    })
    .immediate();
};

export const consumeReservation = (
  db: Database,
  id: string,
  check: Omit<ConsumeCheck, "slot">,
  generation: string,
  register: (
    db: Database,
    reservation: Reservation,
    generation: string,
  ) => void,
): Decision =>
  db
    .transaction(() => {
      const reservation = read(db, id);
      if (reservation === null) return refuse("not_found");
      const slot = db
        .query<
          { startsAt: number; endsAt: number; capacity: number; used: number },
          [string]
        >(
          "SELECT startsAt,endsAt,capacity,used FROM reservation_slots WHERE id=?",
        )
        .get(reservation.slotId);
      if (slot === null) return refuse("invalid_slot");
      const result = checkConsumption(reservation, {
        ...check,
        slot: { ...slot, limit: slot.capacity },
      });
      if (result !== "eligible") return refuse(result);
      if (!generation.trim()) return refuse("invalid_generation");
      register(db, reservation, generation);
      db.run("INSERT INTO reservation_main_reports VALUES (?,?,?,?)", [
        reservation.id,
        reservation.parent,
        generation,
        reservation.taskId,
      ]);
      db.run("UPDATE reservation_slots SET used=used+1 WHERE id=?", [
        reservation.slotId,
      ]);
      save(db, { ...reservation, state: { kind: "consumed", generation } });
      return { ok: true } as const;
    })
    .immediate();

export const cancelApprovedReservation = (
  db: Database,
  id: string,
  revision: string,
): Decision =>
  db
    .transaction(() => {
      const reservation = read(db, id);
      if (reservation === null) return refuse("not_found");
      if (reservation.revision !== revision) return refuse("identity_mismatch");
      if (reservation.state.kind === "cancelled") return { ok: true } as const;
      if (reservation.state.kind === "consumed") return refuse("stop_required");
      save(db, cancelReservation(reservation));
      db.run("DELETE FROM reservation_claims WHERE owner=?", [ownerFor(id)]);
      return { ok: true } as const;
    })
    .immediate();

export const cancelConsumedReservation = (
  db: Database,
  id: string,
  revision: string,
  stop: (db: Database, parent: string, generation: string) => void,
): Decision =>
  db
    .transaction(() => {
      const reservation = read(db, id);
      if (reservation === null) return refuse("not_found");
      if (reservation.revision !== revision) return refuse("identity_mismatch");
      if (reservation.state.kind === "cancelled") return { ok: true } as const;
      if (reservation.state.kind !== "consumed") return refuse("not_consumed");
      stop(db, reservation.parent, reservation.state.generation);
      save(db, cancelReservation(reservation));
      return { ok: true } as const;
    })
    .immediate();

export const findReservation = read;

export const suspendApprovedReservation = (
  db: Database,
  id: string,
  revision: string,
): Decision =>
  db
    .transaction(() => {
      const reservation = read(db, id);
      if (!reservation || reservation.revision !== revision)
        return refuse("revision_changed");
      if (reservation.state.kind !== "approved") return refuse("invalid_state");
      save(db, { ...reservation, state: { kind: "pending" } });
      return { ok: true } as const;
    })
    .immediate();

export const manualConflictsWithReservation = (
  db: Database,
  repositories: string[],
  issues: string[],
) => {
  const records = db
    .query<{ record: string }, []>("SELECT record FROM reservation_records")
    .all();
  for (const row of records) {
    const reservation = JSON.parse(row.record) as Reservation;
    if (
      reservation.state.kind === "approved" ||
      reservation.state.kind === "pending" ||
      (reservation.state.kind === "cancelled" &&
        reservation.state.generation === null)
    )
      continue;
    if (reservationMayOverlap(db, reservation, repositories, issues))
      return true;
  }

  return false;
};

export const reservationMayOverlap = (
  db: Database,
  reservation: Reservation,
  repositories: string[],
  issues: string[],
) => {
  if (repositories.length === 0 || reservation.grant.repositories.length === 0)
    return true;
  const keys = issues.map((issue) => {
    if (/^#?[1-9][0-9]*$/.test(issue) && repositories.length === 1)
      return reservationKey(`${repositories[0]}#${issue.replace(/^#/, "")}`);
    return reservationKey(issue);
  });
  if (keys.some((key) => key === null)) return true;
  const claimed = db
    .query<{ identity: string }, [string]>(
      "SELECT identity FROM reservation_claims WHERE owner=?",
    )
    .all(ownerFor(reservation.id));
  if (
    claimed.length === 0 ||
    keys.some((key) => claimed.some((item) => item.identity === key))
  )
    return true;
  return repositories.some((repo) =>
    reservation.grant.repositories.some(
      (reserved) => reserved.toLowerCase() === repo.toLowerCase(),
    ),
  );
};

export const stopReservedParent = (
  db: Database,
  parent: string,
  generation: string,
) => {
  const row = db
    .query<{ record: string }, [string]>(
      "SELECT record FROM reservation_records WHERE parent=?",
    )
    .get(parent);
  if (row === null) return;
  const reservation = JSON.parse(row.record) as Reservation;
  if (
    reservation.state.kind === "consumed" &&
    reservation.state.generation === generation
  )
    save(db, cancelReservation(reservation));
};
