import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { reservationKey, reservationTaskId } from "./reservation-identity.ts";
import { reservationSchema } from "./reservation-permission.ts";
import { validReservationPermissions } from "./reservation-policy.ts";
import {
  cancelApprovedReservation,
  cancelConsumedReservation,
  findReservation,
  suspendApprovedReservation,
} from "./reservation-store.ts";

export const PROPOSAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS reservation_proposals (
 id TEXT NOT NULL, revision TEXT NOT NULL, proposal TEXT NOT NULL, status TEXT NOT NULL,
 PRIMARY KEY(id, revision)
);
CREATE TABLE IF NOT EXISTS reservation_proposal_current (
 id TEXT PRIMARY KEY, revision TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reservation_proposal_operations (
 operationId TEXT PRIMARY KEY, request TEXT NOT NULL, id TEXT NOT NULL, revision TEXT NOT NULL
);`;

const id = z.string().trim().min(1).max(256);
const instant = z.iso.datetime({ offset: true });
export const proposalSchema = z.strictObject({
  taskId: id,
  identities: z.array(id).min(1).max(100),
  slotId: id,
  startsAt: instant,
  endsAt: instant,
  expiresAt: instant,
  slotLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  continuationLimit: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER),
  stopCondition: z.string().trim().min(1).max(4096),
  target: z.enum(["research", "implementation", "draft_pr"]),
  grant: z.strictObject({
    purpose: z.string().trim().min(1).max(4096),
    scope: z.string().trim().min(1).max(4096),
    repositories: z.array(id).max(100),
    issues: z.array(id).max(100),
    operations: z.array(id).min(1).max(100),
  }),
});
export const candidateSchema = z.strictObject({
  taskId: id,
  identities: z.array(id).min(1).max(100),
  repositories: z.array(id).min(1).max(100),
  issues: z.array(id).max(100),
  operations: z.array(id).min(1).max(100),
  slotId: id,
  startsAt: instant,
  endsAt: instant,
  slotLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  continuationLimit: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER),
});

export const proposalWithinCandidate = (
  input: unknown,
  allowed: unknown,
): boolean => {
  const parsed = proposalSchema.safeParse(input);
  const trusted = candidateSchema.safeParse(allowed);
  if (!parsed.success || !trusted.success) return false;
  const p = parsed.data;
  const c = trusted.data;
  const identities = p.identities.map(reservationKey);
  const permittedIdentities = c.identities.map(reservationKey);
  const subset = (values: string[], permitted: string[]) =>
    values.every((value) =>
      permitted.some((item) => item.toLowerCase() === value.toLowerCase()),
    );
  return (
    p.taskId === c.taskId &&
    p.slotId === c.slotId &&
    Date.parse(p.startsAt) === Date.parse(c.startsAt) &&
    Date.parse(p.endsAt) === Date.parse(c.endsAt) &&
    p.slotLimit === c.slotLimit &&
    p.continuationLimit <= c.continuationLimit &&
    Date.parse(p.startsAt) < Date.parse(p.endsAt) &&
    Date.parse(p.startsAt) < Date.parse(p.expiresAt) &&
    p.grant.repositories.length > 0 &&
    !permittedIdentities.includes(null) &&
    new Set(identities).size === identities.length &&
    new Set(permittedIdentities).size === permittedIdentities.length &&
    identities.length === permittedIdentities.length &&
    identities.every(
      (key) => key !== null && permittedIdentities.includes(key),
    ) &&
    identities.some(
      (key) => key !== null && reservationTaskId(key) === c.taskId,
    ) &&
    subset(p.grant.repositories, c.repositories) &&
    subset(p.grant.issues, c.issues) &&
    subset(p.grant.operations, c.operations) &&
    validReservationPermissions(p.target, p.grant.operations)
  );
};

const propose = z.strictObject({
  operationId: id,
  reservationId: id,
  expectedRevision: id.nullable(),
  proposal: proposalSchema,
});
const cancel = z.strictObject({
  operationId: id,
  reservationId: id,
  revision: id,
});
const status = z.union([
  z.strictObject({ operationId: id }),
  z.strictObject({ reservationId: id }),
]);

type Row = { id: string; revision: string; status: string; proposal: string };
const current = (db: Database, reservationId: string) =>
  db
    .query<Row, [string]>(
      "SELECT p.id,p.revision,p.status,p.proposal FROM reservation_proposals p JOIN reservation_proposal_current c ON c.id=p.id AND c.revision=p.revision WHERE p.id=?",
    )
    .get(reservationId);
const tableExists = (db: Database, name: string) =>
  db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(name) !== null;

const supersedesRevision = (
  db: Database,
  id: string,
  latest: string,
  previous: string,
): boolean => {
  const seen = new Set<string>();
  let revision = latest;
  while (revision !== previous && seen.size < 1000) {
    if (seen.has(revision)) return false;
    seen.add(revision);
    const event = db
      .query<{ request: string }, [string, string]>(
        "SELECT request FROM reservation_proposal_operations WHERE id=? AND revision=? ORDER BY rowid LIMIT 1",
      )
      .get(id, revision);
    const stored = db
      .query<{ proposal: string }, [string, string]>(
        "SELECT proposal FROM reservation_proposals WHERE id=? AND revision=?",
      )
      .get(id, revision);
    if (!event || !stored) return false;
    const value = parseJson(event.request).unwrapOr(null);
    if (!isObject(value) || value.op !== "propose") return false;
    const entry = propose.safeParse(value.data);
    const proposal = proposalSchema.safeParse(
      parseJson(stored.proposal).unwrapOr(null),
    );
    if (
      !entry.success ||
      !proposal.success ||
      entry.data.reservationId !== id ||
      !isDeepStrictEqual(entry.data.proposal, proposal.data) ||
      entry.data.expectedRevision === null
    )
      return false;
    revision = entry.data.expectedRevision;
  }

  return revision === previous;
};

const cancelledCurrentRevision = (
  db: Database,
  id: string,
  revision: string,
): boolean => {
  const events = db
    .query<{ request: string }, [string, string]>(
      "SELECT request FROM reservation_proposal_operations WHERE id=? AND revision=?",
    )
    .all(id, revision);
  return events.some(({ request }) => {
    const value = parseJson(request).unwrapOr(null);
    if (!isObject(value) || value.op !== "cancel") return false;
    const entry = cancel.safeParse(value.data);
    return (
      entry.success &&
      entry.data.reservationId === id &&
      entry.data.revision === revision
    );
  });
};

const effectiveStatus = (db: Database, row: Row) => {
  if (tableExists(db, "reservation_records")) {
    const record = db
      .query<{ record: string }, [string]>(
        "SELECT record FROM reservation_records WHERE id=?",
      )
      .get(row.id);
    const value: unknown = record ? JSON.parse(record.record) : null;
    if (
      row.status === "ready" &&
      (!isObject(value) ||
        value.revision !== row.revision ||
        !isObject(value.state) ||
        !["approved", "consumed", "cancelled"].includes(
          String(value.state.kind),
        ))
    )
      return "unknown";
    if (
      isObject(value) &&
      value.revision === row.revision &&
      isObject(value.state)
    ) {
      if (value.state.kind === "consumed") return "consumed";
      if (value.state.kind === "cancelled")
        return value.state.generation === null ? "cancelled" : "stopped";
    }
  } else if (row.status === "ready") return "unknown";
  if (row.status === "ready" && tableExists(db, "reservation_notifications")) {
    const notification = db
      .query<{ outcome: string }, [string, string]>(
        "SELECT outcome FROM reservation_notifications WHERE id=? AND revision=?",
      )
      .get(row.id, row.revision);
    if (notification && notification.outcome !== "not_sent") return "unknown";
  }

  if (
    row.status === "awaiting_confirmation" &&
    tableExists(db, "reservation_confirmations")
  ) {
    const confirmation = db
      .query<{ proposal: string; outcome: string }, [string, string]>(
        "SELECT proposal,outcome FROM reservation_confirmations WHERE id=? AND revision=?",
      )
      .get(row.id, row.revision);
    if (confirmation) {
      if (confirmation.proposal !== row.proposal) return "unknown";
      if (confirmation.outcome === "declined") return "declined";
      if (confirmation.outcome === "expired") return "expired";
      return "unknown";
    }
  }

  if (
    (row.status === "awaiting_confirmation" ||
      row.status === "parent_pending" ||
      row.status === "ready") &&
    Date.parse(
      proposalSchema.parse(JSON.parse(row.proposal) as unknown).expiresAt,
    ) <= Date.now()
  )
    return "expired";
  if (
    (row.status === "parent_pending" || row.status === "cancelled") &&
    tableExists(db, "reservation_provision_attempts") &&
    db
      .query(
        "SELECT 1 FROM reservation_provision_attempts WHERE id=? AND revision=? AND outcome IN ('sending','unknown')",
      )
      .get(row.id, row.revision)
  )
    return "unknown";
  return row.status;
};

const answer = (db: Database, operationId: string, row: Row) => ({
  operationId,
  reservationId: row.id,
  revision: row.revision,
  status: effectiveStatus(db, row),
});

export const proposalOperation = (
  db: Database,
  op: "propose" | "cancel" | "status" | "get",
  input: unknown,
): object => {
  if (op === "get") {
    const parsed = z.strictObject({ reservationId: id }).safeParse(input);
    if (!parsed.success) return { error: "invalid" };
    const row = current(db, parsed.data.reservationId);
    if (!row) return { error: "not_found" };
    const p = proposalSchema.safeParse(JSON.parse(row.proposal));
    if (!p.success) return { error: "unknown" };
    const response = {
      reservationId: row.id,
      revision: row.revision,
      status: effectiveStatus(db, row),
      proposal: p.data,
      parentThreadId: null as string | null,
      generation: null as string | null,
    };
    const stored = db
      .query<{ parent: string; record: string }, [string]>(
        "SELECT parent,record FROM reservation_records WHERE id=?",
      )
      .get(row.id);
    if (!stored) return response;
    const record = reservationSchema.safeParse(JSON.parse(stored.record));
    if (
      record.success &&
      record.data.id === row.id &&
      record.data.parent === stored.parent &&
      record.data.taskId === p.data.taskId &&
      record.data.revision !== row.revision &&
      record.data.state.kind === "pending" &&
      ["awaiting_confirmation", "parent_pending"].includes(row.status) &&
      supersedesRevision(db, row.id, row.revision, record.data.revision)
    )
      return { ...response, parentThreadId: stored.parent };
    if (
      record.success &&
      record.data.id === row.id &&
      record.data.parent === stored.parent &&
      record.data.taskId === p.data.taskId &&
      record.data.revision !== row.revision &&
      record.data.state.kind === "cancelled" &&
      record.data.state.generation === null &&
      row.status === "cancelled" &&
      cancelledCurrentRevision(db, row.id, row.revision) &&
      supersedesRevision(db, row.id, row.revision, record.data.revision)
    )
      return { ...response, parentThreadId: stored.parent };
    if (
      !record.success ||
      record.data.id !== row.id ||
      record.data.revision !== row.revision ||
      record.data.parent !== stored.parent ||
      record.data.taskId !== p.data.taskId ||
      record.data.slotId !== p.data.slotId ||
      record.data.target !== p.data.target ||
      record.data.startsAt !== Date.parse(p.data.startsAt) ||
      record.data.endsAt !== Date.parse(p.data.endsAt) ||
      record.data.expiresAt !== Date.parse(p.data.expiresAt) ||
      !isDeepStrictEqual(record.data.grant, p.data.grant)
    )
      return { ...response, status: "unknown" };
    const state = record.data.state;
    const generation =
      state.kind === "consumed" || state.kind === "cancelled"
        ? state.generation
        : null;
    if (generation !== null) {
      const report = db
        .query<
          { parent: string; generation: string; taskId: string },
          [string]
        >(
          "SELECT parent,generation,taskId FROM reservation_main_reports WHERE id=?",
        )
        .get(row.id);
      if (
        !report ||
        report.parent !== stored.parent ||
        report.generation !== generation ||
        report.taskId !== p.data.taskId
      )
        return { ...response, status: "unknown" };
    }

    return { ...response, parentThreadId: stored.parent, generation };
  }

  if (op === "status") {
    const parsed = status.safeParse(input);
    if (!parsed.success) return { error: "invalid" };
    if ("reservationId" in parsed.data) {
      const row = current(db, parsed.data.reservationId);
      if (!row) return { error: "not_found" };
      const event = db
        .query<{ operationId: string }, [string, string]>(
          "SELECT operationId FROM reservation_proposal_operations WHERE id=? AND revision=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(row.id, row.revision);
      return event ? answer(db, event.operationId, row) : { error: "unknown" };
    }

    const event = db
      .query<{ id: string; revision: string }, [string]>(
        "SELECT id,revision FROM reservation_proposal_operations WHERE operationId=?",
      )
      .get(parsed.data.operationId);
    if (!event) return { error: "not_found" };
    const row = current(db, event.id);
    return row && row.revision === event.revision
      ? answer(db, parsed.data.operationId, row)
      : {
          operationId: parsed.data.operationId,
          reservationId: event.id,
          revision: event.revision,
          status: "unknown",
        };
  }

  const parsed =
    op === "propose" ? propose.safeParse(input) : cancel.safeParse(input);
  if (!parsed.success) return { error: "invalid" };
  const data = parsed.data;
  const encoded = JSON.stringify({ op, data });
  return db
    .transaction(() => {
      const previous = db
        .query<{ request: string; id: string; revision: string }, [string]>(
          "SELECT request,id,revision FROM reservation_proposal_operations WHERE operationId=?",
        )
        .get(data.operationId);
      if (previous) {
        if (previous.request !== encoded)
          return { error: "operation_conflict" };
        const row = current(db, previous.id);
        return row && row.revision === previous.revision
          ? answer(db, data.operationId, row)
          : {
              operationId: data.operationId,
              reservationId: previous.id,
              revision: previous.revision,
              status: "unknown",
            };
      }

      const row = current(db, data.reservationId);
      if (op === "propose" && "proposal" in data) {
        if ((row?.revision ?? null) !== data.expectedRevision)
          return { error: "revision_changed" };
        if (
          row &&
          !["awaiting_confirmation", "parent_pending", "ready"].includes(
            row.status,
          )
        )
          return { error: "invalid_state" };
        if (
          row?.status === "parent_pending" &&
          tableExists(db, "reservation_provision_attempts") &&
          db
            .query(
              "SELECT 1 FROM reservation_provision_attempts WHERE id=? AND revision=? AND outcome IN ('sending','unknown')",
            )
            .get(row.id, row.revision)
        )
          return { error: "unknown" };
        const p = data.proposal;
        if (
          row &&
          proposalSchema.parse(JSON.parse(row.proposal) as unknown).taskId !==
            p.taskId
        )
          return { error: "task_changed" };
        const keys = p.identities.map(reservationKey);
        if (
          keys.some((key) => key === null) ||
          new Set(keys).size !== keys.length ||
          !keys.some(
            (key) => key !== null && reservationTaskId(key) === p.taskId,
          ) ||
          !validReservationPermissions(p.target, p.grant.operations) ||
          Date.parse(p.startsAt) >= Date.parse(p.endsAt) ||
          Date.parse(p.startsAt) >= Date.parse(p.expiresAt)
        )
          return { error: "invalid" };
        if (row?.status === "ready") {
          if (!tableExists(db, "reservation_records"))
            return { error: "unknown" };
          const suspended = suspendApprovedReservation(
            db,
            row.id,
            row.revision,
          );
          if (!suspended.ok) return { error: suspended.reason };
        }

        const revision = randomUUID();
        db.run("INSERT INTO reservation_proposals VALUES (?,?,?,?)", [
          data.reservationId,
          revision,
          JSON.stringify(p),
          "awaiting_confirmation",
        ]);
        db.run(
          "INSERT INTO reservation_proposal_current VALUES (?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision",
          [data.reservationId, revision],
        );
        db.run("INSERT INTO reservation_proposal_operations VALUES (?,?,?,?)", [
          data.operationId,
          encoded,
          data.reservationId,
          revision,
        ]);
        return answer(db, data.operationId, {
          id: data.reservationId,
          revision,
          status: "awaiting_confirmation",
          proposal: JSON.stringify(p),
        });
      }

      if (op === "cancel" && "revision" in data) {
        if (!row) return { error: "not_found" };
        if (row.revision !== data.revision)
          return { error: "revision_changed" };
        let nextStatus = "cancelled";
        if (
          (row.status === "awaiting_confirmation" ||
            row.status === "parent_pending") &&
          tableExists(db, "reservation_records")
        ) {
          const held = findReservation(db, row.id);
          if (
            held?.state.kind === "pending" &&
            !cancelApprovedReservation(db, row.id, held.revision).ok
          )
            return { error: "unknown" };
        }

        if (row.status === "ready") {
          if (!tableExists(db, "reservation_records"))
            return { error: "unknown" };
          const reservation = findReservation(db, row.id);
          if (!reservation || reservation.revision !== row.revision)
            return { error: "unknown" };
          if (reservation.state.kind === "consumed") {
            const grant = db
              .query<{ active: number }, [string, string]>(
                "SELECT active FROM registrations WHERE threadId=? AND generation=?",
              )
              .get(reservation.parent, reservation.state.generation);
            if (!grant || grant.active !== 1) return { error: "unknown" };
            const stopped = cancelConsumedReservation(
              db,
              row.id,
              row.revision,
              (store, parent, generation) => {
                store.run(
                  "UPDATE registrations SET active=0 WHERE threadId=? AND generation=?",
                  [parent, generation],
                );
              },
            );
            if (!stopped.ok) return { error: "unknown" };
            nextStatus = "stopped";
          } else if (reservation.state.kind === "approved") {
            if (!cancelApprovedReservation(db, row.id, row.revision).ok)
              return { error: "unknown" };
          } else if (reservation.state.kind === "cancelled") {
            nextStatus =
              reservation.state.generation === null ? "cancelled" : "stopped";
          } else return { error: "unknown" };
        }

        if (
          row.status !== "awaiting_confirmation" &&
          row.status !== "parent_pending" &&
          row.status !== "ready" &&
          row.status !== "cancelled" &&
          row.status !== "stopped"
        )
          return { error: "invalid_state" };
        db.run(
          "UPDATE reservation_proposals SET status=? WHERE id=? AND revision=?",
          [
            row.status === "stopped" ? "stopped" : nextStatus,
            row.id,
            row.revision,
          ],
        );
        db.run("INSERT INTO reservation_proposal_operations VALUES (?,?,?,?)", [
          data.operationId,
          encoded,
          row.id,
          row.revision,
        ]);
        return answer(db, data.operationId, {
          ...row,
          status: row.status === "stopped" ? "stopped" : nextStatus,
        });
      }

      return { error: "invalid" };
    })
    .immediate();
};
