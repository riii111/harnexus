import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { reservationObservations } from "./reservation-observation.boundary.ts";
import { reservationPolicy } from "./reservation-policy.ts";
import type { Reservation } from "./reservation-state.ts";
import {
  admitReservationNotification,
  consumeReservation,
  findReservation,
  reservationMayOverlap,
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

export const reservationHost = (db: Database): Host => {
  const observations = reservationObservations();
  return {
    clock: () => new Date(),
    observe: (reservation) => observations.observe(db, reservation),
  };
};

type Answer = { ok: true; generation: string } | { ok: false; reason: string };

const withObservation = async <T extends { ok: boolean }>(
  db: Database,
  id: string,
  revision: string,
  host: Host,
  use: (check: () => string | null) => T,
): Promise<T | { ok: false; reason: string }> => {
  const before = findReservation(db, id);
  if (!before || before.revision !== revision)
    return { ok: false, reason: "revision_changed" };
  if (!host.observe || db.inTransaction)
    return { ok: false, reason: "observation_unavailable" };
  let observation: Observation | null;
  try {
    observation = await host.observe(before);
  } catch {
    return { ok: false, reason: "observation_unavailable" };
  }

  if (db.inTransaction) return { ok: false, reason: "outer_transaction" };

  if (
    !observation ||
    observation.clear !== true ||
    observation.reservationId !== id ||
    observation.revision !== revision ||
    !Number.isSafeInteger(observation.validUntil)
  )
    return { ok: false, reason: "observation_unavailable" };
  const snapshot = JSON.stringify(before);
  const check = () => {
    const current = findReservation(db, id);
    if (!current || JSON.stringify(current) !== snapshot)
      return "revision_changed";
    const now = host.clock();
    if (
      !reservationPolicy(() => now).start(current, current.parent) ||
      now.getTime() >= observation.validUntil
    )
      return "expired_or_not_permitted";
    const slot = db
      .query<
        { startsAt: number; endsAt: number; capacity: number; used: number },
        [string]
      >(
        "SELECT startsAt,endsAt,capacity,used FROM reservation_slots WHERE id=?",
      )
      .get(current.slotId);
    if (
      !slot ||
      slot.startsAt !== current.startsAt ||
      slot.endsAt !== current.endsAt ||
      !Number.isSafeInteger(slot.used) ||
      !Number.isSafeInteger(slot.capacity) ||
      slot.used < 0 ||
      slot.used >= slot.capacity
    )
      return "slot_unavailable";
    return registrationConflict(db, current);
  };

  return use(check);
};

const registrationConflict = (
  db: Database,
  current: Reservation,
): string | null => {
  if (
    db.query("SELECT 1 FROM registrations WHERE threadId=?").get(current.parent)
  )
    return "parent_unavailable";
  const rows = db
    .query<{ config: string }, []>(
      "SELECT config FROM registrations WHERE active=1",
    )
    .all();
  for (const row of rows) {
    const config: unknown = JSON.parse(row.config);
    if (
      !config ||
      typeof config !== "object" ||
      !("repositories" in config) ||
      !Array.isArray(config.repositories) ||
      !config.repositories.every((x: unknown) => typeof x === "string") ||
      !("issues" in config) ||
      !Array.isArray(config.issues) ||
      !config.issues.every((x: unknown) => typeof x === "string")
    )
      return "manual_registration_unknown";
    if (
      reservationMayOverlap(
        db,
        current,
        config.repositories as string[],
        config.issues as string[],
      )
    )
      return "active_registration_conflict";
  }

  return null;
};

export const admitVerifiedNotification = (
  db: Database,
  id: string,
  revision: string,
  host: Host,
) =>
  withObservation(db, id, revision, host, (check) =>
    db
      .transaction(() => {
        const failure = check();
        if (failure) return { ok: false, reason: failure } as const;
        const prior = reservationNotificationStatus(db, id, revision);
        if (prior?.outcome === "not_sent") {
          db.run(
            "UPDATE reservation_notifications SET outcome='pending',attempt=attempt+1 WHERE id=? AND revision=? AND outcome='not_sent'",
            [id, revision],
          );
          return { ok: true } as const;
        }

        return admitReservationNotification(db, id, revision);
      })
      .immediate(),
  );

export const beginVerifiedNotification = async <T>(
  db: Database,
  id: string,
  revision: string,
  host: Host,
  send: () => T,
): Promise<
  { ok: true; value: T; attempt: number } | { ok: false; reason: string }
> => {
  if (db.inTransaction) return { ok: false, reason: "outer_transaction" };
  return withObservation(db, id, revision, host, (check) => {
    const admitted = db
      .transaction(() => {
        const failure = check();
        if (failure) return { ok: false, reason: failure } as const;
        const status = reservationNotificationStatus(db, id, revision);
        if (status?.outcome !== "pending")
          return { ok: false, reason: "not_pending" } as const;
        db.run(
          "UPDATE reservation_notifications SET outcome='sending' WHERE id=? AND revision=? AND outcome='pending'",
          [id, revision],
        );
        return { ok: true, attempt: status.attempt } as const;
      })
      .immediate();
    if (!admitted.ok) return admitted;
    return db
      .transaction(() => {
        const currentAttempt = reservationNotificationStatus(db, id, revision);
        if (
          currentAttempt?.outcome !== "sending" ||
          currentAttempt.attempt !== admitted.attempt
        )
          return { ok: false, reason: "attempt_changed" } as const;
        const failure = check();
        if (failure) {
          db.run(
            "UPDATE reservation_notifications SET outcome='not_sent' WHERE id=? AND revision=? AND attempt=? AND outcome='sending'",
            [id, revision, admitted.attempt],
          );
          return { ok: false, reason: failure } as const;
        }

        try {
          return {
            ok: true,
            value: send(),
            attempt: admitted.attempt,
          } as const;
        } catch {
          return { ok: false, reason: "delivery_unknown" } as const;
        }
      })
      .immediate();
  });
};

export const beginFencedReservationNotification = async <T>(
  db: Database,
  id: string,
  revision: string,
  host: Host,
  send: (guardWrite: (write: () => void) => boolean) => T,
): Promise<
  | { ok: true; value: T; attempt: number; didWrite: () => boolean }
  | { ok: false; reason: string }
> => {
  if (db.inTransaction) return { ok: false, reason: "outer_transaction" };
  return withObservation(db, id, revision, host, (check) => {
    const admitted = db
      .transaction(() => {
        const failure = check();
        if (failure) return { ok: false, reason: failure } as const;
        const status = reservationNotificationStatus(db, id, revision);
        if (status?.outcome !== "pending")
          return { ok: false, reason: "not_pending" } as const;
        db.run(
          "UPDATE reservation_notifications SET outcome='sending' WHERE id=? AND revision=? AND outcome='pending'",
          [id, revision],
        );
        return { ok: true, attempt: status.attempt } as const;
      })
      .immediate();
    if (!admitted.ok) return admitted;
    let writeStarted = false;
    const guardWrite = (write: () => void) =>
      db
        .transaction(() => {
          if (writeStarted) return false;
          const current = reservationNotificationStatus(db, id, revision);
          if (
            current?.outcome !== "sending" ||
            current.attempt !== admitted.attempt
          )
            return false;
          if (check()) {
            db.run(
              "UPDATE reservation_notifications SET outcome='not_sent' WHERE id=? AND revision=? AND attempt=? AND outcome='sending'",
              [id, revision, admitted.attempt],
            );
            return false;
          }

          writeStarted = true;
          write();
          return true;
        })
        .immediate();
    try {
      return {
        ok: true,
        value: send(guardWrite),
        attempt: admitted.attempt,
        didWrite: () => writeStarted,
      } as const;
    } catch {
      return { ok: false, reason: "delivery_unknown" } as const;
    }
  });
};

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
  if (db.inTransaction) return { ok: false, reason: "outer_transaction" };
  const before = findReservation(db, id);
  if (before === null) return { ok: false, reason: "not_found" };
  if (!host.observe) return { ok: false, reason: "observation_unavailable" };
  let observation: Observation | null;
  try {
    observation = await host.observe(before);
  } catch {
    return { ok: false, reason: "observation_unavailable" };
  }

  if (db.inTransaction) return { ok: false, reason: "outer_transaction" };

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
      const conflict = registrationConflict(db, current);
      if (conflict) return { ok: false, reason: conflict };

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
