import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAutonomy } from "../cli/autonomy-command.ts";

const draft = {
  operationId: "op-1",
  reservationId: "r-1",
  expectedRevision: null,
  proposal: {
    taskId: "org/repo#7",
    identities: ["gh:org/repo#7"],
    slotId: "slot-1",
    startsAt: "2030-01-01T06:00:00+09:00",
    endsAt: "2030-01-01T07:00:00+09:00",
    expiresAt: "2030-01-01T08:00:00+09:00",
    slotLimit: 2,
    continuationLimit: 1,
    stopCondition: "finished",
    target: "research",
    grant: {
      purpose: "investigate",
      scope: "issue 7",
      repositories: ["org/repo"],
      issues: ["org/repo#7"],
      operations: ["research"],
    },
  },
};

const candidateFor = (p: typeof draft.proposal) => ({
  taskId: p.taskId,
  identities: p.identities,
  repositories: p.grant.repositories,
  issues: p.grant.issues,
  operations: p.grant.operations,
  slotId: p.slotId,
  startsAt: p.startsAt,
  endsAt: p.endsAt,
  slotLimit: 2,
  continuationLimit: 1,
});

test("proposal operations persist by version without approving or starting work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-proposal-"));
  const path = join(dir, "threads.json");
  const run = async (op: string, input: object) => {
    const result = await runAutonomy([`reservation-${op}`], {
      env: { HARNEXUS_STATE_PATH: path },
      readStdin: async () => JSON.stringify(input),
    });
    expect(result.code).toBe(0);
    return JSON.parse(result.stdout);
  };

  try {
    const first = await run("propose", draft);
    expect(first).toEqual({
      operationId: "op-1",
      reservationId: "r-1",
      revision: expect.any(String),
      status: "awaiting_confirmation",
    });
    expect(await run("propose", draft)).toEqual(first);
    expect(await run("status", { operationId: "op-1" })).toEqual(first);
    expect(await run("get", { reservationId: "r-1" })).toEqual({
      reservationId: "r-1",
      revision: first.revision,
      status: "awaiting_confirmation",
      proposal: draft.proposal,
      parentThreadId: null,
      generation: null,
    });
    expect(await run("get", { reservationId: "missing" })).toEqual({
      error: "not_found",
    });
    expect(
      await run("propose", {
        ...draft,
        proposal: { ...draft.proposal, stopCondition: "other" },
      }),
    ).toEqual({ error: "operation_conflict" });
    expect(await run("propose", { ...draft, operationId: "op-2" })).toEqual({
      error: "revision_changed",
    });
    expect(
      await run("propose", {
        ...draft,
        operationId: "op-2",
        expectedRevision: first.revision,
        proposal: {
          ...draft.proposal,
          taskId: "other/repo#7",
          identities: ["gh:other/repo#7"],
        },
      }),
    ).toEqual({ error: "task_changed" });
    expect(
      await run("propose", {
        ...draft,
        operationId: "op-2",
        expectedRevision: first.revision,
        proposal: { ...draft.proposal, parent: "injected" },
      }),
    ).toEqual({ error: "invalid" });
    const second = await run("propose", {
      ...draft,
      operationId: "op-2",
      expectedRevision: first.revision,
      proposal: { ...draft.proposal, continuationLimit: 2 },
    });
    expect(second.status).toBe("awaiting_confirmation");
    expect(second.revision).not.toBe(first.revision);
    expect(await run("status", { operationId: "op-1" })).toEqual({
      ...first,
      status: "unknown",
    });
    expect(
      await run("cancel", {
        operationId: "op-3",
        reservationId: "r-1",
        revision: first.revision,
      }),
    ).toEqual({ error: "revision_changed" });
    const cancelled = await run("cancel", {
      operationId: "op-3",
      reservationId: "r-1",
      revision: second.revision,
    });
    expect(cancelled.status).toBe("cancelled");
    expect(
      await run("cancel", {
        operationId: "op-3",
        reservationId: "r-1",
        revision: second.revision,
      }),
    ).toEqual(cancelled);
    expect(await run("status", { reservationId: "r-1" })).toEqual(cancelled);
    expect(await run("status", { operationId: "missing" })).toEqual({
      error: "not_found",
    });
    const db = new Database(path + ".autonomy.sqlite", { readonly: true });
    expect(db.query("SELECT * FROM reservation_records").all()).toEqual([]);
    expect(db.query("SELECT * FROM registrations").all()).toEqual([]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects invalid identities, permissions and conditions", async () => {
  const db = new Database(":memory:");
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  db.exec(PROPOSAL_SCHEMA);
  for (const proposal of [
    { ...draft.proposal, identities: ["gh:other/repo#7"] },
    {
      ...draft.proposal,
      grant: { ...draft.proposal.grant, operations: ["merge"] },
    },
    { ...draft.proposal, slotLimit: 0 },
    { ...draft.proposal, startsAt: "2030-01-01T06:00:00" },
    { ...draft.proposal, stopCondition: "" },
  ])
    expect(proposalOperation(db, "propose", { ...draft, proposal })).toEqual({
      error: "invalid",
    });
  db.close();
});

