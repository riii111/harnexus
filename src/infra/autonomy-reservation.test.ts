import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { admit, lifecycle, settle } from "./autonomy.boundary.ts";
import {
  admitReservationNotification,
  approveReservation,
  consumeReservation,
  findReservation,
  registerReservationSlot,
  settleReservationNotification,
} from "./reservation-store.ts";

test("runs a simulated reservation through notification, parent registration, delegation, report and stop", () => {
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
    const reservation = {
      id: "r1",
      revision: "v1",
      parent: "parent",
      taskId: "org/repo#7",
      slotId: "slot",
      grant: { ...grant, operations: ["research"] },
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
    expect(admitReservationNotification(db, "r1", "v1")).toEqual({ ok: true });
    expect(settleReservationNotification(db, "r1", "v1", "done")).toEqual({
      ok: true,
    });
    expect(
      consumeReservation(
        db,
        "r1",
        { revision: "v1", caller: "parent", now: 150, occupied: false },
        "g1",
        (db) => {
          db.run("INSERT INTO registrations VALUES (?,?,1,?,NULL)", [
            "parent",
            "g1",
            JSON.stringify(grant),
          ]);
        },
      ),
    ).toEqual({ ok: true });
    const delegated = admit(path, "delegate", "parent", {
      generation: "g1",
      eventId: "delegate-1",
      arguments: {},
    });
    if (!("value" in delegated))
      return expect.unreachable("delegation not admitted");
    expect(settle(path, delegated.value, "done", "child")).toHaveProperty(
      "value",
    );
    expect(
      lifecycle(path, "report-write", "parent", {
        parentThreadId: "parent",
        generation: "g1",
        taskId: "org/repo#7",
        eventId: "report-1",
        expectedRevision: 0,
        workerThreadId: "child",
        payload: { target: "research" },
      }),
    ).toHaveProperty("value");
    expect(
      lifecycle(path, "stop", "parent", { generation: "g1" }),
    ).toMatchObject({ value: { active: false } });
    expect(findReservation(db, "r1")?.state).toEqual({
      kind: "cancelled",
      generation: "g1",
    });
    expect(
      admit(path, "delegate", "parent", {
        generation: "g1",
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
