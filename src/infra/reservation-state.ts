import { validReservationPermissions } from "./reservation-policy.ts";

export type Reservation = {
  id: string;
  revision: string;
  parent: string;
  taskId: string;
  slotId: string;
  grant: {
    purpose: string;
    scope: string;
    repositories: string[];
    issues: string[];
    operations: string[];
  };
  startsAt: number;
  endsAt: number;
  expiresAt: number;
  target: "research" | "implementation" | "draft_pr";
  state:
    | { kind: "approved" }
    | { kind: "pending" }
    | { kind: "consumed"; generation: string }
    | { kind: "cancelled"; generation: string | null };
};

export type ConsumeCheck = {
  revision: string;
  caller: string;
  now: number;
  slot: { startsAt: number; endsAt: number; limit: number; used: number };
  occupied: boolean;
};

export const checkConsumption = (
  reservation: Reservation,
  check: ConsumeCheck,
) => {
  if (
    reservation.parent !== check.caller ||
    reservation.revision !== check.revision
  )
    return "identity_mismatch";
  if (reservation.state.kind === "consumed") return "already_consumed";
  if (reservation.state.kind === "cancelled") return "cancelled";
  if (reservation.state.kind !== "approved") return "not_approved";
  const { startsAt, endsAt, expiresAt } = reservation;
  const { now, slot } = check;
  if (
    !validReservationPermissions(
      reservation.target,
      reservation.grant.operations,
    ) ||
    ![startsAt, endsAt, expiresAt, now, slot.startsAt, slot.endsAt].every(
      Number.isSafeInteger,
    ) ||
    startsAt >= endsAt ||
    slot.startsAt !== startsAt ||
    slot.endsAt !== endsAt ||
    !Number.isSafeInteger(slot.limit) ||
    !Number.isSafeInteger(slot.used) ||
    slot.limit < 0 ||
    slot.used < 0 ||
    slot.used > slot.limit
  )
    return "invalid_window";
  if (now < startsAt || now >= endsAt || now >= expiresAt)
    return "outside_window";
  if (slot.used >= slot.limit) return "slot_full";
  if (check.occupied !== false) return "occupied_or_unknown";
  return "eligible";
};

export const cancelReservation = (reservation: Reservation): Reservation => ({
  ...reservation,
  state: {
    kind: "cancelled",
    generation:
      reservation.state.kind === "approved" ||
      reservation.state.kind === "pending"
        ? null
        : reservation.state.generation,
  },
});