test("an elapsed deadline is reported as expired", async () => {
  const db = new Database(":memory:");
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  db.exec(PROPOSAL_SCHEMA);
  const input = {
    ...draft,
    proposal: {
      ...draft.proposal,
      startsAt: "2000-01-01T06:00:00Z",
      endsAt: "2000-01-01T07:00:00Z",
      expiresAt: "2000-01-01T08:00:00Z",
    },
  };
  expect(proposalOperation(db, "propose", input)).toMatchObject({
    status: "expired",
  });
  expect(
    proposalOperation(db, "status", { operationId: draft.operationId }),
  ).toMatchObject({ status: "expired" });
  db.close();
});

test("compares aliases, limits, and scope against an independently supplied candidate", async () => {
  const { proposalWithinCandidate } =
    await import("./reservation-proposals.ts");
  const allowed = {
    taskId: "org/repo#7",
    identities: ["gh:org/repo#7"],
    repositories: ["org/repo"],
    issues: ["org/repo#7"],
    operations: ["research"],
    slotId: "slot-1",
    startsAt: draft.proposal.startsAt,
    endsAt: draft.proposal.endsAt,
    slotLimit: 2,
    continuationLimit: 1,
  };
  expect(proposalWithinCandidate(draft.proposal, allowed)).toBe(true);
  expect(proposalWithinCandidate(draft.proposal, null)).toBe(false);
  for (const modified of [
    {
      ...draft.proposal,
      identities: [...draft.proposal.identities, "manual:unconfirmed"],
    },
    { ...draft.proposal, slotLimit: 3 },
    { ...draft.proposal, continuationLimit: 2 },
    {
      ...draft.proposal,
      grant: { ...draft.proposal.grant, repositories: ["other/repo"] },
    },
    { ...draft.proposal, endsAt: "2030-01-01T08:00:00+09:00" },
  ])
    expect(proposalWithinCandidate(modified, allowed)).toBe(false);
});

test("confirmation needs a trusted adapter and remains tied to the saved version", async () => {
  const db = new Database(":memory:");
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  const { CONFIRMATION_SCHEMA, confirmReservationProposal } =
    await import("./reservation-confirmation.boundary.ts");
  db.exec(PROPOSAL_SCHEMA + CONFIRMATION_SCHEMA);
  const created = proposalOperation(db, "propose", draft) as {
    revision: string;
  };
  const allowed = candidateFor(draft.proposal);
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      allowed,
      undefined,
    ),
  ).toEqual({ status: "unavailable" });
  let calls = 0;
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      { ...allowed, slotLimit: 1 },
      async () => {
        calls++;
        return null;
      },
    ),
  ).toEqual({ status: "candidate_mismatch" });
  expect(calls).toBe(0);
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      allowed,
      async (request) => {
        calls++;
        expect(request.proposal).toEqual(draft.proposal);
        return {
          requestId: request.requestId,
          reservationId: request.reservationId,
          revision: request.revision,
          decision: "confirmed",
        };
      },
    ),
  ).toEqual({ status: "parent_pending" });
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      allowed,
      async () => {
        calls++;
        return null;
      },
    ),
  ).toEqual({ status: "revision_changed" });
  expect(calls).toBe(1);
  expect(
    proposalOperation(db, "status", { reservationId: "r-1" }),
  ).toMatchObject({ status: "parent_pending" });
  db.close();
});

