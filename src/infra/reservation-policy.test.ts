import { describe, expect, test } from "bun:test";

import {
  reservationPolicy,
  validReservationPermissions,
} from "./reservation-policy.ts";
import type { Reservation } from "./reservation-state.ts";

const local = (hour: number, minute = 0) => new Date(2030, 0, 2, hour, minute);
const initial = (): Reservation => ({
  id: "r1",
  revision: "v1",
  parent: "parent",
  taskId: "org/repo#7",
  slotId: "s1",
  grant: {
    purpose: "work",
    scope: "issue 7",
    repositories: ["org/repo"],
    issues: ["org/repo#7"],
    operations: ["research", "implementation", "draft_pr", "github_write"],
  },
  startsAt: local(0).getTime(),
  endsAt: local(23, 59).getTime(),
  expiresAt: local(23, 59).getTime(),
  target: "draft_pr",
  state: { kind: "approved" },
});
const context = () => ({
  parent: "parent",
  generation: "g1",
  source: "parent",
  active: true,
  childOfParent: false,
  scopeAllowed: true,
});

describe("reservation permissions", () => {
  test.each([
    { target: "research", operations: ["research"], valid: true },
    { target: "implementation", operations: ["implementation"], valid: true },
    {
      target: "draft_pr",
      operations: ["draft_pr", "github_write"],
      valid: true,
    },
    { target: "draft_pr", operations: ["research"], valid: false },
    { target: "draft_pr", operations: ["draft_pr"], valid: false },
    {
      target: "research",
      operations: ["research", "implementation"],
      valid: false,
    },
    {
      target: "implementation",
      operations: ["implementation", "github_write"],
      valid: false,
    },
    { target: "draft_pr", operations: ["draft_pr", "merge"], valid: false },
    { target: "draft_pr", operations: ["draft_pr", "unknown"], valid: false },
    { target: "merge", operations: ["merge"], valid: false },
    { target: "research", operations: ["research", "research"], valid: false },
  ])("validates $target and $operations", ({ target, operations, valid }) => {
    expect(validReservationPermissions(target, operations)).toBe(valid);
  });

  test.each([
    { hour: 4, minute: 59, allowed: false },
    { hour: 5, minute: 0, allowed: true },
    { hour: 21, minute: 59, allowed: true },
    { hour: 22, minute: 0, allowed: false },
  ])(
    "uses host local time at $hour:$minute for starts and writes",
    ({ hour, minute, allowed }) => {
      const policy = reservationPolicy(() => local(hour, minute));
      const reservation = initial();
      expect(policy.start(reservation, "parent")).toBe(allowed);
      expect(policy.start(reservation, "child")).toBe(false);
      const consumed: Reservation = {
        ...reservation,
        state: { kind: "consumed", generation: "g1" },
      };
      expect(
        policy.operation(consumed, {
          operation: "github_write",
          repository: "org/repo",
          context: context(),
        }),
      ).toBe(allowed);
    },
  );

  test("rechecks current time, target, scope, membership, generation and status for each operation", () => {
    let now = local(21, 59);
    const policy = reservationPolicy(() => now);
    const consumed: Reservation = {
      ...initial(),
      state: { kind: "consumed", generation: "g1" },
    };
    const request = {
      operation: "draft_pr",
      repository: "org/repo",
      context: context(),
    };
    expect(policy.operation(consumed, request)).toBe(true);
    expect(
      policy.operation(consumed, {
        ...request,
        context: { ...context(), source: "child", childOfParent: true },
      }),
    ).toBe(true);
    expect(
      policy.operation(consumed, {
        ...request,
        context: { ...context(), source: "child" },
      }),
    ).toBe(false);
    expect(
      policy.operation(consumed, {
        ...request,
        context: { ...context(), generation: "old" },
      }),
    ).toBe(false);
    expect(
      policy.operation(consumed, {
        ...request,
        context: { ...context(), active: false },
      }),
    ).toBe(false);
    expect(
      policy.operation(consumed, {
        ...request,
        context: { ...context(), scopeAllowed: false },
      }),
    ).toBe(false);
    expect(policy.operation(consumed, { ...request, context: null })).toBe(
      false,
    );
    expect(
      policy.operation(consumed, { ...request, repository: "org/other" }),
    ).toBe(false);
    expect(policy.operation(consumed, { ...request, operation: "merge" })).toBe(
      false,
    );
    expect(
      policy.operation(consumed, { ...request, operation: "unknown" }),
    ).toBe(false);
    expect(
      policy.operation(
        { ...consumed, state: { kind: "cancelled", generation: "g1" } },
        request,
      ),
    ).toBe(false);
    expect(
      policy.operation({ ...consumed, expiresAt: now.getTime() }, request),
    ).toBe(false);
    const restricted = {
      ...consumed,
      grant: { ...consumed.grant, operations: ["draft_pr"] },
    };
    expect(policy.operation(restricted, request)).toBe(false);
    const explicit = {
      ...consumed,
      grant: { ...consumed.grant, operations: ["draft_pr", "github_write"] },
    };
    expect(
      policy.operation(explicit, { ...request, operation: "implementation" }),
    ).toBe(false);
    expect(
      policy.operation(explicit, { ...request, operation: "research" }),
    ).toBe(false);
    now = local(22);
    expect(policy.operation(consumed, request)).toBe(false);
    expect(
      policy.operation(consumed, { ...request, operation: "implementation" }),
    ).toBe(true);
    now = new Date(NaN);
    expect(policy.operation(consumed, request)).toBe(false);
  });
});
