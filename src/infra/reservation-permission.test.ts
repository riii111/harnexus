import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runAutonomy } from "../cli/autonomy-command.ts";
import { reservationPermission } from "./reservation-permission.ts";
import { RESERVATION_SCHEMA } from "./reservation-store.ts";

const now = new Date(2030, 0, 1, 10);
const clock = () => now;
const query = (
  sourceThreadId: string,
  operation = "research",
  repository: string | null = "org/repo",
) => ({ sourceThreadId, operation, repository });
const database = () => {
  const db = new Database(":memory:");
  db.exec(
    RESERVATION_SCHEMA +
      `
    CREATE TABLE registrations(threadId TEXT PRIMARY KEY, active INTEGER, generation TEXT, expires INTEGER);
    CREATE TABLE sources(parent TEXT, generation TEXT, source TEXT, child INTEGER);
    CREATE TABLE delegate_handoffs(parent TEXT, generation TEXT, eventId TEXT, child TEXT);
    CREATE TABLE deliveries(parent TEXT, generation TEXT, eventId TEXT, caller TEXT, kind TEXT, outcome TEXT);
    CREATE TABLE reservation_provision_attempts(outcome TEXT,parent TEXT);
  `,
  );
  return db;
};

const reserve = (db: Database, kind = "consumed") => {
  const state = kind === "consumed" ? { kind, generation: "g1" } : { kind };
  const record = {
    id: "r1",
    revision: "v1",
    parent: "parent",
    taskId: "manual/task",
    slotId: "slot",
    startsAt: now.getTime() - 1,
    endsAt: now.getTime() + 10000,
    expiresAt: now.getTime() + 10000,
    target: "research",
    grant: {
      purpose: "purpose",
      scope: "scope",
      repositories: ["org/repo"],
      issues: [],
      operations: ["research"],
    },
    state,
  };
  db.run("INSERT INTO reservation_records VALUES (?,?,?)", [
    "r1",
    "parent",
    JSON.stringify(record),
  ]);
  db.run("INSERT INTO registrations VALUES (?,?,?,?)", [
    "parent",
    1,
    "g1",
    record.expiresAt,
  ]);
};

const delegate = (
  db: Database,
  caller: string,
  child: string,
  generation = "g1",
  outcome = "done",
) => {
  db.run("INSERT INTO sources VALUES (?,?,?,1)", ["parent", generation, child]);
  db.run("INSERT INTO delegate_handoffs VALUES (?,?,?,?)", [
    "parent",
    generation,
    child,
    child,
  ]);
  db.run("INSERT INTO deliveries VALUES (?,?,?,?,?,?)", [
    "parent",
    generation,
    child,
    caller,
    "delegate",
    outcome,
  ]);
};

test("only positively absent reservations and pending creations allow non-reserved classification", () => {
  const db = database();
  expect(reservationPermission(db, query("ordinary"), clock)).toEqual({
    decision: "not_reserved",
  });
  db.run("INSERT INTO reservation_provision_attempts VALUES ('sending',NULL)");
  expect(reservationPermission(db, query("ordinary"), clock)).toEqual({
    decision: "unknown",
  });
  db.close();
});

test("reserved parent and verified descendants obey generation, scope, operation and stop", () => {
  const db = database();
  reserve(db);
  delegate(db, "parent", "child");
  delegate(db, "child", "grandchild");
  expect(reservationPermission(db, query("parent"), clock)).toEqual({
    decision: "allowed",
  });
  expect(reservationPermission(db, query("grandchild"), clock)).toEqual({
    decision: "allowed",
  });
  expect(reservationPermission(db, query("child", "merge"), clock)).toEqual({
    decision: "denied",
  });
  expect(
    reservationPermission(db, query("child", "research", "other/repo"), clock),
  ).toEqual({ decision: "denied" });
  expect(
    reservationPermission(db, query("child", "unknown", null), clock),
  ).toEqual({ decision: "denied" });
  expect(reservationPermission(db, query("unrelated"), clock)).toEqual({
    decision: "unknown",
  });
  db.run("UPDATE registrations SET active=0 WHERE threadId='parent'");
  expect(reservationPermission(db, query("grandchild"), clock)).toEqual({
    decision: "denied",
  });
  db.close();
});

test("unverified, stale and not-yet-consumed parents never become non-reserved", () => {
  const db = database();
  reserve(db);
  delegate(db, "parent", "stale", "old");
  delegate(db, "parent", "unknown", "g1", "unknown");
  expect(reservationPermission(db, query("stale"), clock)).toEqual({
    decision: "denied",
  });
  expect(reservationPermission(db, query("unknown"), clock)).toEqual({
    decision: "unknown",
  });
  db.close();
  const pending = database();
  reserve(pending, "approved");
  expect(reservationPermission(pending, query("parent"), clock)).toEqual({
    decision: "denied",
  });
  pending.close();
});

test("the CLI returns an unknown decision when its store cannot be opened", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-permission-cli-"));
  try {
    const result = await runAutonomy(["reservation-permission"], {
      env: { HARNEXUS_STATE_PATH: join(dir, "state") },
      readStdin: async () => JSON.stringify(query("ordinary")),
    });
    expect(JSON.parse(result.stdout)).toEqual({ decision: "not_reserved" });
    const invalid = await runAutonomy(["reservation-permission"], {
      env: { HARNEXUS_STATE_PATH: "relative" },
      readStdin: async () => JSON.stringify(query("ordinary")),
    });
    expect(JSON.parse(invalid.stdout)).toEqual({ decision: "unknown" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