test("confirmation with unknown delivery is never repeated, and a changed revision cannot be confirmed", async () => {
  const db = new Database(":memory:");
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  const { CONFIRMATION_SCHEMA, confirmReservationProposal } =
    await import("./reservation-confirmation.boundary.ts");
  db.exec(PROPOSAL_SCHEMA + CONFIRMATION_SCHEMA);
  const created = proposalOperation(db, "propose", draft) as {
    revision: string;
  };
  const allowed = candidateFor(draft.proposal);
  let calls = 0;
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      allowed,
      async () => {
        calls++;
        return null;
      },
    ),
  ).toEqual({ status: "unknown" });
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      allowed,
      async () => {
        calls++;
        return null;
      },
    ),
  ).toEqual({ status: "unknown" });
  expect(calls).toBe(1);
  const next = proposalOperation(db, "propose", {
    ...draft,
    operationId: "op-2",
    expectedRevision: created.revision,
  }) as { revision: string };
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      next.revision,
      allowed,
      async (request) => {
        proposalOperation(db, "cancel", {
          operationId: "op-3",
          reservationId: "r-1",
          revision: next.revision,
        });
        return {
          requestId: request.requestId,
          reservationId: request.reservationId,
          revision: request.revision,
          decision: "confirmed",
        };
      },
    ),
  ).toEqual({ status: "revision_changed" });
  expect(
    proposalOperation(db, "status", { reservationId: "r-1" }),
  ).toMatchObject({ status: "cancelled" });
  db.close();
});

