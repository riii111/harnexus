import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import { attachServerRequests } from "./codex/server-requests.ts";
import {
  admitVerifiedNotification,
  beginFencedReservationNotification,
} from "./reservation-host.boundary.ts";
import {
  approveReservation,
  cancelApprovedReservation,
  registerReservationSlot,
  RESERVATION_SCHEMA,
} from "./reservation-store.ts";

const setup = async () => {
  const db = new Database(":memory:");
  db.exec(
    RESERVATION_SCHEMA +
      "CREATE TABLE registrations (threadId TEXT PRIMARY KEY,generation TEXT,active INTEGER,config TEXT,expires INTEGER)",
  );
  let now = new Date(2030, 0, 1, 10).getTime();
  const reservation = {
    id: "r1",
    revision: "v1",
    parent: "parent",
    taskId: "manual/task",
    slotId: "slot",
    startsAt: now - 1000,
    endsAt: now + 10000,
    expiresAt: now + 10000,
    target: "research" as const,
    grant: {
      purpose: "study",
      scope: "task",
      repositories: ["org/repo"],
      issues: [],
      operations: ["research"],
    },
    state: { kind: "approved" as const },
  };
  registerReservationSlot(db, {
    id: "slot",
    startsAt: reservation.startsAt,
    endsAt: reservation.endsAt,
    capacity: 1,
  });
  approveReservation(db, reservation, ["manual:task"], null);
  const host = {
    clock: () => new Date(now),
    observe: async () => ({
      reservationId: "r1",
      revision: "v1",
      validUntil: reservation.expiresAt,
      clear: true,
    }),
  };
  expect(await admitVerifiedNotification(db, "r1", "v1", host)).toEqual({
    ok: true,
  });
  const target = new PassThrough();
  const output = new PassThrough();
  let wire = "";
  target.on("data", (chunk) => {
    wire += chunk.toString();
  });
  const server = attachServerRequests({
    serverInput: target,
    serverOutput: output,
  });
  return {
    db,
    host,
    server,
    output,
    wire: () => wire,
    advance: () => {
      now = reservation.expiresAt;
    },
  };
};

test.each([
  { reason: "cancel", action: "cancel" },
  { reason: "expiry", action: "expiry" },
])(
  "rechecks $reason when a split app line delays the write",
  async ({ action }) => {
    const rig = await setup();
    rig.server.serverInput.write('{"partial":');
    const begun = await beginFencedReservationNotification(
      rig.db,
      "r1",
      "v1",
      rig.host,
      (guardWrite) =>
        rig.server.request(
          "turn/start",
          { threadId: "parent" },
          { timeoutMs: 1000, guardWrite },
        ),
    );
    expect(begun.ok).toBe(true);
    if (!begun.ok) return;
    if (action === "cancel") cancelApprovedReservation(rig.db, "r1", "v1");
    else rig.advance();
    rig.server.serverInput.write("true}\n");
    const result = await begun.value;
    expect(result.isErr()).toBe(true);
    expect(rig.wire()).not.toContain('"turn/start"');
    expect(
      rig.db.query("SELECT outcome FROM reservation_notifications").get(),
    ).toEqual({ outcome: "not_sent" });
    rig.output.end();
    rig.db.close();
  },
);

test("a lost response after writing stays sending and cannot be sent again", async () => {
  const rig = await setup();
  const begun = await beginFencedReservationNotification(
    rig.db,
    "r1",
    "v1",
    rig.host,
    (guardWrite) =>
      rig.server.request(
        "turn/start",
        { threadId: "parent" },
        { timeoutMs: 1000, guardWrite },
      ),
  );
  expect(begun.ok).toBe(true);
  if (!begun.ok) return;
  expect(rig.wire()).toContain('"turn/start"');
  rig.output.end();
  expect((await begun.value).isErr()).toBe(true);
  expect(
    rig.db.query("SELECT outcome FROM reservation_notifications").get(),
  ).toEqual({ outcome: "sending" });
  expect(
    await beginFencedReservationNotification(
      rig.db,
      "r1",
      "v1",
      rig.host,
      () => null,
    ),
  ).toEqual({ ok: false, reason: "not_pending" });
  rig.db.close();
});

test("a closed server before a delayed write never receives the notification", async () => {
  const rig = await setup();
  rig.server.serverInput.write('{"partial":');
  const begun = await beginFencedReservationNotification(
    rig.db,
    "r1",
    "v1",
    rig.host,
    (guardWrite) =>
      rig.server.request(
        "turn/start",
        { threadId: "parent" },
        { timeoutMs: 1000, guardWrite },
      ),
  );
  expect(begun.ok).toBe(true);
  if (!begun.ok) return;
  rig.output.end();
  expect((await begun.value).isErr()).toBe(true);
  rig.server.serverInput.write("true}\n");
  expect(begun.didWrite()).toBe(false);
  expect(rig.wire()).not.toContain('"turn/start"');
  rig.db.close();
});
