import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createObserverGateway } from "../features/link/observer-gateway.ts";
import {
  readObserverSetting,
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

const observer = async (op: string) => {
  const run = await runObserver([op], {
    env: { HARNEXUS_STATE_PATH: join(dir, "state", "threads.json") },
    probeTimeoutMs: 200,
  });
  return {
    code: run.code,
    answer: JSON.parse(run.stdout) as Record<string, unknown>,
  };
};

// A bridge that opened the inbox as the real one does, reading the setting for every request.
const openBridge = async () => {
  const stateDir = join(dir, "state");
  const served = await serveObserverInbox(
    stateDir,
    createObserverGateway({
      isEnabled: async () =>
        (await readObserverSetting(stateDir)).unwrap().enabled,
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
      answer: { outcome: "done", enabled: false, inbox: null },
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
      answer: { outcome: "done", enabled: true, inbox, operations: [] },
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
    await observer("enable");
    const reachable = await observer("probe");
    await observer("disable");

    const run = await runObserver(["probe"], {
      env: { HARNEXUS_STATE_PATH: join(dir, "state", "threads.json") },
    });

    expect(reachable.code).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ outcome: "not_sent" });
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
