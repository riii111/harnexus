import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { reservationPolicy } from "./reservation-policy.ts";
import type { Reservation } from "./reservation-state.ts";
import {
  admitReservationNotification,
  consumeReservation,
  findReservation,
  reservationNotificationStatus,
} from "./reservation-store.ts";

type Observation = {
  reservationId: string;
  revision: string;
  validUntil: number;
  clear: boolean;
};
type Host = {
  clock: () => Date;
  observe?: (reservation: Reservation) => Promise<Observation | null>;
};
type Answer = { ok: true; generation: string } | { ok: false; reason: string };

export const admitVerifiedNotification = (
  db: Database,
  id: string,
  revision: string,
  clock: () => Date,
) =>
  db
    .transaction(() => {
      const reservation = findReservation(db, id);
      if (reservation === null || reservation.revision !== revision)
        return { ok: false, reason: "revision_changed" } as const;
      if (!reservationPolicy(clock).start(reservation, reservation.parent))
        return { ok: false, reason: "expired_or_not_permitted" } as const;
      const prior = reservationNotificationStatus(db, id, revision);
      if (prior?.outcome === "not_sent") {
        db.run(
          "UPDATE reservation_notifications SET outcome='pending' WHERE id=? AND revision=? AND outcome='not_sent'",
          [id, revision],
        );
        return { ok: true } as const;
      }

      return admitReservationNotification(db, id, revision);
    })
    .immediate();

export const beginVerifiedNotification = <T>(
  db: Database,
  id: string,
  revision: string,
  clock: () => Date,
  send: () => T,
): { ok: true; value: T } | { ok: false; reason: string } =>
  db
    .transaction(() => {
      const reservation = findReservation(db, id);
      if (
        reservation === null ||
        reservation.revision !== revision ||
        !reservationPolicy(clock).start(reservation, reservation.parent)
      )
        return { ok: false, reason: "expired_or_not_permitted" } as const;
      if (
        reservationNotificationStatus(db, id, revision)?.outcome !== "pending"
      )
        return { ok: false, reason: "not_pending" } as const;
      db.run(
        "UPDATE reservation_notifications SET outcome='sending' WHERE id=? AND revision=? AND outcome='pending'",
        [id, revision],
      );
      try {
        return { ok: true, value: send() } as const;
      } catch {
        return { ok: false, reason: "delivery_unknown" } as const;
      }
    })
    .immediate();

export const checkReservedOperation = (
  db: Database,
  id: string,
  source: string,
  operation: string,
  repository: string,
  clock: () => Date,
  scope:
    | ((
        reservation: Reservation,
        operation: string,
        repository: string,
      ) => boolean)
    | undefined,
): boolean =>
  db
    .transaction(() => {
      const reservation = findReservation(db, id);
      if (!reservation || reservation.state.kind !== "consumed" || !scope)
        return false;
      const generation = reservation.state.generation;
      const grant = db
        .query<
          { active: number; expires: number | null; generation: string },
          [string]
        >(
          "SELECT active,expires,generation FROM registrations WHERE threadId=?",
        )
        .get(reservation.parent);
      const now = clock();
      if (
        !grant ||
        grant.active !== 1 ||
        grant.generation !== generation ||
        (grant.expires !== null && grant.expires <= now.getTime())
      )
        return false;
      const child =
        db
          .query(
            "SELECT 1 FROM sources WHERE parent=? AND generation=? AND source=? AND child=1",
          )
          .get(reservation.parent, generation, source) !== null;
      return reservationPolicy(() => now).operation(reservation, {
        operation,
        repository,
        context: {
          parent: reservation.parent,
          generation,
          source,
          active: true,
          childOfParent: child,
          scopeAllowed: scope(reservation, operation, repository) === true,
        },
      });
    })
    .immediate();

export const consumeVerifiedReservation = async (
  db: Database,
  id: string,
  revision: string,
  caller: string,
  host: Host,
): Promise<Answer> => {
  const before = findReservation(db, id);
  if (before === null) return { ok: false, reason: "not_found" };
  if (!host.observe) return { ok: false, reason: "observation_unavailable" };
  let observation: Observation | null;
  try {
    observation = await host.observe(before);
  } catch {
    return { ok: false, reason: "observation_unavailable" };
  }

  if (
    observation === null ||
    observation.clear !== true ||
    observation.reservationId !== id ||
    observation.revision !== revision ||
    !Number.isSafeInteger(observation.validUntil)
  )
    return { ok: false, reason: "observation_unavailable" };
  const snapshot = JSON.stringify(before);
  return db
    .transaction((): Answer => {
      const current = findReservation(db, id);
      if (
        current === null ||
        JSON.stringify(current) !== snapshot ||
        current.revision !== revision
      )
        return { ok: false, reason: "revision_changed" };
      const now = host.clock();
      if (
        !reservationPolicy(() => now).start(current, caller) ||
        now.getTime() >= observation.validUntil
      )
        return { ok: false, reason: "expired_or_not_permitted" };
      const notification = reservationNotificationStatus(db, id, revision);
      if (
        !notification ||
        !["pending", "sending", "done", "unknown"].includes(
          notification.outcome,
        )
      )
        return { ok: false, reason: "notification_unavailable" };
      const rows = db
        .query<{ threadId: string; config: string }, []>(
          "SELECT threadId,config FROM registrations WHERE active=1",
        )
        .all();
      for (const row of rows) {
        const config: unknown = JSON.parse(row.config);
        if (
          !config ||
          typeof config !== "object" ||
          !("repositories" in config) ||
          !Array.isArray(config.repositories) ||
          !config.repositories.every(
            (repo: unknown) => typeof repo === "string",
          )
        )
          return { ok: false, reason: "manual_registration_unknown" };
        const repositories = config.repositories as string[];
        if (
          row.threadId === caller ||
          repositories.length === 0 ||
          repositories.some((repo) =>
            current.grant.repositories.some(
              (allowed) => allowed.toLowerCase() === repo.toLowerCase(),
            ),
          )
        )
          return { ok: false, reason: "active_registration_conflict" };
      }

      const generation = randomUUID();
      const result = consumeReservation(
        db,
        id,
        { revision, caller, now: now.getTime(), occupied: false },
        generation,
        (db, reservation, generation) => {
          const expiresAt = new Date(reservation.expiresAt).toISOString();
          const { purpose, scope, repositories, issues } = reservation.grant;
          db.run("INSERT INTO registrations VALUES (?,?,1,?,?)", [
            reservation.parent,
            generation,
            JSON.stringify({ purpose, scope, repositories, issues, expiresAt }),
            reservation.expiresAt,
          ]);
        },
      );
      return result.ok ? { ok: true, generation } : result;
    })
    .immediate();
};
