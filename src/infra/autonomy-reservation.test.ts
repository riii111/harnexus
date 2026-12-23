import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { admit, lifecycle, settle } from "./autonomy.boundary.ts";
import {
  admitVerifiedNotification,
  beginVerifiedNotification,
  checkReservedOperation,
  consumeVerifiedReservation,
} from "./reservation-host.boundary.ts";
import {
  approveReservation,
  consumeReservation,
  findReservation,
  registerReservationSlot,
  settleReservationNotification,
  suspendApprovedReservation,
} from "./reservation-store.ts";

test.each([
  { name: "current", expired: false },
  { name: "expired", expired: true },
])(
  "unconsumed $name reservation awaiting reconfirmation does not block manual starts",
  ({ expired }) => {
    const dir = mkdtempSync(join(tmpdir(), "reservation-pending-"));
    try {
      const path = join(dir, "state");
      expect(lifecycle(path, "status", "parent", {})).toHaveProperty("value");
      const db = new Database(path + ".autonomy.sqlite");
      const now = Date.now();
      const reservation = {
        id: "r1",
        revision: "v1",
        parent: "parent",
        taskId: "org/repo#7",
        slotId: "slot",
        grant: {
          purpose: "research",
          scope: "issue",
          repositories: ["org/repo"],
          issues: ["org/repo#7"],
          operations: ["research"],
        },
        startsAt: now - 60_000,
        endsAt: now + 60_000,
        expiresAt: expired ? now - 1 : now + 60_000,
        target: "research" as const,
        state: { kind: "approved" as const },
      };
      expect(
        approveReservation(db, reservation, ["gh:org/repo#7"], null),
      ).toEqual({ ok: true });
      const start = (thread: string, repositories: string[]) =>
        lifecycle(path, "start", thread, {
          purpose: "work",
          scope: "manual",
          repositories,
          issues: ["org/repo#8"],
        });
      expect(start("ready", ["org/repo"])).toMatchObject({
        value: { active: true },
      });
      expect(suspendApprovedReservation(db, "r1", "v1")).toEqual({ ok: true });
      expect(start("pending-repo", ["org/repo"])).toMatchObject({
        value: { active: true },
      });
      expect(start("pending-unspecified", [])).toMatchObject({
        value: { active: true },
      });
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("runs a simulated reservation through notification, parent registration, delegation, report and stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-chain-"));
  try {
    const path = join(dir, "state");
    expect(lifecycle(path, "status", "parent", {})).toHaveProperty("value");
    const db = new Database(path + ".autonomy.sqlite");
    const grant = {
      purpose: "research",
      scope: "issue 7",
      repositories: ["org/repo"],
      issues: ["org/repo#7"],
      expiresAt: null,
    };
    const now = new Date(2030, 0, 1, 6).getTime();
    const clock = () => new Date(now);
    const reservation = {
      id: "r1",
      revision: "v1",
      parent: "parent",
      taskId: "org/repo#7",
      slotId: "slot",
      grant: { ...grant, operations: ["research"] },
      startsAt: now - 1000,
      endsAt: now + 10000,
      expiresAt: now + 10000,
      target: "research" as const,
      state: { kind: "approved" as const },
    };
    expect(
      registerReservationSlot(db, {
        id: "slot",
        startsAt: now - 1000,
        endsAt: now + 10000,
        capacity: 1,
      }),
    ).toEqual({ ok: true });
    expect(
      approveReservation(db, reservation, ["gh:org/repo#7"], null),
    ).toEqual({ ok: true });
    const host = {
      clock,
      observe: async () => ({
        reservationId: "r1",
        revision: "v1",
        validUntil: now + 1000,
        clear: true,
      }),
    };
    expect(await admitVerifiedNotification(db, "r1", "v1", host)).toEqual({
      ok: true,
    });
    expect(
      await beginVerifiedNotification(db, "r1", "v1", host, () => "sent"),
    ).toEqual({ ok: true, value: "sent", attempt: 1 });
    expect(settleReservationNotification(db, "r1", "v1", 1, "done")).toEqual({
      ok: true,
    });
    const consumed = await consumeVerifiedReservation(
      db,
      "r1",
      "v1",
      "parent",
      {
        clock,
        observe: async () => ({
          reservationId: "r1",
          revision: "v1",
          validUntil: now + 1000,
          clear: true,
        }),
      },
    );
    if (!consumed.ok) return expect.unreachable("consume failed");
    const generation = consumed.generation;
    expect(
      lifecycle(path, "start", "other", {
        purpose: "work",
        scope: "issue",
        repositories: ["org/repo"],
      }),
    ).toMatchObject({ outcome: "rejected" });
    expect(
      lifecycle(path, "start", "same-issue", {
        purpose: "work",
        scope: "issue",
        repositories: ["org/other"],
        issues: ["org/repo#7"],
      }),
    ).toMatchObject({ outcome: "rejected" });
    expect(
      lifecycle(path, "start", "unrelated", {
        purpose: "work",
        scope: "issue",
        repositories: ["other/repo"],
      }),
    ).toMatchObject({ value: { active: true } });
    expect(
      db
        .query("SELECT parent,generation,taskId FROM reservation_main_reports")
        .all(),
    ).toEqual([{ parent: "parent", generation, taskId: "org/repo#7" }]);
    const delegated = admit(path, "delegate", "parent", {
      generation,
      eventId: "delegate-1",
      arguments: {},
    });
    if (!("value" in delegated))
      return expect.unreachable("delegation not admitted");
    expect(settle(path, delegated.value, "done", "child")).toHaveProperty(
      "value",
    );
    expect(
      checkReservedOperation(
        db,
        "r1",
        "parent",
        "research",
        "org/repo",
        clock,
        () => true,
      ),
    ).toBe(true);
    expect(
      checkReservedOperation(
        db,
        "r1",
        "child",
        "research",
        "org/repo",
        clock,
        () => true,
      ),
    ).toBe(true);
    expect(
      checkReservedOperation(
        db,
        "r1",
        "other",
        "research",
        "org/repo",
        clock,
        () => true,
      ),
    ).toBe(false);
    expect(
      checkReservedOperation(
        db,
        "r1",
        "child",
        "research",
        "org/repo",
        clock,
        undefined,
      ),
    ).toBe(false);
    expect(
      lifecycle(path, "report-write", "parent", {
        parentThreadId: "parent",
        generation,
        taskId: "org/repo#7",
        eventId: "report-1",
        expectedRevision: 0,
        workerThreadId: "child",
        payload: { target: "research" },
      }),
    ).toHaveProperty("value");
    expect(lifecycle(path, "stop", "parent", { generation })).toMatchObject({
      value: { active: false },
    });
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "cancelled",
      generation,
    });
    expect(
      checkReservedOperation(
        db,
        "r1",
        "child",
        "research",
        "org/repo",
        clock,
        () => true,
      ),
    ).toBe(false);
    expect(
      admit(path, "delegate", "parent", {
        generation,
        eventId: "delegate-2",
        arguments: {},
      }),
    ).toMatchObject({ outcome: "rejected" });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stopping a reserved parent cancels only its matching generation and retains its claim", () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-host-"));
  try {
    const path = join(dir, "state");
    const start = lifecycle(path, "start", "parent", {
      purpose: "work",
      scope: "issue",
      repositories: ["org/repo"],
    });
    if (!("value" in start)) return expect.unreachable("start failed");
    const generation = (start.value as { generation: string }).generation;
    const db = new Database(path + ".autonomy.sqlite");
    const reservation = {
      id: "r1",
      revision: "v1",
      parent: "parent",
      taskId: "org/repo#7",
      slotId: "slot",
      grant: {
        purpose: "work",
        scope: "issue",
        repositories: ["org/repo"],
        issues: ["org/repo#7"],
        operations: ["research"],
      },
      startsAt: 100,
      endsAt: 200,
      expiresAt: 190,
      target: "research" as const,
      state: { kind: "approved" as const },
    };
    expect(
      registerReservationSlot(db, {
        id: "slot",
        startsAt: 100,
        endsAt: 200,
        capacity: 1,
      }),
    ).toEqual({ ok: true });
    expect(
      approveReservation(db, reservation, ["gh:org/repo#7"], null),
    ).toEqual({ ok: true });
    expect(
      consumeReservation(
        db,
        "r1",
        { revision: "v1", caller: "parent", now: 150, occupied: false },
        generation,
        () => {},
      ),
    ).toEqual({ ok: true });
    expect(
      lifecycle(path, "stop", "parent", { generation: "stale" }),
    ).toMatchObject({ outcome: "rejected" });
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "consumed",
      generation,
    });
    expect(lifecycle(path, "stop", "parent", { generation })).toMatchObject({
      value: { active: false },
    });
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "cancelled",
      generation,
    });
    expect(db.query("SELECT identity FROM reservation_claims").all()).toEqual([
      { identity: "gh:org/repo#7" },
    ]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expiration stops the matching reservation and keeps the identity claimed", () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-expiry-"));
  try {
    const path = join(dir, "state");
    const start = lifecycle(path, "start", "parent", {
      purpose: "work",
      scope: "issue",
      repositories: ["org/repo"],
    });
    if (!("value" in start)) return expect.unreachable("start failed");
    const generation = (start.value as { generation: string }).generation;
    const db = new Database(path + ".autonomy.sqlite");
    const reservation = {
      id: "r1",
      revision: "v1",
      parent: "parent",
      taskId: "org/repo#7",
      slotId: "s1",
      grant: {
        purpose: "work",
        scope: "issue",
        repositories: ["org/repo"],
        issues: ["org/repo#7"],
        operations: ["research"],
      },
      startsAt: 100,
      endsAt: 200,
      expiresAt: 190,
      target: "research" as const,
      state: { kind: "approved" as const },
    };
    expect(
      registerReservationSlot(db, {
        id: "s1",
        startsAt: 100,
        endsAt: 200,
        capacity: 1,
      }),
    ).toEqual({ ok: true });
    expect(
      approveReservation(db, reservation, ["gh:org/repo#7"], null),
    ).toEqual({ ok: true });
    expect(
      consumeReservation(
        db,
        "r1",
        { revision: "v1", caller: "parent", now: 150, occupied: false },
        generation,
        () => {},
      ),
    ).toEqual({ ok: true });
    db.run("UPDATE registrations SET expires=? WHERE threadId='parent'", [
      Date.now() - 1,
    ]);
    expect(lifecycle(path, "status", "parent", {})).toMatchObject({
      value: { active: false },
    });
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "cancelled",
      generation,
    });
    expect(db.query("SELECT identity FROM reservation_claims").all()).toEqual([
      { identity: "gh:org/repo#7" },
    ]);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
