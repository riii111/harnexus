import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startCloudSession } from "./cloud-new.boundary.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

// A stand-in for claude that prints what --cloud prints, with terminal colors, then waits to be stopped.
const fakeClaude = async (body: string) => {
  const root = await mkdtemp(join(tmpdir(), "harnexus-cloud-new-"));
  roots.push(root);
  const file = join(root, "claude");
  await writeFile(
    file,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${root}/args"\n${body}\nsleep 30\n`,
  );
  await chmod(file, 0o755);
  return { file, root };
};

describe("startCloudSession", () => {
  test.each([
    { name: "session_", sessionId: "session_01NfjPqrHtNPEcDZP4SkBFGT" },
    { name: "cse_", sessionId: "cse_01AbCdEfGhIj" },
  ])(
    "reads a $name ID from claude --cloud and stops the process",
    async ({ sessionId }) => {
      const { file, root } = await fakeClaude(
        `printf '\\033[1mCreated cloud session: README 要約\\033[0m\\r\\nView: https://claude.ai/code/${sessionId}?from=cli&m=0\\r\\n'`,
      );
      const started = Date.now();

      const run = await startCloudSession(file, "summarize it", {
        cwd: root,
        env: { PATH: process.env.PATH },
        timeoutMs: 3_000,
      });

      expect(run.isOk() && run.value).toEqual({
        sessionId,
        title: "README 要約",
      });
      expect(Date.now() - started).toBeLessThan(10_000);
    },
  );

  test("waits for the whole session id when it is printed in pieces", async () => {
    const { file, root } = await fakeClaude(
      `printf 'View: https://claude.ai/code/session_01AbCdEf'; sleep 0.5; printf 'GhIjKl\\r\\n'`,
    );

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
    });

    expect(run.unwrap().sessionId).toBe("session_01AbCdEfGhIjKl");
  });

  test("fails without terminal colors when claude prints no session in time", async () => {
    const { file, root } = await fakeClaude(
      `printf '\\033[31mStill starting\\033[0m\\n'`,
    );

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 1_000,
    });

    expect(run.isErr() && run.error.message).toBe("Still starting");
  });

  test("names a start that could not run in the folder as one that started nothing", async () => {
    const { file, root } = await fakeClaude("");

    const run = await startCloudSession(file, "summarize it", {
      cwd: join(root, "gone"),
      env: { PATH: process.env.PATH },
    });

    expect(run.isErr() && run.error.mayHaveStarted).toBe(false);
  });

  test("names a start that printed no session in time as one that may have started", async () => {
    const { file, root } = await fakeClaude(`printf 'starting\\n'`);

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 1_000,
    });

    expect(run.isErr() && run.error.mayHaveStarted).toBe(true);
  });

  test("gives BSD script a pipe as its input, as on macOS", async () => {
    const { file, root } = await fakeClaude(
      `printf 'View: https://claude.ai/code/session_01NfjPqrHtNPEcDZP4SkBFGT\\n'`,
    );
    // Like macOS script, it fails unless its input is a pipe, and runs the command after the file.
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "script"),
      `#!/bin/sh\n[ -p /dev/stdin ] || { echo 'script: tcgetattr/ioctl: Operation not supported on socket'; exit 1; }\nshift 2\nexec "$@"\n`,
    );
    await chmod(join(bin, "script"), 0o755);

    const run = await startCloudSession(file, "it's a \\ test", {
      cwd: root,
      env: { PATH: `${bin}:${process.env.PATH}` },
      platform: "darwin",
    });

    expect(run.unwrap().sessionId).toBe("session_01NfjPqrHtNPEcDZP4SkBFGT");
    expect(await readFile(join(root, "args"), "utf8")).toBe(
      "--cloud it's a \\ test --permission-mode auto\n",
    );
  });

  test("fails at once when BSD script ends without a session", async () => {
    const { root } = await fakeClaude("");
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(
      join(bin, "script"),
      "#!/bin/sh\necho 'Not logged in'\nexit 1\n",
    );
    await chmod(join(bin, "script"), 0o755);
    const started = Date.now();

    const run = await startCloudSession(join(root, "claude"), "go", {
      cwd: root,
      env: { PATH: `${bin}:${process.env.PATH}` },
      platform: "darwin",
      timeoutMs: 10_000,
    });

    expect(run.isErr() && run.error.message).toContain("Not logged in");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("keeps a title whose character arrives in separate chunks", async () => {
    const { file, root } = await fakeClaude(
      `printf 'Created cloud session: \\343'; sleep 0.2; printf '\\201\\202\\r\\nView: https://claude.ai/code/session_01NfjPqrHtNPEcDZP4SkBFGT\\r\\n'`,
    );

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
    });

    expect(run.unwrap().title).toBe("あ");
  });

  test("says when claude asks to trust the folder", async () => {
    const { file, root } = await fakeClaude(
      `printf 'Quick safety check: Is this a project you created or one you trust?\\n'`,
    );

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
    });

    expect(run.isErr() && run.error.message).toContain("trust");
  });

  test("says when claude asks to trust the folder with cursor moves between its words", async () => {
    const { file, root } = await fakeClaude(
      `printf 'Is\\033[1Cthis\\033[1Ca\\033[1Cproject\\033[1Cyou\\033[1Ccreated\\033[1Cor\\033[1Cone\\033[1Cyou\\033[1Ctrust?\\r\\nEnter\\033[1Cto\\033[1Cconfirm\\033[1C·\\033[1CEsc\\033[1Cto\\033[1Ccancel\\r\\n'`,
    );

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 10_000,
    });

    expect(run.isErr() && run.error.message).toBe(
      `claude asks whether to trust ${root}; open claude there once and trust it`,
    );
  });

  test("fails at once with the question when claude waits on another dialog", async () => {
    const { file, root } = await fakeClaude(
      `printf 'Turn\\033[1Con\\033[1Cthe\\033[1Cnew\\033[1Cmode?\\r\\n\\033[2C1.\\033[1CYes\\r\\nEnter\\033[1Cto\\033[1Cconfirm\\033[1C·\\033[1CEsc\\033[1Cto\\033[1Ccancel\\r\\n'`,
    );
    const started = Date.now();

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 10_000,
    });

    expect(run.isErr() && run.error).toMatchObject({
      message: `claude asks "Turn on the new mode?" before starting in ${root}; open claude there once and answer it`,
      mayHaveStarted: false,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("fails with what claude printed last when it starts nothing", async () => {
    const { file, root } = await fakeClaude(
      `printf 'Not logged in\\n'; exit 1`,
    );

    const run = await startCloudSession(file, "summarize it", {
      cwd: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 5_000,
    });

    expect(run.isErr() && run.error.message).toContain("Not logged in");
  });
});
