import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  readObserverBeacon,
  readObserverSetting,
  requestObserver,
  serveObserverInbox,
  writeObserverSetting,
} from "./observer-inbox.boundary.ts";

let stateDir: string;
let root: string;
const closers: (() => void)[] = [];

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "harnexus-observer-state-"));
  root = await mkdtemp(join(tmpdir(), "harnexus-observer-root-"));
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await rm(stateDir, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

const serve = async (
  handle: (line: string) => Promise<string>,
  options: { staleMs?: number } = {},
) => {
  const served = await serveObserverInbox(stateDir, handle, {
    root,
    pollMs: 5,
    ...options,
  });
  if (served.isOk()) closers.push(served.value.close);
  return served;
};

describe("observer setting", () => {
  test("is off until it is switched on, and off again once switched off", async () => {
    const initial = await readObserverSetting(stateDir);
    await writeObserverSetting(stateDir, true);
    const enabled = await readObserverSetting(stateDir);
    await writeObserverSetting(stateDir, false);
    const disabled = await readObserverSetting(stateDir);

    expect([initial, enabled, disabled].map((read) => read.unwrap())).toEqual([
      { enabled: false },
      { enabled: true },
      { enabled: false },
    ]);
  });

  test("is off when its file is not a setting", async () => {
    await writeFile(join(stateDir, "observer.json"), '{"enabled":"yes"}');

    const read = await readObserverSetting(stateDir);

    expect(read.unwrap()).toEqual({ enabled: false });
  });
});

describe("observer inbox", () => {
  test("answers a request with the handler's line", async () => {
    await serve(async (line) => `answered ${line}`);

    const answer = await requestObserver(stateDir, "ping", 2000, 5);

    expect(answer.unwrap()).toBe("answered ping");
  });

  test("leaves no request or answer file behind after an answer", async () => {
    const served = await serve(async () => "ok");

    await requestObserver(stateDir, "ping", 2000, 5);

    const inbox = served.unwrap().inbox;
    expect([
      await readdir(join(inbox, "requests")),
      await readdir(join(inbox, "answers")),
    ]).toEqual([[], []]);
  });

  test("answers each request once when two bridges serve the same inbox", async () => {
    const seen: string[] = [];
    const handle = async (line: string) => {
      seen.push(line);
      return "ok";
    };

    await serve(handle);
    await serve(handle);

    await Promise.all(
      ["a", "b", "c"].map((line) => requestObserver(stateDir, line, 2000, 5)),
    );

    expect([...seen].sort()).toEqual(["a", "b", "c"]);
  });

  test("reports a request no bridge took as not taken and removes it", async () => {
    const served = await serve(async () => "ok");
    served.unwrap().close();

    const answer = await requestObserver(stateDir, "ping", 50, 5);

    expect(answer.isErr() && answer.error).toMatchObject({
      step: "answer",
      code: "ETIMEDOUT",
      taken: false,
    });
    expect(await readdir(join(served.unwrap().inbox, "requests"))).toEqual([]);
  });

  test("reports a request a bridge took without answering as taken", async () => {
    await serve(() => new Promise<string>(() => {}));

    const answer = await requestObserver(stateDir, "ping", 100, 5);

    expect(answer.isErr() && answer.error).toMatchObject({
      step: "answer",
      taken: true,
    });
  });

  test("fails at the beacon when no bridge has opened an inbox", async () => {
    const answer = await requestObserver(stateDir, "ping", 50, 5);

    expect(answer.isErr() && answer.error).toMatchObject({
      step: "beacon",
      code: "ENOENT",
      taken: false,
    });
  });

  test("fails at the write when the inbox cannot be written", async () => {
    await writeFile(
      join(stateDir, "observer-inbox.json"),
      JSON.stringify({ inbox: join(root, "missing"), pid: 1 }),
    );

    const answer = await requestObserver(stateDir, "ping", 50, 5);

    expect(answer.isErr() && answer.error).toMatchObject({
      step: "write",
      code: "ENOENT",
      taken: false,
    });
  });

  test("drops a request left before the stale limit without answering it", async () => {
    const seen: string[] = [];
    const served = await serve(async (line) => {
      seen.push(line);
      return "ok";
    });
    served.unwrap().close();
    const inbox = served.unwrap().inbox;
    const old = join(inbox, "requests", "old.json");
    await writeFile(old, "late");
    const past = new Date(Date.now() - 120_000);
    await utimes(old, past, past);

    await serve(async (line) => {
      seen.push(line);
      return "ok";
    });
    await requestObserver(stateDir, "fresh", 2000, 5);

    expect(seen).toEqual(["fresh"]);
    expect(await readdir(join(inbox, "answers"))).toEqual([]);
  });

  test("refuses an inbox folder other users can enter", async () => {
    const first = await serve(async () => "ok");
    first.unwrap().close();
    await rm(first.unwrap().inbox, { recursive: true });
    await mkdir(first.unwrap().inbox, { mode: 0o755 });

    const served = await serve(async () => "ok");

    expect(served.isErr() && served.error._tag).toBe("ObserverInboxUnsafe");
    expect(await readdir(first.unwrap().inbox)).toEqual([]);
  });

  test("names the inbox in the beacon beside the state", async () => {
    const served = await serve(async () => "ok");

    const beacon = await readObserverBeacon(stateDir);

    expect(beacon.unwrap()).toEqual({
      inbox: served.unwrap().inbox,
      pid: process.pid,
    });
  });
});
