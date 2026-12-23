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
