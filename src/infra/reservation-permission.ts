import type { Database } from "bun:sqlite";

import { z } from "zod";

import { parseJson } from "../lib/json.boundary.ts";
import { reservationPolicy } from "./reservation-policy.ts";

const inputSchema = z.strictObject({
  sourceThreadId: z.string().trim().min(1).max(256),
  operation: z.string().trim().min(1).max(256),
  repository: z.string().trim().min(1).max(256).nullable(),
});
export const reservationSchema = z.object({
  id: z.string().min(1),
  revision: z.string().min(1),
  parent: z.string().min(1),
  taskId: z.string().min(1),
  slotId: z.string().min(1),
  startsAt: z.number().int().safe(),
  endsAt: z.number().int().safe(),
  expiresAt: z.number().int().safe(),
  target: z.enum(["research", "implementation", "draft_pr"]),
  grant: z.object({
    purpose: z.string(),
    scope: z.string(),
    repositories: z.array(z.string()),
    issues: z.array(z.string()),
    operations: z.array(z.string()),
  }),
  state: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("approved") }),
    z.object({ kind: z.literal("pending") }),
    z.object({ kind: z.literal("consumed"), generation: z.string().min(1) }),
    z.object({
      kind: z.literal("cancelled"),
      generation: z.string().nullable(),
    }),
  ]),
});

type Decision = "allowed" | "denied" | "not_reserved" | "unknown";

export const reservationPermission = (
  db: Database,
  input: unknown,
  clock: () => Date = () => new Date(),
): { decision: Decision } => {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { decision: "unknown" };
  const { sourceThreadId: source, operation, repository } = parsed.data;
  const rows = db
    .query<{ id: string; parent: string; record: string }, []>(
      "SELECT id,parent,record FROM reservation_records",
    )
    .all();
  const reserved: z.infer<typeof reservationSchema>[] = [];
  for (const row of rows) {
    const result = reservationSchema.safeParse(
      parseJson(row.record).unwrapOr(null),
    );
    if (
      !result.success ||
      result.data.id !== row.id ||
      result.data.parent !== row.parent
    )
      return { decision: "unknown" };
    reserved.push(result.data);
  }

  const provisionTable = db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='reservation_provision_attempts'",
    )
    .get();
  const attempts = provisionTable
    ? db
        .query<{ outcome: string; parent: string | null }, []>(
          "SELECT outcome,parent FROM reservation_provision_attempts",
        )
        .all()
    : [];
  if (
    attempts.some(
      (attempt) =>
        !["sending", "unknown", "done", "cancelled"].includes(
          attempt.outcome,
        ) ||
        (attempt.outcome === "done" && !attempt.parent),
    )
  )
    return { decision: "unknown" };
  if (
    attempts.some(
      (attempt) => attempt.outcome === "cancelled" && attempt.parent === source,
    )
  )
    return { decision: "denied" };
  const unresolved = attempts.some(
    (attempt) =>
      ["sending", "unknown"].includes(attempt.outcome) ||
      (attempt.outcome === "cancelled" && attempt.parent !== null) ||
      (attempt.outcome === "done" &&
        !reserved.some((item) => item.parent === attempt.parent)),
  );
  const matches = reserved.flatMap((reservation) => {
    if (reservation.parent === source)
      return [
        { reservation, generation: null as string | null, verified: true },
      ];
    const bindings = db
      .query<{ generation: string; child: number }, [string, string]>(
        "SELECT generation,child FROM sources WHERE parent=? AND source=?",
      )
      .all(reservation.parent, source);
    return bindings.map((binding) => {
      const verified =
        binding.child === 1 &&
        db
          .query(`WITH RECURSIVE descendants(threadId) AS (
        SELECT ?
        UNION
        SELECT h.child FROM delegate_handoffs h
        JOIN deliveries d USING(parent,generation,eventId)
        JOIN sources s ON s.parent=h.parent AND s.generation=h.generation AND s.source=h.child AND s.child=1
        JOIN descendants p ON p.threadId=d.caller
        WHERE h.parent=? AND h.generation=? AND h.child IS NOT NULL
          AND d.kind='delegate' AND d.outcome IN ('done','recovered')
      ) SELECT 1 FROM descendants WHERE threadId=? LIMIT 1`)
          .get(
            reservation.parent,
            reservation.parent,
            binding.generation,
            source,
          ) !== null;
      return { reservation, generation: binding.generation, verified };
    });
  });
  if (matches.length === 0) {
    // An unknown source may be an unrecorded descendant while a reserved parent exists.
    return {
      decision:
        reserved.length === 0 && !unresolved ? "not_reserved" : "unknown",
    };
  }

  if (matches.length !== 1 || !matches[0]!.verified)
    return { decision: "unknown" };
  const match = matches[0]!;
  const reservation = match.reservation;
  if (reservation.state.kind !== "consumed") return { decision: "denied" };
  if (
    match.generation !== null &&
    match.generation !== reservation.state.generation
  )
    return { decision: "denied" };
  const grant = db
    .query<
      { active: number; generation: string; expires: number | null },
      [string]
    >("SELECT active,generation,expires FROM registrations WHERE threadId=?")
    .get(reservation.parent);
  const now = clock();
  if (!Number.isFinite(now.getTime())) return { decision: "unknown" };
  if (
    !grant ||
    grant.active !== 1 ||
    grant.generation !== reservation.state.generation ||
    (grant.expires !== null && grant.expires <= now.getTime())
  )
    return { decision: "denied" };
  if (
    repository === null ||
    !["research", "implementation", "draft_pr", "github_write"].includes(
      operation,
    )
  )
    return { decision: "denied" };
  const allowed = reservationPolicy(() => now).operation(reservation, {
    operation,
    repository,
    context: {
      parent: reservation.parent,
      generation: reservation.state.generation,
      source,
      active: true,
      childOfParent: source !== reservation.parent,
      scopeAllowed: reservation.grant.repositories.some(
        (repo) => repo.toLowerCase() === repository.toLowerCase(),
      ),
    },
  });
  return { decision: allowed ? "allowed" : "denied" };
};