test("trusted fixtures provision one idle parent and connect it to H4 consumption", async () => {
  const db = new Database(":memory:");
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  const { CONFIRMATION_SCHEMA, confirmReservationProposal } =
    await import("./reservation-confirmation.boundary.ts");
  const { PROVISION_SCHEMA, provisionReservationParent } =
    await import("./reservation-provision.boundary.ts");
  const { RESERVATION_SCHEMA, registerReservationSlot, findReservation } =
    await import("./reservation-store.ts");
  const {
    admitVerifiedNotification,
    beginVerifiedNotification,
    consumeVerifiedReservation,
  } = await import("./reservation-host.boundary.ts");
  db.exec(
    PROPOSAL_SCHEMA +
      CONFIRMATION_SCHEMA +
      PROVISION_SCHEMA +
      RESERVATION_SCHEMA,
  );
  db.exec(
    "CREATE TABLE registrations (threadId TEXT PRIMARY KEY, generation TEXT NOT NULL, active INTEGER NOT NULL, config TEXT NOT NULL, expires INTEGER)",
  );
  const now = new Date(2030, 0, 1, 6).getTime();
  const p = {
    ...draft.proposal,
    startsAt: new Date(now - 1000).toISOString(),
    endsAt: new Date(now + 60000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
  };
  const allowed = candidateFor(p);
  expect(
    registerReservationSlot(db, {
      id: p.slotId,
      startsAt: now - 1000,
      endsAt: now + 60000,
      capacity: 2,
    }),
  ).toEqual({ ok: true });
  const created = proposalOperation(db, "propose", {
    ...draft,
    proposal: p,
  }) as { revision: string };
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    revision: created.revision,
    status: "awaiting_confirmation",
    proposal: p,
    parentThreadId: null,
    generation: null,
  });
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      allowed,
      async (request) => ({ ...request, decision: "confirmed" }),
    ),
  ).toEqual({ status: "parent_pending" });
  expect(
    await provisionReservationParent(db, "r-1", created.revision, undefined),
  ).toEqual({ status: "unavailable" });
  expect(
    await provisionReservationParent(
      db,
      "r-1",
      created.revision,
      async (request) => ({
        ...request,
        parent: "isolated-parent",
        idle: true,
      }),
    ),
  ).toEqual({ status: "ready" });
  expect(findReservation(db, "r-1")?.parent).toBe("isolated-parent");
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    revision: created.revision,
    status: "ready",
    parentThreadId: "isolated-parent",
    generation: null,
  });
  const host = {
    clock: () => new Date(now),
    observe: async () => ({
      reservationId: "r-1",
      revision: created.revision,
      validUntil: now + 10000,
      clear: true,
    }),
  };
  expect(
    await admitVerifiedNotification(db, "r-1", created.revision, host),
  ).toEqual({ ok: true });
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    status: "unknown",
    parentThreadId: "isolated-parent",
    generation: null,
  });
  let releaseObservation = () => {};
  const observationGate = new Promise<void>((resolve) => {
    releaseObservation = resolve;
  });
  const delayedConsumption = consumeVerifiedReservation(
    db,
    "r-1",
    created.revision,
    "isolated-parent",
    {
      ...host,
      observe: async () => {
        await observationGate;
        return host.observe();
      },
    },
  );
  const updated = proposalOperation(db, "propose", {
    ...draft,
    operationId: "change-1",
    expectedRevision: created.revision,
    proposal: { ...p, stopCondition: "updated condition" },
  }) as { revision: string; status: string };
  expect(updated.status).toBe("awaiting_confirmation");
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    revision: updated.revision,
    status: "awaiting_confirmation",
    parentThreadId: "isolated-parent",
    generation: null,
  });
  releaseObservation();
  expect(await delayedConsumption).toEqual({
    ok: false,
    reason: "revision_changed",
  });
  expect(findReservation(db, "r-1")?.state).toEqual({ kind: "pending" });
  let sends = 0;
  expect(
    await beginVerifiedNotification(
      db,
      "r-1",
      created.revision,
      host,
      () => ++sends,
    ),
  ).toMatchObject({ ok: false });
  expect(sends).toBe(0);
  expect(
    await consumeVerifiedReservation(
      db,
      "r-1",
      created.revision,
      "isolated-parent",
      host,
    ),
  ).toMatchObject({ ok: false });
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      updated.revision,
      allowed,
      async (request) => ({ ...request, decision: "confirmed" }),
    ),
  ).toEqual({ status: "parent_pending" });
  expect(
    await provisionReservationParent(db, "r-1", updated.revision, undefined),
  ).toEqual({ status: "ready" });
  expect(findReservation(db, "r-1")).toMatchObject({
    parent: "isolated-parent",
    revision: updated.revision,
    state: { kind: "approved" },
  });
  const updatedHost = {
    ...host,
    observe: async () => ({
      reservationId: "r-1",
      revision: updated.revision,
      validUntil: now + 10000,
      clear: true,
    }),
  };
  expect(
    await admitVerifiedNotification(db, "r-1", updated.revision, updatedHost),
  ).toEqual({ ok: true });
  expect(
    await consumeVerifiedReservation(
      db,
      "r-1",
      updated.revision,
      "isolated-parent",
      updatedHost,
    ),
  ).toMatchObject({ ok: true });
  expect(
    proposalOperation(db, "propose", {
      ...draft,
      operationId: "too-late",
      expectedRevision: updated.revision,
      proposal: p,
    }),
  ).toEqual({ error: "invalid_state" });
  expect(
    proposalOperation(db, "status", { reservationId: "r-1" }),
  ).toMatchObject({ status: "consumed" });
  const consumed = proposalOperation(db, "get", { reservationId: "r-1" });
  const generation = (consumed as { generation: string }).generation;
  expect(consumed).toMatchObject({
    revision: updated.revision,
    status: "consumed",
    parentThreadId: "isolated-parent",
    generation: expect.any(String),
  });
  db.run(
    "UPDATE reservation_main_reports SET generation='wrong' WHERE id='r-1'",
  );
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    status: "unknown",
    parentThreadId: null,
    generation: null,
  });
  db.run("UPDATE reservation_main_reports SET generation=? WHERE id='r-1'", [
    generation,
  ]);
  db.run("INSERT INTO registrations VALUES (?,?,1,?,NULL)", [
    "unrelated",
    "other-generation",
    "{}",
  ]);
  expect(
    proposalOperation(db, "cancel", {
      operationId: "stop-1",
      reservationId: "r-1",
      revision: updated.revision,
    }),
  ).toMatchObject({ status: "stopped" });
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    revision: updated.revision,
    parentThreadId: "isolated-parent",
    generation,
    status: "stopped",
  });
  expect(
    db
      .query("SELECT active FROM registrations WHERE threadId='unrelated'")
      .get(),
  ).toEqual({ active: 1 });
  expect(
    await consumeVerifiedReservation(
      db,
      "r-1",
      updated.revision,
      "isolated-parent",
      updatedHost,
    ),
  ).toMatchObject({ ok: false });
  db.close();
});

