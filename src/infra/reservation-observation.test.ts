import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  registeredObservationReader,
  reservationObservations,
} from "./reservation-observation.boundary.ts";

const time = Date.parse("2030-01-01T06:00:00Z");
const proposal = {
  taskId: "org/repo#7",
  identities: ["gh:org/repo#7"],
  slotId: "morning",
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
const reservation = {
  id: "r1",
  revision: "v1",
  parent: "parent",
  taskId: proposal.taskId,
  slotId: proposal.slotId,
  grant: proposal.grant,
  startsAt: Date.parse(proposal.startsAt),
  endsAt: Date.parse(proposal.endsAt),
  expiresAt: Date.parse(proposal.expiresAt),
  target: "research" as const,
  state: { kind: "approved" as const },
};
const response = {
  candidate,
  reservationId: "r1",
  revision: "v1",
  clear: true,
  observedAt: time,
  validUntil: time + 5000,
};
const setup = () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE reservation_confirmations(id TEXT,revision TEXT,proposal TEXT,candidate TEXT,outcome TEXT);
    CREATE TABLE reservation_proposal_current(id TEXT,revision TEXT);
    CREATE TABLE reservation_proposals(id TEXT,revision TEXT,status TEXT,proposal TEXT);`);
  db.run("INSERT INTO reservation_confirmations VALUES (?,?,?,?,?)", [
    "r1",
    "v1",
    JSON.stringify(proposal),
    JSON.stringify(candidate),
    "confirmed",
  ]);
  db.run("INSERT INTO reservation_proposal_current VALUES (?,?)", ["r1", "v1"]);
  db.run("INSERT INTO reservation_proposals VALUES (?,?,?,?)", [
    "r1",
    "v1",
    "ready",
    JSON.stringify(proposal),
  ]);
  return db;
};

test("the fixed reader exchanges identifiers with a real isolated executable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reservation-observation-"));
  try {
    expect(
      await reservationObservations(registeredObservationReader(dir)).candidate(
        "org/repo#7",
        "morning",
      ),
    ).toBeNull();
    const folder = join(dir, ".config", "harnexus", "adapters");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, "reservation-observe");
    writeFileSync(
      file,
      `#!/usr/bin/python3\nimport json,sys\nrequest=json.load(sys.stdin)\nassert sys.argv[1:] == []\nassert request == {'kind':'candidate','taskId':'org/repo#7','slotId':'morning'}\nprint(${JSON.stringify(JSON.stringify({ candidate }))})\n`,
    );
    chmodSync(file, 0o700);
    const observer = reservationObservations(registeredObservationReader(dir));
    expect(await observer.candidate("org/repo#7", "morning")).toEqual(
      candidate,
    );
    expect(await observer.candidate("other", "morning")).toBeNull();
    chmodSync(file, 0o722);
    expect(await observer.candidate("org/repo#7", "morning")).toBeNull();
    chmodSync(file, 0o700);
    chmodSync(folder, 0o722);
    expect(await observer.candidate("org/repo#7", "morning")).toBeNull();
    chmodSync(folder, 0o700);
    const target = join(folder, "actual");
    writeFileSync(target, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    unlinkSync(file);
    symlinkSync(target, file);
    expect(await observer.candidate("org/repo#7", "morning")).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preflight requires the saved confirmed version and a fresh matching observation", async () => {
  const db = setup();
  let answer: unknown = response;
  const observer = reservationObservations(
    async () => answer,
    () => time + 1000,
  );
  expect(await observer.observe(db, reservation)).toEqual({
    reservationId: "r1",
    revision: "v1",
    clear: true,
    validUntil: time + 5000,
  });
  for (const changed of [
    { ...response, revision: "v2" },
    {
      ...response,
      candidate: { ...candidate, operations: ["research", "draft_pr"] },
    },
    { ...response, observedAt: time + 2000 },
    { ...response, validUntil: time + 31000 },
    { ...response, validUntil: time + 1000 },
    null,
  ]) {
    answer = changed;
    expect(await observer.observe(db, reservation)).toBeNull();
  }

  answer = { ...response, clear: false };
  expect(await observer.observe(db, reservation)).toMatchObject({
    clear: false,
  });
  expect(
    await observer.observe(db, { ...reservation, taskId: "other" }),
  ).toBeNull();
  db.run("UPDATE reservation_proposal_current SET revision='v2'");
  expect(await observer.observe(db, reservation)).toBeNull();
  db.close();
});
