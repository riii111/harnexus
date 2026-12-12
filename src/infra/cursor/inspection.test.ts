import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectCursorLogin } from "./session.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("inspectCursorLogin", () => {
  test("leaves an unconfigured home untouched", async () => {
    const dir = await fixture();
    expect(await inspectCursorLogin({ env: { XDG_CONFIG_HOME: dir } })).toBe(
      "not_configured",
    );
    expect(await Bun.file(join(dir, "harnexus", "cursor.json")).exists()).toBe(
      false,
    );
  });

  test("recognizes a local login without changing its files", async () => {
    const dir = await configured();
    const path = join(dir, "harnexus", "cursor-auth.json");
    const before = await readFile(path, "utf8");
    expect(await inspectCursorLogin({ env: { XDG_CONFIG_HOME: dir } })).toBe(
      "configured",
    );
    expect(await readFile(path, "utf8")).toBe(before);
  });

  test("recognizes locally expired credentials", async () => {
    const dir = await configured(1);
    expect(await inspectCursorLogin({ env: { XDG_CONFIG_HOME: dir } })).toBe(
      "expired",
    );
  });

  test("reports damaged credentials without disclosing their contents", async () => {
    const dir = await configured();
    await writeFile(
      join(dir, "harnexus", "cursor-auth.json"),
      "synthetic-secret",
    );
    expect(await inspectCursorLogin({ env: { XDG_CONFIG_HOME: dir } })).toBe(
      "invalid",
    );
  });
});

const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-inspect-"));
  dirs.push(dir);
  return dir;
};

const configured = async (expiry = Date.now() + 60000) => {
  const dir = await fixture();
  const config = join(dir, "harnexus");
  await mkdir(config);
  const key = "synthetic-key";
  const loginId = "11111111-1111-4111-8111-111111111111";
  const keyDigest = createHash("sha256")
    .update(JSON.stringify([key, loginId, null]))
    .digest("hex");
  await writeFile(
    join(config, "cursor.json"),
    JSON.stringify({ version: 1, loginId, keyDigest, teamId: null }),
  );
  await writeFile(
    join(config, "cursor-auth.json"),
    JSON.stringify({
      version: 1,
      apiKey: key,
      backendUrl: "https://api2.cursor.sh",
      createdAtMs: 1,
      apiKeyExpiresAtMs: expiry,
    }),
  );
  return dir;
};