test.each([{ recorded: false }, { recorded: true }])(
  "a lost parent provisioning result is not sent again (parent recorded: $recorded)",
  async ({ recorded }) => {
    const dir = mkdtempSync(join(tmpdir(), "reservation-provision-"));
    const path = join(dir, "state.sqlite");
    let db = new Database(path);
    const { PROPOSAL_SCHEMA, proposalOperation } =
      await import("./reservation-proposals.ts");
    const { CONFIRMATION_SCHEMA, confirmReservationProposal } =
      await import("./reservation-confirmation.boundary.ts");
    const { PROVISION_SCHEMA, provisionReservationParent } =
      await import("./reservation-provision.boundary.ts");
    const { RESERVATION_SCHEMA, registerReservationSlot } =
      await import("./reservation-store.ts");
    db.exec(
      PROPOSAL_SCHEMA +
        CONFIRMATION_SCHEMA +
        PROVISION_SCHEMA +
        RESERVATION_SCHEMA,
    );
    const p = draft.proposal;
    expect(
      registerReservationSlot(db, {
        id: p.slotId,
        startsAt: Date.parse(p.startsAt),
        endsAt: Date.parse(p.endsAt),
        capacity: p.slotLimit,
      }),
    ).toEqual({ ok: true });
    const allowed = candidateFor(p);
    const created = proposalOperation(db, "propose", draft) as {
      revision: string;
    };
    expect(
      await confirmReservationProposal(
        db,
        "r-1",
        created.revision,
        allowed,
        async (request) => ({ ...request, decision: "confirmed" }),
      ),
    ).toEqual({ status: "parent_pending" });
    let calls = 0;
    const lost = async (request: {
      recordParent: (parent: string) => boolean;
    }) => {
      calls++;
      if (recorded) expect(request.recordParent("known-parent")).toBe(true);
      return null;
    };

    expect(
      await provisionReservationParent(db, "r-1", created.revision, lost),
    ).toEqual({ status: "unknown" });
    db.close();
    db = new Database(path);
    expect(
      await provisionReservationParent(db, "r-1", created.revision, lost),
    ).toEqual({ status: "unknown" });
    expect(calls).toBe(1);
    expect(
      proposalOperation(db, "status", { reservationId: "r-1" }),
    ).toMatchObject({ status: "unknown" });
    expect(
      proposalOperation(db, "cancel", {
        operationId: "cancel-unknown",
        reservationId: "r-1",
        revision: created.revision,
      }),
    ).toMatchObject({ status: "unknown" });
    expect(
      db
        .query("SELECT outcome,parent FROM reservation_provision_attempts")
        .all(),
    ).toEqual([
      { outcome: "sending", parent: recorded ? "known-parent" : null },
    ]);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  },
);

test("records a late parent after cancellation without activating the reservation", async () => {
  const db = new Database(":memory:");
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  const { CONFIRMATION_SCHEMA, confirmReservationProposal } =
    await import("./reservation-confirmation.boundary.ts");
  const { PROVISION_SCHEMA, provisionReservationParent } =
    await import("./reservation-provision.boundary.ts");
  const { RESERVATION_SCHEMA, registerReservationSlot, findReservation } =
    await import("./reservation-store.ts");
  db.exec(
    PROPOSAL_SCHEMA +
      CONFIRMATION_SCHEMA +
      PROVISION_SCHEMA +
      RESERVATION_SCHEMA,
  );
  const p = draft.proposal;
  expect(
    registerReservationSlot(db, {
      id: p.slotId,
      startsAt: Date.parse(p.startsAt),
      endsAt: Date.parse(p.endsAt),
      capacity: p.slotLimit,
    }),
  ).toEqual({ ok: true });
  const created = proposalOperation(db, "propose", draft) as {
    revision: string;
  };
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      created.revision,
      candidateFor(p),
      async (request) => ({ ...request, decision: "confirmed" }),
    ),
  ).toEqual({ status: "parent_pending" });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const pending = provisionReservationParent(
    db,
    "r-1",
    created.revision,
    async (request) => {
      calls++;
      await gate;
      return { ...request, parent: "late-parent", idle: true };
    },
  );
  expect(
    proposalOperation(db, "cancel", {
      operationId: "cancel-late",
      reservationId: "r-1",
      revision: created.revision,
    }),
  ).toMatchObject({ status: "unknown" });
  release();
  expect(await pending).toEqual({ status: "cancelled" });
  expect(
    db.query("SELECT outcome,parent FROM reservation_provision_attempts").get(),
  ).toEqual({ outcome: "cancelled", parent: "late-parent" });
  expect(
    proposalOperation(db, "status", { reservationId: "r-1" }),
  ).toMatchObject({ status: "cancelled" });
  expect(findReservation(db, "r-1")).toBeNull();
  expect(
    await provisionReservationParent(db, "r-1", created.revision, async () => {
      calls++;
      return null;
    }),
  ).toEqual({ status: "revision_changed" });
  expect(calls).toBe(1);
  db.close();
});

