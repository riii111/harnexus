import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Result } from "better-result";

import { reservationParentProvisioner } from "./codex/reservation-parent.ts";
import type { ServerRequest } from "./codex/server-requests.ts";
import { CONFIRMATION_SCHEMA } from "./reservation-confirmation.boundary.ts";
import { prepareReservation } from "./reservation-prepare.boundary.ts";
import { PROPOSAL_SCHEMA, proposalOperation } from "./reservation-proposals.ts";
import { PROVISION_SCHEMA } from "./reservation-provision.boundary.ts";
import { RESERVATION_SCHEMA } from "./reservation-store.ts";

const parent = "019abcde-1234-7123-8123-123456789abc";
const thread = {
  id: parent,
  ephemeral: false,
  path: "/tmp/thread.jsonl",
  status: { type: "idle" },
  turns: [],
};
const proposal = {
  taskId: "org/repo#7",
  identities: ["gh:org/repo#7"],
  slotId: "slot",
  startsAt: "2030-01-01T06:00:00Z",
  endsAt: "2030-01-01T07:00:00Z",
  expiresAt: "2030-01-01T08:00:00Z",
  slotLimit: 1,
  continuationLimit: 1,
  stopCondition: "Done",
  target: "research",
  grant: {
    purpose: "Study",
    scope: "Issue",
    repositories: ["org/repo"],
    issues: ["org/repo#7"],
    operations: ["research"],
  },
};
const candidate = {
  taskId: proposal.taskId,
  identities: proposal.identities,
  repositories: proposal.grant.repositories,
  issues: proposal.grant.issues,
  operations: proposal.grant.operations,
  slotId: proposal.slotId,
  startsAt: proposal.startsAt,
  endsAt: proposal.endsAt,
  slotLimit: 1,
  continuationLimit: 1,
};
const setup = () => {
  const db = new Database(":memory:");
  db.exec(
    PROPOSAL_SCHEMA +
      CONFIRMATION_SCHEMA +
      PROVISION_SCHEMA +
      RESERVATION_SCHEMA,
  );
  const result = proposalOperation(db, "propose", {
    operationId: "create",
    reservationId: "r1",
    expectedRevision: null,
    proposal,
  }) as { revision: string };
  return { db, revision: result.revision };
};

test("prepares one saved version through the candidate, confirmation and app-server parent", async () => {
  const { db, revision } = setup();
  const calls: string[] = [];
  const request: ServerRequest = async (method) => {
    calls.push(method);
    if (method === "thread/start" || method === "thread/read")
      return Result.ok({ thread });
    return Result.ok({ data: [], nextCursor: null });
  };

  const result = await prepareReservation(
    db,
    { reservationId: "r1", revision },
    {
      candidate: async () => candidate,
      confirm: async (request) => ({
        requestId: request.requestId,
        reservationId: request.reservationId,
        revision: request.revision,
        decision: "confirmed",
      }),
      provision: reservationParentProvisioner(request, "/tmp"),
    },
  );
  expect(result).toEqual({ status: "ready" });
  expect(calls).toEqual(["thread/start", "thread/read", "thread/turns/list"]);
  expect(proposalOperation(db, "get", { reservationId: "r1" })).toMatchObject({
    revision,
    status: "ready",
    parentThreadId: parent,
    generation: null,
  });
  expect(
    db.query("SELECT outcome,parent FROM reservation_provision_attempts").get(),
  ).toEqual({ outcome: "done", parent });
  db.close();
});

test("a cancellation during candidate retrieval cannot open confirmation or create a slot", async () => {
  const { db, revision } = setup();
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let prompts = 0;
  const work = prepareReservation(
    db,
    { reservationId: "r1", revision },
    {
      candidate: async () => {
        await pending;
        return candidate;
      },
      confirm: async () => {
        prompts++;
        return null;
      },
      provision: async () => null,
    },
  );
  expect(
    proposalOperation(db, "cancel", {
      operationId: "cancel",
      reservationId: "r1",
      revision,
    }),
  ).toMatchObject({ status: "cancelled" });
  release();
  expect(await work).toEqual({ status: "revision_changed" });
  expect(prompts).toBe(0);
  expect(db.query("SELECT count(*) AS n FROM reservation_slots").get()).toEqual(
    { n: 0 },
  );
  db.close();
});
