import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

import { cursorSession } from "./session.ts";
import { fakeCursor } from "./testing/fake-cursor.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const fixture = async (env: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-session-"));
  dirs.push(dir);
  const fake = fakeCursor();
  const session = cursorSession({
    env: { XDG_CONFIG_HOME: dir, ...env },
    loadSdk: fake.loadSdk,
  });
  return { dir, fake, session };
};

describe("cursorSession", () => {
  test.each([
    { name: "identity first", first: "me" as const },
    { name: "catalog first", first: "models" as const },
  ])("waits for both concurrent turn checks with $name", async ({ first }) => {
    const { session, fake } = await fixture();
    expect((await session.login(7)).isOk()).toBe(true);
    const me = Promise.withResolvers<void>();
    const models = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let count = 0;
    const wait = async (gate: Promise<void>) => {
      if (++count === 2) entered.resolve();
      await gate;
    };

    fake.state.beforeMe = () => wait(me.promise);
    fake.state.beforeModels = () => wait(models.promise);
    let finished = false;
    let prepared = false;
    const pending = session
      .forTurn(() => {
        prepared = true;
      })
      .then((result) => {
        finished = true;
        return result;
      });
    const overlapped = await Promise.race([
      entered.promise.then(() => true),
      Bun.sleep(2000).then(() => false),
    ]);
    expect(prepared).toBe(true);
    (first === "me" ? me : models).resolve();
    await Bun.sleep(10);
    expect(finished).toBe(false);
    me.resolve();
    models.resolve();
    const result = await pending;
    expect(overlapped).toBe(true);
    expect(result.isOk() && result.value.identity.teamId).toBe(7);
    expect(result.isOk() && result.value.catalog?.isOk()).toBe(true);
    expect(fake.calls.slice(1)).toEqual([
      { operation: "me", apiKey: fake.state.key, teamId: 7 },
      { operation: "models", apiKey: fake.state.key, teamId: 7 },
    ]);
  });

  test("rejects a turn when the login changes during concurrent checks", async () => {
    const { session, fake } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fake.state.beforeModels = async () => {
      entered.resolve();
      await release.promise;
    };

    const pending = session.forTurn();
    await entered.promise;
    expect((await session.login(2)).isOk()).toBe(true);
    release.resolve();
    const result = await pending;
    expect(result.isErr() && result.error.kind).toBe("configuration");
  });

  test("allows concurrent identity checks and operations under the same login", async () => {
    const { session, fake } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    const bothEntered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let entered = 0;
    fake.state.beforeMe = async () => {
      entered++;
      if (entered === 2) bothEntered.resolve();
      await release.promise;
    };

    const first = session.models();
    const second = session.models();
    const reached = await Promise.race([
      bothEntered.promise.then(() => true),
      Bun.sleep(2000).then(() => false),
    ]);
    release.resolve();
    expect(reached).toBe(true);
    expect((await first).isOk()).toBe(true);
    expect((await second).isOk()).toBe(true);
  });

  test("refuses an identity check if the login changes while it is in progress", async () => {
    const { session, fake } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fake.state.beforeMe = async () => {
      entered.resolve();
      await release.promise;
    };

    const pending = session.models();
    await entered.promise;
    expect((await session.login(2)).isOk()).toBe(true);
    release.resolve();
    const result = await pending;
    expect(result.isErr() && result.error.kind).toBe("configuration");
    expect(fake.calls.filter((call) => call.operation === "models")).toEqual(
      [],
    );
  });

  test("allows another session while an operation is still running", async () => {
    const { session } = await fixture();
    expect((await session.login(null)).isOk()).toBe(true);
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: () => void;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = session.withSession(async () => {
      started();
      await waiting;
      return Result.ok("finished");
    });
    await entered;
    const second = await session.models();
    finish();
    expect(second.isOk()).toBe(true);
    expect((await first).unwrapOr(null)).toBe("finished");
  });

  test("makes no SDK calls without a dedicated login", async () => {
    const { session, fake } = await fixture({ CURSOR_API_KEY: "another-key" });
    const result = await session.models();
    expect(result.isErr() && result.error.kind).toBe("logged_out");
    expect(fake.calls).toEqual([]);
  });

  test("uses the dedicated key and selected team for identity and catalog", async () => {
    const { session, fake, dir } = await fixture({
      CURSOR_API_KEY: "another-key",
      GROK_BUILD_API_KEY: "different-key",
    });
    fake.state.models = [{ id: "new-family", displayName: "New" }];
    expect((await session.login(123)).isOk()).toBe(true);
    const result = await session.models();
    expect(result.isOk() && result.value.models[0]?.selection).toEqual({
      id: "new-family",
    });
    expect(fake.calls).toEqual([
      { operation: "login" },
      { operation: "me", apiKey: fake.state.key, teamId: 123 },
      { operation: "models", apiKey: fake.state.key, teamId: 123 },
    ]);
    expect(
      await readFile(join(dir, "harnexus", "cursor.json"), "utf8"),
    ).not.toContain(fake.state.key);
  });

  test("rejects an empty backend override before changing the previous login", async () => {
    const { dir, fake, session } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    const overridden = cursorSession({
      env: { XDG_CONFIG_HOME: dir, CURSOR_BACKEND_URL: "" },
      loadSdk: fake.loadSdk,
    });
    const rejected = await overridden.login(2);
    expect(rejected.isErr() && rejected.error.kind).toBe("configuration");
    const result = await session.models();
    expect(result.isOk() && result.value.identity.teamId).toBe(1);
  });

  test("rejects an unrecognized catalog shape", async () => {
    const { session, fake } = await fixture();
    expect((await session.login(null)).isOk()).toBe(true);
    fake.state.models = [
      { id: "model", displayName: null as unknown as string },
    ];
    const result = await session.models();
    expect(result.isErr() && result.error.kind).toBe("sdk");
  });

  test("a failed re-login cannot pair the old key with a new team", async () => {
    const { session, fake } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    fake.state.loginFails = true;
    expect((await session.login(2)).isErr()).toBe(true);
    expect((await session.models()).isErr()).toBe(true);
    expect(fake.calls.map((call) => call.operation)).toEqual([
      "login",
      "login",
    ]);
  });

  test("logout and a login without a team clear the previous team", async () => {
    const { session, fake } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    expect((await session.logout()).isOk()).toBe(true);
    const loggedOut = await session.models();
    expect(loggedOut.isErr() && loggedOut.error.kind).toBe("logged_out");
    expect((await session.login(null)).isOk()).toBe(true);
    expect((await session.models()).isOk()).toBe(true);
    expect(fake.calls.at(-1)).toEqual({
      operation: "models",
      apiKey: fake.state.key,
    });
  });

  test("keeps a failed logout disabled", async () => {
    const { session, fake } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    fake.state.logoutFails = true;
    expect((await session.logout()).isErr()).toBe(true);
    const result = await session.models();
    expect(result.isErr() && result.error.kind).toBe("configuration");
    expect(fake.calls.map((call) => call.operation)).toEqual(["login"]);
  });

  test("uses the login reference when the user ID is absent", async () => {
    const { session, fake } = await fixture();
    delete fake.state.userId;
    expect((await session.login(null)).isOk()).toBe(true);
    const result = await session.models();
    expect(result.isOk() && result.value.identity).toEqual({
      userId: null,
      loginId: expect.any(String),
      teamId: null,
    });
  });

  test.each([
    { name: "null response", user: null },
    { name: "string user ID", user: { userId: "42" } },
    { name: "invalid numeric user ID", user: { userId: -1 } },
  ])("rejects $name before retrieving models", async ({ user }) => {
    const { session, fake } = await fixture();
    fake.state.userResponse = user;
    expect((await session.login(null)).isOk()).toBe(true);
    const result = await session.models();
    expect(result.isErr() && result.error.kind).toBe("sdk");
    expect(fake.calls.map((call) => call.operation)).toEqual(["login", "me"]);
  });

  test("refuses a key whose settings no longer match", async () => {
    const { session, fake, dir } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    const path = join(dir, "harnexus", "cursor-auth.json");
    const stored = fake.stores.get(path);
    expect(stored).toBeDefined();
    if (stored) fake.stores.set(path, { ...stored, apiKey: "different-key" });
    expect((await session.models()).isErr()).toBe(true);
    expect(fake.calls.map((call) => call.operation)).toEqual(["login"]);
  });

  test("rejects expired credentials before catalog calls", async () => {
    const { session, fake, dir } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    const path = join(dir, "harnexus", "cursor-auth.json");
    const stored = fake.stores.get(path);
    expect(stored).toBeDefined();
    if (stored)
      fake.stores.set(path, { ...stored, apiKeyExpiresAtMs: Date.now() - 1 });
    const result = await session.models();
    expect(result.isErr() && result.error.kind).toBe("logged_out");
    expect(fake.calls.map((call) => call.operation)).toEqual(["login"]);
  });

  test("rejects a team changed independently of the login", async () => {
    const { session, fake, dir } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    const path = join(dir, "harnexus", "cursor.json");
    const settings = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      unknown
    >;
    await writeFile(path, JSON.stringify({ ...settings, teamId: 2 }));
    expect((await session.models()).isErr()).toBe(true);
    expect(fake.calls.map((call) => call.operation)).toEqual(["login"]);
  });

  test("rejects inconsistent settings before calling the SDK", async () => {
    const { session, fake, dir } = await fixture();
    expect((await session.login(1)).isOk()).toBe(true);
    await writeFile(join(dir, "harnexus", "cursor.json"), "{}");
    expect((await session.models()).isErr()).toBe(true);
    expect(fake.calls.map((call) => call.operation)).toEqual(["login"]);
  });

  test.each([
    { name: "backend", env: { CURSOR_BACKEND_URL: "https://example.invalid" } },
    { name: "website", env: { CURSOR_WEBSITE_URL: "https://example.invalid" } },
    { name: "empty backend", env: { CURSOR_BACKEND_URL: "" } },
    { name: "empty website", env: { CURSOR_WEBSITE_URL: "" } },
    {
      name: "API base",
      env: { CURSOR_API_BASE_URL: "https://example.invalid" },
    },
  ])("rejects an overridden $name before login", async ({ env }) => {
    const { session, fake } = await fixture(env);
    expect((await session.login(null)).isErr()).toBe(true);
    expect(fake.calls).toEqual([]);
  });
});

describe("official Cursor credential store", () => {
  test("loads and clears synthetic credentials without authentication", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-sdk-store-"));
    dirs.push(dir);
    const { Cursor, FileCredentialStore } = await import("@cursor/sdk");
    const store = new FileCredentialStore(join(dir, "auth.json"));
    expect(await Cursor.auth.status({ store })).toEqual({
      status: "logged-out",
    });
    await store.save({
      version: 1,
      backendUrl: "https://api2.cursor.sh",
      apiKey: "synthetic-key",
      createdAtMs: Date.now(),
      apiKeyExpiresAtMs: Date.now() + 60000,
    });
    expect((await Cursor.auth.status({ store })).status).toBe("logged-in");
    await Cursor.auth.logout({ store });
    expect(await Cursor.auth.status({ store })).toEqual({
      status: "logged-out",
    });
  });
});
