import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { proposalWithinCandidate } from "./reservation-proposals.ts";
import type { Reservation } from "./reservation-state.ts";
import { approveReservation, findReservation } from "./reservation-store.ts";

export const PROVISION_SCHEMA = `
CREATE TABLE IF NOT EXISTS reservation_provision_attempts (
 id TEXT NOT NULL, revision TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE,
 outcome TEXT NOT NULL, parent TEXT, PRIMARY KEY(id, revision)
);`;

type Provisioned = {
  requestId: string;
  reservationId: string;
  revision: string;
  parent: string;
  idle: true;
};
export type Provisioner = (request: {
  requestId: string;
  reservationId: string;
  revision: string;
  recordParent: (parent: string) => boolean;
}) => Promise<Provisioned | null>;
type Prepared = { proposal: string; candidate: string };
type Proposal = {
  taskId: string;
  identities: string[];
  slotId: string;
  startsAt: string;
  endsAt: string;
  expiresAt: string;
  slotLimit: number;
  target: Reservation["target"];
  grant: Reservation["grant"];
};

const reservedSlot = (db: Database, p: Proposal) => {
  if (
    !db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='reservation_slots'",
      )
      .get()
  )
    return null;
  const slot = db
    .query<{ startsAt: number; endsAt: number; capacity: number }, [string]>(
      "SELECT startsAt,endsAt,capacity FROM reservation_slots WHERE id=?",
    )
    .get(p.slotId);
  return slot &&
    slot.startsAt === Date.parse(p.startsAt) &&
    slot.endsAt === Date.parse(p.endsAt) &&
    slot.capacity === p.slotLimit
    ? slot
    : null;
};

