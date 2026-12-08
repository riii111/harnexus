import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createObserverGateway } from "../features/link/observer-gateway.ts";
import {
  readObserverSetting,
  requestObserver,
  serveObserverInbox,
} from "../infra/observer-inbox.boundary.ts";
import { runHarnexus } from "./harnexus-command.ts";
import { runObserver } from "./observer-command.ts";

let dir: string;
let close: (() => void) | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "harnexus-observer-cli-"));
});

afterEach(async () => {
  close?.();
  close = undefined;
  await rm(dir, { recursive: true, force: true });
});

const observer = async (op: string, ...args: string[]) => {
  const run = await runObserver([op, ...args], {
    env: {
      HARNEXUS_STATE_PATH: join(dir, "state", "threads.json"),
      CODEX_THREAD_ID: "run-1",
    },
    readStdin: async () => JSON.stringify(event),
    timeoutMs: 200,
  });
  return {
    code: run.code,
    answer: JSON.parse(run.stdout) as Record<string, unknown>,
  };
};

const event = {
  threadId: "parent",
  generation: "g1",
  eventId: "e1",
  prompt: "found",
};

// A bridge that opened the inbox as the real one does, answering parents and events without a store or the app.
const openBridge = async () => {
  const stateDir = join(dir, "state");
  const served = await serveObserverInbox(
    stateDir,
    createObserverGateway({
      readSetting: async () => (await readObserverSetting(stateDir)).unwrap(),
      parents: (source) => ({ value: [{ threadId: "parent", source }] }),
      deliver: async (source, senderThreadId, delivered) => ({
        outcome: "done",
        source,
        senderThreadId,
        delivered,
      }),
    }).handle,
    { root: dir, pollMs: 5 },
  );
  close = served.unwrap().close;
  return served.unwrap().inbox;
};

describe("harnexus observer", () => {
  test("reports the inbox off before it is switched on", async () => {
    const status = await observer("status");

    expect(status).toEqual({
      code: 0,
      answer: { outcome: "done", enabled: false, inbox: null, observers: [] },
    });
  });

  test("keeps the setting for later starts once switched on", async () => {
    await observer("enable");

    const status = await observer("status");

    expect(status.answer).toMatchObject({ enabled: true });
  });

  test("probes a running bridge without sending anything to a thread", async () => {
    await observer("enable");
    const inbox = await openBridge();

    const probe = await observer("probe");

    expect(probe).toEqual({
      code: 0,
      answer: {
        outcome: "done",
        enabled: true,
        inbox,
        operations: ["parents", "event"],
      },
    });
  });

  test("fails the probe as not sent while the inbox is off, without asking a bridge", async () => {
    const probe = await observer("probe");

    expect(probe).toMatchObject({
      code: 2,
      answer: { outcome: "not_sent", enabled: false },
    });
  });

  test("fails the probe as not sent when no bridge opened the inbox", async () => {
    await observer("enable");

    const probe = await observer("probe");

    expect(probe).toMatchObject({
      code: 2,
      answer: { outcome: "not_sent", step: "beacon", code: "ENOENT" },
    });
  });

  test("is refused by a running bridge as soon as it is switched off", async () => {
    await observer("enable");
    await openBridge();
    await observer("disable");

    const answer = await requestObserver(
      join(dir, "state"),
      '{"version":1,"query":"capabilities"}',
      2000,
      5,
    );

    expect(JSON.parse(answer.unwrap())).toMatchObject({ outcome: "not_sent" });
  });

  test("registers an observer once for later starts and names the source a parent binds", async () => {
    const registered = await observer("register", "dot");
    await observer("disable");

    const status = await observer("status");

    expect(registered.answer).toMatchObject({
      outcome: "done",
      observers: ["dot"],
      sourceThreadId: "observer:dot",
    });
    expect(status.answer).toMatchObject({ enabled: false, observers: ["dot"] });
  });

  test("stops listing an observer once it is unregistered", async () => {
    await observer("register", "dot");
    await observer("register", "other");

    const unregistered = await observer("unregister", "dot");

    expect(unregistered.answer).toMatchObject({ observers: ["other"] });
  });

  test("asks for parents and delivers an event from a read-only state folder", async () => {
    await observer("enable");
    await observer("register", "dot");
    await openBridge();
    const stateDir = join(dir, "state");
    const before = await readdir(stateDir);
    await chmod(stateDir, 0o500);

    const parents = await observer("parents", "dot");
    const delivered = await observer("event", "dot");
    const after = await readdir(stateDir);
    await chmod(stateDir, 0o700);

    expect(parents).toEqual({
      code: 0,
      answer: {
        outcome: "done",
        parents: [{ threadId: "parent", source: "observer:dot" }],
      },
    });
    expect(delivered).toEqual({
      code: 0,
      answer: {
        outcome: "done",
        source: "observer:dot",
        senderThreadId: "run-1",
        delivered: event,
      },
    });
    expect(after).toEqual(before);
  });

  test("fails an event as not sent while the inbox is off, without asking a bridge", async () => {
    const delivered = await observer("event", "dot");

    expect(delivered).toMatchObject({
      code: 2,
      answer: { outcome: "not_sent", enabled: false },
    });
  });

  test("refuses an event outside a thread before asking a bridge", async () => {
    await observer("enable");

    const run = await runObserver(["event", "dot"], {
      env: { HARNEXUS_STATE_PATH: join(dir, "state", "threads.json") },
      readStdin: async () => JSON.stringify(event),
      timeoutMs: 200,
    });

    expect(run.code).toBe(5);
    expect(run.stderr).toContain("CODEX_THREAD_ID");
  });

  test("refuses an observer name that could not be registered", async () => {
    const registered = await observer("register", "observer:dot");

    expect(registered).toMatchObject({
      code: 5,
      answer: { outcome: "invalid" },
    });
  });

  test("rejects an unknown operation with the usage", async () => {
    const run = await runHarnexus(["observer", "send"], {
      env: { HARNEXUS_STATE_PATH: join(dir, "threads.json") },
      cwd: dir,
      readStdin: async () => "",
    });

    expect(run.code).toBe(5);
    expect(run.stderr).toContain(
      "harnexus observer enable|disable|status|probe",
    );
  });
});
