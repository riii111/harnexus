import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import {
  confirmReservationProposal,
  type Confirmation,
} from "./reservation-confirmation.boundary.ts";
import type { candidateSchema } from "./reservation-proposals.ts";
import {
  proposalOperation,
  proposalSchema,
  proposalWithinCandidate,
} from "./reservation-proposals.ts";
import {
  provisionReservationParent,
  type Provisioner,
} from "./reservation-provision.boundary.ts";
import { registerReservationSlot } from "./reservation-store.ts";

const requestSchema = z.strictObject({
  reservationId: z.string().trim().min(1).max(256),
  revision: z.string().trim().min(1).max(256),
});
const savedSchema = z.object({
  reservationId: z.string(),
  revision: z.string(),
  status: z.string(),
  proposal: proposalSchema,
});
type Candidate = z.infer<typeof candidateSchema>;

type Host = {
  candidate: (taskId: string, slotId: string) => Promise<Candidate | null>;
  confirm: Confirmation;
  provision: Provisioner;
};

export const prepareReservation = async (
  db: Database,
  input: unknown,
  host: Host,
): Promise<{ status: string }> => {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success || db.inTransaction) return { status: "unknown" };
  const { reservationId, revision } = parsed.data;
  const saved = savedSchema.safeParse(
    proposalOperation(db, "get", { reservationId }),
  );
  if (!saved.success || saved.data.revision !== revision)
    return { status: "unknown" };
  const { proposal, status } = saved.data;
  if (!["awaiting_confirmation", "parent_pending"].includes(status))
    return { status };
  const candidate = await host.candidate(proposal.taskId, proposal.slotId);
  if (!candidate || !proposalWithinCandidate(proposal, candidate))
    return { status: "candidate_unavailable" };
  const slotStatus = db
    .transaction(() => {
      const current = savedSchema.safeParse(
        proposalOperation(db, "get", { reservationId }),
      );
      if (!current.success || !isDeepStrictEqual(current.data, saved.data))
        return "revision_changed";
      const existing = db
        .query<
          { startsAt: number; endsAt: number; capacity: number },
          [string]
        >("SELECT startsAt,endsAt,capacity FROM reservation_slots WHERE id=?")
        .get(candidate.slotId);
      if (!existing) {
        const created = registerReservationSlot(db, {
          id: candidate.slotId,
          startsAt: Date.parse(candidate.startsAt),
          endsAt: Date.parse(candidate.endsAt),
          capacity: candidate.slotLimit,
        });
        if (!created.ok) return "slot_unavailable";
      } else if (
        existing.startsAt !== Date.parse(candidate.startsAt) ||
        existing.endsAt !== Date.parse(candidate.endsAt) ||
        existing.capacity !== candidate.slotLimit
      )
        return "slot_unavailable";
      return null;
    })
    .immediate();
  if (slotStatus !== null) return { status: slotStatus };
  if (status === "awaiting_confirmation") {
    const confirmation = await confirmReservationProposal(
      db,
      reservationId,
      revision,
      candidate,
      host.confirm,
    );
    if (confirmation.status !== "parent_pending") return confirmation;
  }

  return provisionReservationParent(
    db,
    reservationId,
    revision,
    host.provision,
  );
};
