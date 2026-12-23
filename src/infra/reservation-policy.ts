import type { Reservation } from "./reservation-state.ts";

const targets = ["research", "implementation", "draft_pr"] as const;
type Target = (typeof targets)[number];
const operations = [
  "research",
  "implementation",
  "draft_pr",
  "github_write",
] as const;
type Operation = (typeof operations)[number];

const requiredTarget: Record<Operation, Target> = {
  research: "research",
  implementation: "implementation",
  draft_pr: "draft_pr",
  github_write: "draft_pr",
};

export const validReservationPermissions = (
  target: unknown,
  allowed: unknown,
): boolean => {
  if (
    typeof target !== "string" ||
    !targets.includes(target as Target) ||
    !Array.isArray(allowed) ||
    allowed.length === 0
  )
    return false;
  if (
    !allowed.every(
      (operation): operation is Operation =>
        typeof operation === "string" &&
        operations.includes(operation as Operation),
    )
  )
    return false;
  const ceiling = targets.indexOf(target as Target);
  return (
    new Set(allowed).size === allowed.length &&
    allowed.includes(target as Operation) &&
    (target !== "draft_pr" || allowed.includes("github_write")) &&
    allowed.every(
      (operation) => targets.indexOf(requiredTarget[operation]) <= ceiling,
    )
  );
};

type VerifiedContext = {
  parent: string;
  generation: string;
  source: string;
  active: boolean;
  childOfParent: boolean;
  scopeAllowed: boolean;
};

type OperationRequest = {
  operation: string;
  repository: string;
  context: VerifiedContext | null;
};

// The clock and verified context come from the host, not the request or comparison input.
export const reservationPolicy = (clock: () => Date = () => new Date()) => {
  const now = () => {
    const value = clock();
    const instant = value.getTime();
    const hour = value.getHours();
    return Number.isFinite(instant) && Number.isInteger(hour)
      ? { instant, hour }
      : null;
  };

  return {
    start: (reservation: Reservation, caller: string) => {
      const time = now();
      if (
        !validReservationPermissions(
          reservation.target,
          reservation.grant.operations,
        ) ||
        time === null ||
        caller !== reservation.parent ||
        ![
          reservation.startsAt,
          reservation.endsAt,
          reservation.expiresAt,
        ].every(Number.isSafeInteger)
      )
        return false;
      return (
        reservation.state.kind === "approved" &&
        time.instant >= reservation.startsAt &&
        time.instant < reservation.endsAt &&
        time.instant < reservation.expiresAt &&
        time.hour >= 5 &&
        time.hour < 22
      );
    },
    operation: (reservation: Reservation, request: OperationRequest) => {
      const time = now();
      const context = request.context;
      if (
        time === null ||
        context === null ||
        !validReservationPermissions(
          reservation.target,
          reservation.grant.operations,
        ) ||
        reservation.state.kind !== "consumed" ||
        context.parent !== reservation.parent ||
        context.generation !== reservation.state.generation ||
        context.active !== true ||
        context.scopeAllowed !== true ||
        (context.source !== reservation.parent &&
          context.childOfParent !== true) ||
        !context.source ||
        !Number.isSafeInteger(reservation.expiresAt) ||
        time.instant >= reservation.expiresAt ||
        !reservation.grant.repositories.some(
          (repo) => repo.toLowerCase() === request.repository.toLowerCase(),
        ) ||
        !operations.includes(request.operation as Operation) ||
        !reservation.grant.operations.includes(request.operation)
      )
        return false;
      if (
        request.operation === "draft_pr" &&
        !reservation.grant.operations.includes("github_write")
      )
        return false;
      if (
        (request.operation === "draft_pr" ||
          request.operation === "github_write") &&
        (time.hour < 5 || time.hour >= 22)
      )
        return false;
      return true;
    },
  };
};