export const provisionReservationParent = async (
  db: Database,
  id: string,
  revision: string,
  provision: Provisioner | undefined,
): Promise<{ status: string }> => {
  if (db.inTransaction) return { status: "unavailable" };
  const prepared = db
    .query<Prepared, [string, string]>(
      "SELECT c.proposal,c.candidate FROM reservation_confirmations c JOIN reservation_proposal_current latest ON latest.id=c.id AND latest.revision=c.revision JOIN reservation_proposals p ON p.id=c.id AND p.revision=c.revision WHERE c.id=? AND c.revision=? AND c.outcome='confirmed' AND p.status='parent_pending' AND p.proposal=c.proposal",
    )
    .get(id, revision);
  if (!prepared) return { status: "revision_changed" };
  const data: unknown = JSON.parse(prepared.proposal);
  const candidate: unknown = JSON.parse(prepared.candidate);
  if (!proposalWithinCandidate(data, candidate))
    return { status: "candidate_mismatch" };
  const p = data as Proposal;
  if (Date.now() >= Date.parse(p.expiresAt)) return { status: "expired" };
  const reused = db
    .transaction(() => {
      const current = db
        .query(
          "SELECT 1 FROM reservation_confirmations c JOIN reservation_proposal_current latest ON latest.id=c.id AND latest.revision=c.revision JOIN reservation_proposals p ON p.id=c.id AND p.revision=c.revision WHERE c.id=? AND c.revision=? AND c.outcome='confirmed' AND p.status='parent_pending' AND p.proposal=?",
        )
        .get(id, revision, prepared.proposal);
      if (!current) return { status: "revision_changed" };
      const held = findReservation(db, id);
      if (!held) return null;
      const slot = reservedSlot(db, p);
      if (
        held.state.kind !== "pending" ||
        !slot ||
        Date.now() >= Date.parse(p.expiresAt)
      )
        return { status: "unknown" };
      const reservation: Reservation = {
        id,
        revision,
        parent: held.parent,
        taskId: p.taskId,
        slotId: p.slotId,
        grant: p.grant,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        expiresAt: Date.parse(p.expiresAt),
        target: p.target,
        state: { kind: "approved" },
      };
      if (!approveReservation(db, reservation, p.identities, held.revision).ok)
        return { status: "unknown" };
      db.run(
        "UPDATE reservation_proposals SET status='ready' WHERE id=? AND revision=? AND status='parent_pending'",
        [id, revision],
      );
      return { status: "ready" };
    })
    .immediate();
  if (reused) return reused;
  if (!provision) return { status: "unavailable" };
  const requestId = randomUUID();
  const admitted = db
    .transaction(() => {
      const current = db
        .query(
          "SELECT 1 FROM reservation_confirmations c JOIN reservation_proposal_current latest ON latest.id=c.id AND latest.revision=c.revision JOIN reservation_proposals p ON p.id=c.id AND p.revision=c.revision WHERE c.id=? AND c.revision=? AND c.outcome='confirmed' AND p.status='parent_pending' AND p.proposal=?",
        )
        .get(id, revision, prepared.proposal);
      if (
        !current ||
        !reservedSlot(db, p) ||
        Date.now() >= Date.parse(p.expiresAt) ||
        db
          .query(
            "SELECT 1 FROM reservation_provision_attempts WHERE id=? AND revision=?",
          )
          .get(id, revision)
      )
        return false;
      db.run(
        "INSERT INTO reservation_provision_attempts VALUES (?,?,?,?,NULL)",
        [id, revision, requestId, "sending"],
      );
      return true;
    })
    .immediate();
  if (!admitted) return { status: "unknown" };
  let result: Provisioned | null;
  try {
    result = await provision({
      requestId,
      reservationId: id,
      revision,
      recordParent: (parent) => {
        if (db.inTransaction || !parent.trim()) return false;
        return db
          .transaction(
            () =>
              db.run(
                "UPDATE reservation_provision_attempts SET parent=? WHERE id=? AND revision=? AND requestId=? AND outcome='sending' AND parent IS NULL",
                [parent, id, revision, requestId],
              ).changes === 1,
          )
          .immediate();
      },
    });
  } catch {
    return { status: "unknown" };
  }

  if (
    db.inTransaction ||
    !result ||
    result.requestId !== requestId ||
    result.reservationId !== id ||
    result.revision !== revision ||
    result.idle !== true ||
    typeof result.parent !== "string" ||
    !result.parent.trim()
  )
    return { status: "unknown" };
  return db
    .transaction(() => {
      const attempt = db
        .query(
          "SELECT 1 FROM reservation_provision_attempts WHERE id=? AND revision=? AND requestId=? AND outcome='sending'",
        )
        .get(id, revision, requestId);
      if (!attempt) return { status: "unknown" };
      const recorded = db
        .query<{ parent: string | null }, [string, string]>(
          "SELECT parent FROM reservation_provision_attempts WHERE id=? AND revision=?",
        )
        .get(id, revision);
      if (recorded?.parent !== null && recorded?.parent !== result.parent)
        return { status: "unknown" };
      db.run(
        "UPDATE reservation_provision_attempts SET outcome='unknown',parent=? WHERE id=? AND revision=? AND requestId=?",
        [result.parent, id, revision, requestId],
      );
      const current = db
        .query<{ status: string; proposal: string }, [string, string]>(
          "SELECT p.status,p.proposal FROM reservation_proposal_current c JOIN reservation_proposals p ON p.id=c.id AND p.revision=c.revision WHERE c.id=? AND c.revision=?",
        )
        .get(id, revision);
      if (current?.status === "cancelled") {
        db.run(
          "UPDATE reservation_provision_attempts SET outcome='cancelled' WHERE id=? AND revision=? AND requestId=?",
          [id, revision, requestId],
        );
        return { status: "cancelled" };
      }

      if (
        !current ||
        current.status !== "parent_pending" ||
        current.proposal !== prepared.proposal
      )
        return { status: "unknown" };
      const slot = reservedSlot(db, p);
      if (!slot || Date.now() >= Date.parse(p.expiresAt))
        return { status: "unknown" };
      const reservation: Reservation = {
        id,
        revision,
        parent: result.parent,
        taskId: p.taskId,
        slotId: p.slotId,
        grant: p.grant,
        startsAt: slot.startsAt,
        endsAt: slot.endsAt,
        expiresAt: Date.parse(p.expiresAt),
        target: p.target,
        state: { kind: "approved" },
      };
      const approved = approveReservation(db, reservation, p.identities, null);
      if (!approved.ok) return { status: "unknown" };
      db.run(
        "UPDATE reservation_provision_attempts SET outcome='done' WHERE id=? AND revision=? AND requestId=?",
        [id, revision, requestId],
      );
      db.run(
        "UPDATE reservation_proposals SET status='ready' WHERE id=? AND revision=? AND status='parent_pending'",
        [id, revision],
      );
      return { status: "ready" };
    })
    .immediate();
};
