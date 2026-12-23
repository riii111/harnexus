import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { proposalWithinCandidate } from "./reservation-proposals.ts";

export const CONFIRMATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS reservation_confirmations (
 id TEXT NOT NULL, revision TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE,
 proposal TEXT NOT NULL, candidate TEXT NOT NULL, outcome TEXT NOT NULL,
 PRIMARY KEY(id, revision)
);`;

type ConfirmationResult = {
  requestId: string;
  reservationId: string;
  revision: string;
  decision: "confirmed" | "declined";
};
export type Confirmation = (request: {
  requestId: string;
  reservationId: string;
  revision: string;
  proposal: unknown;
}) => Promise<ConfirmationResult | null>;

type Current = { revision: string; proposal: string; status: string };
const current = (db: Database, id: string) =>
  db
    .query<Current, [string]>(
      "SELECT p.revision,p.proposal,p.status FROM reservation_proposals p JOIN reservation_proposal_current c ON p.id=c.id AND p.revision=c.revision WHERE p.id=?",
    )
    .get(id);

export const confirmReservationProposal = async (
  db: Database,
  id: string,
  revision: string,
  candidate: unknown,
  confirm: Confirmation | undefined,
): Promise<{ status: string }> => {
  if (db.inTransaction || !confirm) return { status: "unavailable" };
  const before = current(db, id);
  if (
    !before ||
    before.revision !== revision ||
    before.status !== "awaiting_confirmation"
  )
    return { status: "revision_changed" };
  const saved: unknown = JSON.parse(before.proposal);
  if (!proposalWithinCandidate(saved, candidate))
    return { status: "candidate_mismatch" };
  const expiry = Date.parse((saved as { expiresAt: string }).expiresAt);
  if (Date.now() >= expiry) return { status: "expired" };
  const requestId = randomUUID();
  const recorded = db
    .transaction(() => {
      const now = current(db, id);
      if (!now || JSON.stringify(now) !== JSON.stringify(before)) return false;
      if (
        db
          .query(
            "SELECT 1 FROM reservation_confirmations WHERE id=? AND revision=?",
          )
          .get(id, revision)
      )
        return false;
      db.run("INSERT INTO reservation_confirmations VALUES (?,?,?,?,?,?)", [
        id,
        revision,
        requestId,
        before.proposal,
        JSON.stringify(candidate),
        "pending",
      ]);
      return true;
    })
    .immediate();
  if (!recorded) return { status: "unknown" };
  let result: ConfirmationResult | null;
  try {
    result = await confirm({
      requestId,
      reservationId: id,
      revision,
      proposal: saved,
    });
  } catch {
    return { status: "unknown" };
  }

  if (db.inTransaction) return { status: "unknown" };

  if (
    !result ||
    result.requestId !== requestId ||
    result.reservationId !== id ||
    result.revision !== revision ||
    !["confirmed", "declined"].includes(result.decision)
  )
    return { status: "unknown" };
  return db
    .transaction(() => {
      const now = current(db, id);
      if (!now || JSON.stringify(now) !== JSON.stringify(before))
        return { status: "revision_changed" };
      if (Date.now() >= expiry) {
        db.run(
          "UPDATE reservation_confirmations SET outcome='expired' WHERE id=? AND revision=? AND requestId=? AND outcome='pending'",
          [id, revision, requestId],
        );
        return { status: "expired" };
      }

      const changed = db.run(
        "UPDATE reservation_confirmations SET outcome=? WHERE id=? AND revision=? AND requestId=? AND outcome='pending'",
        [result.decision, id, revision, requestId],
      );
      if (changed.changes !== 1) return { status: "unknown" };
      if (result.decision === "declined") return { status: "declined" };
      db.run(
        "UPDATE reservation_proposals SET status='parent_pending' WHERE id=? AND revision=? AND status='awaiting_confirmation'",
        [id, revision],
      );
      return { status: "parent_pending" };
    })
    .immediate();
};