test("a cancelled replacement reports its current version and only its retained parent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-cancelled-version-"));
  const path = join(dir, "state.sqlite");
  let db = new Database(path);
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  const { CONFIRMATION_SCHEMA, confirmReservationProposal } =
    await import("./reservation-confirmation.boundary.ts");
  const { PROVISION_SCHEMA, provisionReservationParent } =
    await import("./reservation-provision.boundary.ts");
  const { RESERVATION_SCHEMA, registerReservationSlot } =
    await import("./reservation-store.ts");
  db.exec(
    PROPOSAL_SCHEMA +
      CONFIRMATION_SCHEMA +
      PROVISION_SCHEMA +
      RESERVATION_SCHEMA,
  );
  registerReservationSlot(db, {
    id: draft.proposal.slotId,
    startsAt: Date.parse(draft.proposal.startsAt),
    endsAt: Date.parse(draft.proposal.endsAt),
    capacity: draft.proposal.slotLimit,
  });
  const first = proposalOperation(db, "propose", draft) as { revision: string };
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      first.revision,
      candidateFor(draft.proposal),
      async (request) => ({ ...request, decision: "confirmed" }),
    ),
  ).toEqual({ status: "parent_pending" });
  expect(
    await provisionReservationParent(
      db,
      "r-1",
      first.revision,
      async (request) => ({ ...request, parent: "fixed-parent", idle: true }),
    ),
  ).toEqual({ status: "ready" });
  const second = proposalOperation(db, "propose", {
    ...draft,
    operationId: "change-2",
    expectedRevision: first.revision,
  }) as { revision: string };
  const third = proposalOperation(db, "propose", {
    ...draft,
    operationId: "change-3",
    expectedRevision: second.revision,
  }) as { revision: string };
  expect(
    proposalOperation(db, "cancel", {
      operationId: "cancel-new",
      reservationId: "r-1",
      revision: third.revision,
    }),
  ).toMatchObject({ revision: third.revision, status: "cancelled" });
  db.close();
  db = new Database(path);
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    revision: third.revision,
    status: "cancelled",
    parentThreadId: "fixed-parent",
    generation: null,
  });
  db.run(
    "UPDATE reservation_proposal_operations SET request='{}' WHERE operationId='change-2'",
  );
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    status: "unknown",
    parentThreadId: null,
    generation: null,
  });
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a confirmed refusal survives restart and only a new version can be confirmed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-declined-"));
  const path = join(dir, "state.sqlite");
  let db = new Database(path);
  const { PROPOSAL_SCHEMA, proposalOperation } =
    await import("./reservation-proposals.ts");
  const { CONFIRMATION_SCHEMA, confirmReservationProposal } =
    await import("./reservation-confirmation.boundary.ts");
  const { PROVISION_SCHEMA } =
    await import("./reservation-provision.boundary.ts");
  const { RESERVATION_SCHEMA } = await import("./reservation-store.ts");
  const { prepareReservation } =
    await import("./reservation-prepare.boundary.ts");
  db.exec(
    PROPOSAL_SCHEMA +
      CONFIRMATION_SCHEMA +
      PROVISION_SCHEMA +
      RESERVATION_SCHEMA,
  );
  const first = proposalOperation(db, "propose", draft) as { revision: string };
  expect(
    await confirmReservationProposal(
      db,
      "r-1",
      first.revision,
      candidateFor(draft.proposal),
      async (request) => ({ ...request, decision: "declined" }),
    ),
  ).toEqual({ status: "declined" });
  db.close();
  db = new Database(path);
  expect(
    proposalOperation(db, "status", { reservationId: "r-1" }),
  ).toMatchObject({ status: "declined", revision: first.revision });
  expect(proposalOperation(db, "get", { reservationId: "r-1" })).toMatchObject({
    status: "declined",
    revision: first.revision,
  });
  let calls = 0;
  const host = {
    candidate: async () => {
      calls++;
      return candidateFor(draft.proposal);
    },
    confirm: async () => {
      calls++;
      return null;
    },
    provision: async () => {
      calls++;
      return null;
    },
  };
  expect(
    await prepareReservation(
      db,
      { reservationId: "r-1", revision: first.revision },
      host,
    ),
  ).toEqual({ status: "declined" });
  expect(calls).toBe(0);
  const second = proposalOperation(db, "propose", {
    ...draft,
    operationId: "change",
    expectedRevision: first.revision,
  }) as { revision: string; status: string };
  expect(second.status).toBe("awaiting_confirmation");
  expect(second.revision).not.toBe(first.revision);
  expect(
    proposalOperation(db, "status", { operationId: "op-1" }),
  ).toMatchObject({ status: "unknown" });
  expect(
    proposalOperation(db, "cancel", {
      operationId: "cancel",
      reservationId: "r-1",
      revision: second.revision,
    }),
  ).toMatchObject({ status: "cancelled" });
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
