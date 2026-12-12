import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { enterMaintenance } from "../src/infra/state-locks.ts";

const SOURCE_LAUNCHER = join(import.meta.dir, "..", "bin", "harnexus-codex");
let LAUNCHER: string;
const BUN = process.execPath;
const TIMEOUT = 20_000;
const NODE_REPL_IN_APP = "Contents/Resources/cua_node/bin/node_repl";
const CODEX_IN_APP =
  "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

let dir: string;
let fakeCodex: string;
let fakeApp: string;
let lingeringCodex: string;
let stdioFlagsCodex: string;
let hangingBun: string;
let reports = 0;
const launched: Bun.Subprocess[] = [];

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "harnexus-launcher-")));
  await mkdir(join(dir, "bin"));
  LAUNCHER = join(dir, "bin", "harnexus-codex");
  const notifier = join(dir, "notifier");
  await writeFile(
    notifier,
    `#!/usr/bin/perl\nuse JSON::PP;\nuse Encode qw(decode_utf8);\nopen my $out, ">", "$ENV{FAKE_NOTIFICATION_REPORT}.tmp" or exit 1;\nprint $out encode_json([map { decode_utf8($_) } @ARGV]);\nclose $out;\nrename "$ENV{FAKE_NOTIFICATION_REPORT}.tmp", $ENV{FAKE_NOTIFICATION_REPORT} or exit 1;\nexit 1 if ($ENV{FAKE_NOTIFICATION_MODE} // "") eq "fail";\nif (($ENV{FAKE_NOTIFICATION_MODE} // "") eq "delay") { sleep 2; open my $done, ">", "$ENV{FAKE_NOTIFICATION_REPORT}.done"; close $done; }\n`,
  );
  await chmod(notifier, 0o755);
  const ps = join(dir, "ps");
  await writeFile(ps, FAKE_PS);
  await chmod(ps, 0o755);
  const launchctl = join(dir, "launchctl");
  await writeFile(launchctl, FAKE_LAUNCHCTL);
  await chmod(launchctl, 0o755);
  await writeFile(
    LAUNCHER,
    (await Bun.file(SOURCE_LAUNCHER).text())
      .replaceAll("/usr/bin/osascript", notifier)
      .replaceAll("/bin/launchctl", launchctl)
      .replaceAll("/bin/ps", ps),
  );
  await chmod(LAUNCHER, 0o755);
  await symlink(join(import.meta.dir, "..", "src"), join(dir, "src"));
  fakeCodex = join(dir, "codex.js");
  await writeFile(fakeCodex, FAKE_CODEX);
  await chmod(fakeCodex, 0o755);
  fakeApp = join(dir, "ChatGPT.app");
  await mkdir(dirname(join(fakeApp, CODEX_IN_APP)), { recursive: true });
  await writeFile(join(fakeApp, CODEX_IN_APP), FAKE_CODEX);
  await chmod(join(fakeApp, CODEX_IN_APP), 0o755);
  const loopedCodex = join(dir, "Looped.app", CODEX_IN_APP);
  await mkdir(dirname(loopedCodex), { recursive: true });
  await symlink(LAUNCHER, loopedCodex);
  hangingBun = join(dir, "hung-bun");
  await writeFile(hangingBun, "#!/bin/sh\nexec /bin/sleep 30\n");
  await chmod(hangingBun, 0o755);
  stdioFlagsCodex = join(dir, "codex-stdio-flags.pl");
  await writeFile(stdioFlagsCodex, STDIO_FLAGS_CODEX);
  await chmod(stdioFlagsCodex, 0o755);
  lingeringCodex = join(dir, "codex-lingering.sh");
  await writeFile(lingeringCodex, LINGERING_CODEX);
  await chmod(lingeringCodex, 0o755);
});

afterAll(async () => {
  killLeftovers();
  await rm(dir, { recursive: true, force: true });
});

describe("delegation to the standard Codex", () => {
  test(
    "execs Codex keeping args, cwd, env, stdio and exit code",
    async () => {
      const cwd = join(dir, "work");
      await mkdir(cwd, { recursive: true });
      const { env, reportPath } = setup({
        FAKE_CODEX_EXIT: "7",
        CALLER_VALUE: "kept as is",
      });
      const args = ["exec", "--flag", "with space", ""];

      const proc = launch(args, env, { cwd, stdin: "hello\n" });
      const result = await finish(proc);
      const report = await readReport(reportPath);

      expect(result).toMatchObject({ stdout: "hello\n", exitCode: 7 });
      expect(report.pid).toBe(proc.pid);
      expect(report.argv).toEqual(args);
      expect(report.cwd).toBe(cwd);
      expect(report.env).toEqual({ ...env, HARNEXUS_LAUNCHER_ACTIVE: "1" });
      expect(existsSync(env.FAKE_NOTIFICATION_REPORT as string)).toBe(false);
    },
    TIMEOUT,
  );
});

describe("browser helper without the App environment", () => {
  test.each<{ name: string; args: string[] }>([
    {
      name: "sandbox",
      args: ["--flag", "sandbox", "macos", "--", "node", "a b"],
    },
    {
      name: "app-server over stdio",
      args: ["app-server", "--listen", "stdio://"],
    },
  ])(
    "delegates $name to the Codex bundled in the App that runs the helper keeping args and exit code without the bridge or launchd",
    async ({ args }) => {
      const { env, reportPath } = setup({
        ...HELPER_ENV,
        FAKE_CODEX_EXIT: "3",
        HARNEXUS_BUN_PATH: "/usr/bin/false",
      });

      const result = await finish(launch(args, env, { stdin: "in\n" }));
      const report = await readReport(reportPath);

      expect(result).toMatchObject({ stdout: "in\n", exitCode: 3 });
      expect(report.argv).toEqual(args);
      expect(report.env).toEqual({ ...env, HARNEXUS_LAUNCHER_ACTIVE: "1" });
      expect(existsSync(env.FAKE_NOTIFICATION_REPORT as string)).toBe(false);
      expect(existsSync(env.FAKE_LAUNCHCTL_REPORT as string)).toBe(false);
    },
    TIMEOUT,
  );

  test.each<{ name: string; args: string[]; parent: () => string }>([
    {
      name: "app-server from the App",
      args: ["app-server", "--listen", "stdio://"],
      parent: () => join(fakeApp, "Contents/MacOS/ChatGPT"),
    },
    {
      name: "app-server with extra arguments",
      args: [
        "app-server",
        "--listen",
        "stdio://",
        "--analytics-default-enabled",
      ],
      parent: () => join(fakeApp, NODE_REPL_IN_APP),
    },
    {
      name: "app-server without a listen option",
      args: ["app-server"],
      parent: () => join(fakeApp, NODE_REPL_IN_APP),
    },
    {
      name: "sandbox from another parent",
      args: ["sandbox"],
      parent: () => "/bin/zsh",
    },
    {
      name: "an ordinary command",
      args: ["exec"],
      parent: () => join(fakeApp, NODE_REPL_IN_APP),
    },
  ])(
    "refuses $name when HARNEXUS_CODEX_PATH is unset even if the App bundles Codex",
    async ({ args, parent }) => {
      const { env } = setup({ ...HELPER_ENV, FAKE_PARENT_COMM: parent() });

      await expectRefused(args, env, "HARNEXUS_CODEX_PATH is not set");
    },
  );

  test.each([
    {
      name: "missing from the App",
      app: () => join(dir, "Bare.app"),
      expected: "is not an executable file",
    },
    {
      name: "the launcher itself",
      app: () => join(dir, "Looped.app"),
      expected: "points to the launcher itself",
    },
  ])(
    "refuses sandbox when the bundled Codex is $name",
    async ({ app, expected }) => {
      const { env } = setup({
        ...HELPER_ENV,
        FAKE_PARENT_COMM: join(app(), NODE_REPL_IN_APP),
      });

      await expectRefused(["sandbox"], env, expected);
    },
  );

  test("stops sandbox when the launcher is already marked active", async () => {
    const { env } = setup({
      ...HELPER_ENV,
      HARNEXUS_LAUNCHER_ACTIVE: "1",
    });

    await expectRefused(["sandbox"], env, "recursive launch detected");
  });
});

test(
  "uses standard Codex while offline maintenance holds the state",
  async () => {
    const stateDir = join(dir, "maintenance-state");
    const { env } = setup({
      HARNEXUS_STATE_PATH: join(stateDir, "threads.json"),
    });
    const entered = await enterMaintenance(stateDir);
    const lock = entered.unwrap();

    try {
      const input = "standard during maintenance\n";
      const result = await finish(
        launch(["app-server"], env, { stdin: input }),
      );

      expect(result).toMatchObject({ stdout: input, exitCode: 0 });
      expect(result.stderr).toContain('"reason":"MaintenanceRunning"');
      expect(result.stderr).toContain('"event":"standard_fallback"');
    } finally {
      await lock.release();
    }
  },
  TIMEOUT,
);

describe("startup fallback", () => {
  test(
    "does not hold App startup while the notification is delayed",
    async () => {
      const { env } = setup({
        HARNEXUS_BUN_PATH: "/usr/bin/false",
        FAKE_NOTIFICATION_MODE: "delay",
      });
      const result = await finish(
        launch(["app-server"], env, { stdin: "delayed\n" }),
      );
      await readNotification(env.FAKE_NOTIFICATION_REPORT as string);
      expect(result).toMatchObject({ stdout: "delayed\n", exitCode: 0 });
      expect(existsSync(`${env.FAKE_NOTIFICATION_REPORT}.done`)).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "keeps standard Codex working when the notification command fails",
    async () => {
      const { env } = setup({
        HARNEXUS_BUN_PATH: "/usr/bin/false",
        FAKE_NOTIFICATION_MODE: "fail",
      });
      const result = await finish(
        launch(["app-server"], env, { stdin: "failed notification\n" }),
      );
      await readNotification(env.FAKE_NOTIFICATION_REPORT as string);
      expect(result).toMatchObject({
        stdout: "failed notification\n",
        exitCode: 0,
      });
    },
    TIMEOUT,
  );

  test(
    "uses standard Codex when bridge startup exceeds the readiness deadline",
    async () => {
      const { env } = setup({ HARNEXUS_BUN_PATH: hangingBun });
      const launcher = join(dir, "bin", "short-deadline-codex");
      const source = await Bun.file(LAUNCHER).text();
      expect(source).toContain("->can_read(15)");
      await writeFile(
        launcher,
        source.replace("->can_read(15)", "->can_read(0.1)"),
      );
      await chmod(launcher, 0o755);
      const proc = Bun.spawn([launcher, "app-server"], {
        cwd: dir,
        env,
        stdin: new Blob(["deadline\n"]),
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
      launched.push(proc);
      const result = await finish(proc);
      expect(result).toMatchObject({ stdout: "deadline\n", exitCode: 0 });
      expect(result.stderr).toContain('"event":"standard_fallback"');
      expect(
        (await readNotification(env.FAKE_NOTIFICATION_REPORT as string)).join(
          " ",
        ),
      ).toContain("did not finish starting in time");
    },
    TIMEOUT,
  );

  test(
    "uses standard Codex when a bridge dependency cannot be imported",
    async () => {
      const root = join(dir, "broken-install");
      await mkdir(join(root, "bin"), { recursive: true });
      const launcher = join(root, "bin", "harnexus-codex");
      await writeFile(launcher, await Bun.file(LAUNCHER).text());
      await chmod(launcher, 0o755);
      await mkdir(join(root, "src", "cli"), { recursive: true });
      await writeFile(
        join(root, "src", "cli", "bridge.ts"),
        'import "./missing-dependency.ts";',
      );
      const { env } = setup();
      const proc = Bun.spawn([launcher, "app-server"], {
        env,
        stdin: new TextEncoder().encode("missing\n"),
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
      launched.push(proc);
      const result = await finish(proc);
      expect(result).toMatchObject({ stdout: "missing\n", exitCode: 0 });
      expect(result.stderr).toContain('"event":"standard_fallback"');
    },
    TIMEOUT,
  );

  test(
    "hands standard Codex blocking stdio after the bridge declined to start",
    async () => {
      const { env } = setup({
        HARNEXUS_CODEX_PATH: stdioFlagsCodex,
        HARNEXUS_UNVERIFIED_CODEX: "fallback",
      });
      const result = await finish(launch(["app-server"], env));
      expect(result.stderr).toContain('"event":"standard_fallback"');
      expect(result.stderr).toContain("stdio-flags 0 0 0");
    },
    TIMEOUT,
  );

  test.each([
    {
      name: "an unverified Codex when asked to fall back",
      expectedReason: "this Codex version has not been verified yet (9.0.0)",
      expectedRecord: { reason: "UnverifiedCodex", version: "9.0.0" },
      overrides: {
        FAKE_CODEX_VERSION: "codex-cli 9.0.0",
        HARNEXUS_UNVERIFIED_CODEX: "fallback",
      },
    },
    {
      name: "a Bun process that exits before readiness",
      expectedReason: "harnexus cannot be started",
      expectedRecord: {
        reason: "BridgeStartupFailed",
        version: "0.158.0-alpha.2.1",
      },
      overrides: { HARNEXUS_BUN_PATH: "/usr/bin/false" },
    },
  ])(
    "keeps every app byte and the Codex process identity on $name",
    async ({ overrides, expectedReason, expectedRecord }) => {
      const { env, reportPath } = setup(overrides);
      const input = '{"id":1,"method":"initialize"}\n';
      const proc = launch(["app-server"], env, { stdin: input });
      const result = await finish(proc);
      expect(result).toMatchObject({ stdout: input, exitCode: 0 });
      expect((await readReport(reportPath)).pid).toBe(proc.pid);
      expect(result.stderr).toContain('"event":"standard_fallback"');
      const log = await Bun.file(env.HARNEXUS_LOG_PATH as string).text();
      expect(log).toContain('"event":"standard_fallback"');
      expect(log).not.toContain("initialize");
      const record = await Bun.file(
        join(env.HARNEXUS_STATE_PATH as string, "..", "launcher-failure.json"),
      ).json();
      expect(record).toMatchObject({
        event: "standard_fallback",
        time: expect.any(String),
        ...expectedRecord,
      });
      const notification = await readNotification(
        env.FAKE_NOTIFICATION_REPORT as string,
      );
      expect(notification.join(" ")).toContain("harnexus is unavailable");
      expect(notification.join(" ")).toContain("bun run doctor");
      expect(notification.join(" ")).toContain(expectedReason);
    },
    TIMEOUT,
  );
});

describe("app-server", () => {
  test(
    "removes the inherited thread ID only from the bridge child",
    async () => {
      const bridge = join(dir, "capture-bridge.pl");
      const bridgeReport = join(dir, "bridge-thread-id.txt");
      await writeFile(
        bridge,
        `#!/usr/bin/perl
open(my $out, ">", $ENV{FAKE_BRIDGE_REPORT}) or die $!;
print $out defined $ENV{CODEX_THREAD_ID} ? $ENV{CODEX_THREAD_ID} : "absent";
close $out;
open(my $ready, ">&=5") or die $!;
print $ready '{"ready":false}';
close $ready;
`,
      );
      await chmod(bridge, 0o755);
      const { env, reportPath } = setup({
        HARNEXUS_BUN_PATH: bridge,
        FAKE_BRIDGE_REPORT: bridgeReport,
        CODEX_THREAD_ID: "inherited-thread",
      });

      await finish(launch(["app-server"], env));

      expect(await Bun.file(bridgeReport).text()).toBe("absent");
      expect((await readReport(reportPath)).env.CODEX_THREAD_ID).toBe(
        "inherited-thread",
      );
    },
    TIMEOUT,
  );

  test(
    "keeps Codex as the started process and relays through the bridge beside it",
    async () => {
      const { env, reportPath } = setup({ FAKE_CODEX_EXIT: "3" });
      const args = ["app-server", "--listen", "stdio://"];
      const input = '{"id":1,"method":"m"}\nnot json\n';

      const proc = launch(args, env, { stdin: input });
      const result = await finish(proc);
      const report = await readReport(reportPath);

      expect(result).toMatchObject({ stdout: input, exitCode: 3 });
      expect(report.pid).toBe(proc.pid);
      expect(report.argv).toEqual(args);
      expect(report.env).toEqual({ ...env, HARNEXUS_LAUNCHER_ACTIVE: "1" });
      expect(result.stderr).toContain('"event":"bridge_started"');
      expect(result.stderr).toContain(
        '"direction":"app_to_server","kind":"request","method":"m"',
      );
      expect(result.stderr).toContain(
        '"direction":"server_to_app","kind":"request","method":"m"',
      );
      expect(result.stderr).toContain('"event":"rpc_unobserved"');
      expect(result.stderr).toContain('"event":"server_closed"');
    },
    TIMEOUT,
  );

  test(
    "finds app-server after global options, as the app starts it",
    async () => {
      const { env, reportPath } = setup();
      const args = [
        "-c",
        "features.code_mode_host=true",
        "app-server",
        "--analytics-default-enabled",
        "-c",
        "plugins.x.enabled=true",
      ];

      const proc = launch(args, env);
      const result = await finish(proc);
      const report = await readReport(reportPath);

      expect(result.exitCode).toBe(0);
      expect(report.pid).toBe(proc.pid);
      expect(report.argv).toEqual(args);
      expect(result.stderr).toContain('"event":"bridge_started"');
    },
    TIMEOUT,
  );

  test(
    "relays through the bridge on an unverified Codex without notifying",
    async () => {
      const { env } = setup({ FAKE_CODEX_VERSION: "codex-cli 9.0.0" });

      const result = await finish(launch(["app-server"], env));

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('"event":"bridge_started"');
      expect(result.stderr).not.toContain("standard_fallback");
      expect(existsSync(env.FAKE_NOTIFICATION_REPORT as string)).toBe(false);
    },
    TIMEOUT,
  );

  test.each<{ name: string; args: string[] }>([
    {
      name: "an app-server subcommand",
      args: ["app-server", "generate-ts", "--out", "x"],
    },
    {
      name: "a unix socket listener",
      args: ["app-server", "--listen", "unix://"],
    },
    {
      name: "a websocket listener",
      args: ["app-server", "--listen=ws://127.0.0.1:1"],
    },
    { name: "app-server as an exec argument", args: ["exec", "app-server"] },
  ])(
    "hands $name to Codex without the bridge",
    async ({ args }) => {
      const { env, reportPath } = setup({ HARNEXUS_BUN_PATH: undefined });

      const proc = launch(args, env);
      const result = await finish(proc);
      const report = await readReport(reportPath);

      expect(result.exitCode).toBe(0);
      expect(report.pid).toBe(proc.pid);
      expect(report.argv).toEqual(args);
      expect(result.stderr).not.toContain("bridge_started");
      expect(existsSync(env.FAKE_NOTIFICATION_REPORT as string)).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "answers a Claude turn itself and relays the other lines to Codex",
    async () => {
      const { env } = setup();
      const claudeTurn = JSON.stringify({
        id: 1,
        method: "turn/start",
        params: {
          threadId: "th-unknown",
          model: "claude-sonnet-5",
          input: [{ type: "text", text: "hello" }],
        },
      });
      const codexLine = JSON.stringify({ id: 2, method: "fixture/ping" });

      const proc = launch(["app-server"], env, {
        stdin: `${claudeTurn}\n${codexLine}\n`,
      });
      const result = await finish(proc);
      const lines = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

      expect(lines).toContainEqual(JSON.parse(codexLine));
      expect(lines).toContainEqual({
        id: 1,
        error: { code: -32600, message: expect.any(String) },
      });
      expect(result.stdout).not.toContain("turn/start");
    },
    TIMEOUT,
  );

  test(
    "relays everything without Claude when the state path is unusable",
    async () => {
      const { env } = setup({ HARNEXUS_STATE_PATH: "threads.json" });
      const claudeTurn = `${JSON.stringify({
        id: 1,
        method: "turn/start",
        params: { threadId: "t", model: "claude-sonnet-5" },
      })}\n`;

      const proc = launch(["app-server"], env, { stdin: claudeTurn });
      const result = await finish(proc);

      expect(result.stdout).toBe(claudeTurn);
      expect(result.stderr).toContain('"reason":"StatePathNotAbsolute"');
    },
    TIMEOUT,
  );

  test(
    "keeps the log beside the thread store when HARNEXUS_LOG_PATH is unset",
    async () => {
      const stateDir = join(dir, "default-log");
      await mkdir(stateDir);
      const { env } = setup({
        HARNEXUS_STATE_PATH: join(stateDir, "threads.json"),
        HARNEXUS_LOG_PATH: undefined,
      });

      const result = await finish(launch(["app-server"], env));
      const logged = await Bun.file(join(stateDir, "bridge.log")).text();

      expect(result.exitCode).toBe(0);
      expect(logged).toContain('"event":"bridge_started"');
    },
    TIMEOUT,
  );

  test.each([
    {
      name: "a relative path",
      logPath: () => "bridge.log",
      expected: "LogPathNotAbsolute",
    },
    {
      name: "a path below a file",
      logPath: () => join(fakeCodex, "bridge.log"),
      expected: "LogFileOpenFailed",
    },
  ])(
    "keeps relaying with the log on stderr when HARNEXUS_LOG_PATH is $name",
    async ({ logPath, expected }) => {
      const { env } = setup({ HARNEXUS_LOG_PATH: logPath() });

      const result = await finish(launch(["app-server"], env));

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(`"reason":"${expected}"`);
      expect(existsSync(join(dir, "bridge.log"))).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "ignores .env and bunfig.toml in the working directory",
    async () => {
      const cwd = join(dir, "project");
      const preloaded = join(dir, "preloaded");
      const leakedLog = join(dir, "dotenv.log");
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, ".env"), `HARNEXUS_LOG_PATH=${leakedLog}\n`);
      await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./pre.ts"]\n');
      await writeFile(
        join(cwd, "pre.ts"),
        `require("node:fs").writeFileSync(${JSON.stringify(preloaded)}, "");\n`,
      );
      const { env } = setup({
        HARNEXUS_STATE_PATH: join(cwd, "threads.json"),
        HARNEXUS_LOG_PATH: undefined,
      });

      const result = await finish(launch(["app-server"], env, { cwd }));

      // A bridge that loaded .env would also write its log to that path.
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('"event":"bridge_started"');
      expect(existsSync(leakedLog)).toBe(false);
      expect(existsSync(preloaded)).toBe(false);

      // Without the launcher's flags, Bun does pick both files up.
      const control = Bun.spawnSync(
        [BUN, "-e", "process.stdout.write(process.env.HARNEXUS_LOG_PATH)"],
        { cwd, env },
      );
      expect(control.stdout.toString()).toBe(leakedLog);
      expect(existsSync(preloaded)).toBe(true);
    },
    TIMEOUT,
  );

  test.each([{ signal: "SIGTERM" as const }, { signal: "SIGINT" as const }])(
    "lets $signal from the caller end Codex",
    async ({ signal }) => {
      const { env, reportPath } = setup({ FAKE_CODEX_MODE: "wait" });

      const proc = launch(["app-server"], env);
      const report = await readReport(reportPath);
      proc.kill(signal);
      const result = await finish(proc);

      expect(result).toMatchObject({ exitCode: null, signal });
      expect(isAlive(report.pid)).toBe(false);
    },
    TIMEOUT,
  );
});

describe("app-server shutdown", () => {
  test(
    "signals SIGTERM, then SIGKILL, to a Codex that ignores both the app disconnecting and SIGTERM",
    async () => {
      const { env, reportPath } = setup({
        HARNEXUS_SHUTDOWN_GRACE_MS: "50",
        FAKE_CODEX_MODE: "wait-ignore-term",
      });

      // The app disconnects only once Codex is up, so the grace period never counts its start.
      const proc = spawnLauncher(["app-server"], {
        cwd: dir,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      await readReport(reportPath);
      await proc.stdin.end();
      const result = await finish(proc);

      expect(result).toMatchObject({ exitCode: null, signal: "SIGKILL" });
      expect(serverEvents(result.stderr)).toEqual([
        "SIGTERM",
        "SIGKILL",
        "server_closed",
      ]);
    },
    TIMEOUT,
  );

  test(
    "signals SIGTERM, then SIGKILL, to a Codex that closes stdout while the app stays connected and ignores SIGTERM",
    async () => {
      const { env } = setup({
        HARNEXUS_CODEX_PATH: lingeringCodex,
        HARNEXUS_SHUTDOWN_GRACE_MS: "50",
      });
      // An open stdin keeps the relay's disconnect timer out, so only the bridge's own shutdown can signal.
      const proc = spawnLauncher(["app-server"], {
        cwd: dir,
        env,
        stdin: "pipe",
        stdout: "ignore",
        stderr: "pipe",
      });

      const stderr = await new Response(proc.stderr).text();
      await proc.exited;
      await proc.stdin.end();

      expect(proc.signalCode).toBe("SIGKILL");
      expect(serverEvents(stderr)).toEqual([
        "server_closed",
        "SIGTERM",
        "SIGKILL",
      ]);
    },
    TIMEOUT,
  );

  test(
    "ends Codex when the bridge dies",
    async () => {
      const { env, reportPath } = setup({});
      const proc = spawnLauncher(["app-server"], {
        cwd: dir,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      await readReport(reportPath);
      const bridge = childPids(proc.pid);

      expect(bridge).toHaveLength(1);
      process.kill(bridge[0] ?? -1, "SIGKILL");
      const exitCode = await proc.exited;

      expect(exitCode).toBe(0);
    },
    TIMEOUT,
  );
});

describe("app-server output at exit", () => {
  test(
    "delivers every byte Codex wrote before exiting to an app that keeps reading slowly",
    async () => {
      const { env } = setup({
        FAKE_CODEX_MODE: "burst",
        FAKE_BURST_LINES: String(BURST_LINES),
      });
      const proc = spawnLauncher(["app-server"], {
        cwd: dir,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });

      const received = await readSlowly(proc.stdout);
      await proc.exited;

      expect({ exitCode: proc.exitCode, signal: proc.signalCode }).toEqual({
        exitCode: 0,
        signal: null,
      });
      expect(received === BURST_OUTPUT).toBe(true);
    },
    TIMEOUT,
  );
});

describe("refusals", () => {
  test.each([
    {
      name: "unset",
      codexPath: () => undefined,
      expected: "HARNEXUS_CODEX_PATH is not set",
    },
    {
      name: "relative",
      codexPath: () => "codex.js",
      expected: "must be an absolute path",
    },
    {
      name: "not an existing file",
      codexPath: () => join(dir, "none"),
      expected: "is not an executable file",
    },
  ])(
    "refuses a HARNEXUS_CODEX_PATH that is $name",
    async ({ codexPath, expected }) => {
      const { env } = setup({ HARNEXUS_CODEX_PATH: codexPath() });

      await expectRefused(["exec"], env, expected);
    },
  );

  test("runs standard Codex when Bun is unavailable", async () => {
    const { env } = setup({ HARNEXUS_BUN_PATH: undefined });

    const result = await finish(
      launch(["app-server"], env, { stdin: "hello\n" }),
    );
    expect(result).toMatchObject({ stdout: "hello\n", exitCode: 0 });
    expect(result.stderr).toContain('"event":"standard_fallback"');
    expect(
      (await readNotification(env.FAKE_NOTIFICATION_REPORT as string)).join(
        " ",
      ),
    ).toContain("Bun cannot be started");
  });

  test("refuses a symlink to the launcher as the Codex path", async () => {
    const link = join(dir, "codex-link");
    await symlink(LAUNCHER, link);
    const { env } = setup({ HARNEXUS_CODEX_PATH: link });

    await expectRefused(["exec"], env, "points to the launcher itself");
  });

  test("stops when the launcher is already marked active", async () => {
    const { env } = setup({ HARNEXUS_LAUNCHER_ACTIVE: "1" });

    await expectRefused(["app-server"], env, "recursive launch detected");
  });
});

// Set lazily because fakeApp exists only after beforeAll.
const HELPER_ENV = {
  HARNEXUS_CODEX_PATH: undefined,
  get FAKE_PARENT_COMM() {
    return join(fakeApp, NODE_REPL_IN_APP);
  },
};

const setup = (overrides: Record<string, string | undefined> = {}) => {
  reports += 1;
  const reportPath = join(dir, `report-${reports}.json`);
  const env: Record<string, string> = {};
  const entries = Object.entries({
    PATH: "/usr/bin:/bin",
    HARNEXUS_CODEX_PATH: fakeCodex,
    HARNEXUS_BUN_PATH: BUN,
    HARNEXUS_STATE_PATH: join(dir, `threads-${reports}.json`),
    HARNEXUS_LOG_PATH: join(dir, `bridge-${reports}.log`),
    FAKE_CODEX_REPORT: reportPath,
    FAKE_NOTIFICATION_REPORT: `${reportPath}.notification`,
    FAKE_LAUNCHCTL_REPORT: `${reportPath}.launchctl`,
    ...overrides,
  });
  for (const [key, value] of entries) {
    if (value !== undefined) env[key] = value;
  }

  return { env, reportPath };
};

const expectRefused = async (
  args: string[],
  env: Record<string, string>,
  message: string,
) => {
  const result = await finish(launch(args, env));
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
};

const launch = (
  args: string[],
  env: Record<string, string>,
  options: { cwd?: string; stdin?: string } = {},
) =>
  spawnLauncher(args, {
    cwd: options.cwd ?? dir,
    env,
    stdin: new Blob([options.stdin ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
  });

// Each launcher leads its own process group, which Codex, the bridge and anything they start stay in after the launcher is gone.
const spawnLauncher = <
  const In extends Bun.SpawnOptions.Writable,
  const Out extends Bun.SpawnOptions.Readable,
  const Err extends Bun.SpawnOptions.Readable,
>(
  args: string[],
  options: Bun.SpawnOptions.SpawnOptions<In, Out, Err>,
) => {
  const proc = Bun.spawn([LAUNCHER, ...args], { ...options, detached: true });
  launched.push(proc);
  return proc;
};

// A failed or timed-out test leaves processes in its launcher's group, reparented once the launcher ends; a group led by a process other than its live launcher was formed after the launcher's group emptied and its id was reused, so it is left alone.
const killLeftovers = () => {
  const running = new Map(
    launched.map((proc) => [
      proc.pid,
      proc.exitCode === null && proc.signalCode === null,
    ]),
  );
  const table = processTable();
  const reused = new Set(
    table
      .filter(({ pid, pgid }) => pid === pgid && running.get(pid) === false)
      .map(({ pgid }) => pgid),
  );
  for (const { pid, pgid } of table) {
    if (running.has(pgid) && !reused.has(pgid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
};

const processTable = () =>
  Bun.spawnSync(["ps", "-A", "-o", "pid=,pgid="])
    .stdout.toString()
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s*$/.exec(line))
    .filter((match) => match !== null)
    .map(([, pid, pgid]) => ({ pid: Number(pid), pgid: Number(pgid) }));

const finish = async (
  proc: Pick<
    ReturnType<typeof launch>,
    "stdout" | "stderr" | "exited" | "exitCode" | "signalCode"
  >,
) => {
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  await proc.exited;
  return { stdout, stderr, exitCode: proc.exitCode, signal: proc.signalCode };
};

const readNotification = async (path: string): Promise<string[]> => {
  for (let i = 0; i < 200 && !existsSync(path); i++) await Bun.sleep(10);
  return Bun.file(path).json();
};

const readReport = async (path: string): Promise<Report> => {
  for (let i = 0; i < 200 && !existsSync(path); i++) await Bun.sleep(25);
  return JSON.parse(await Bun.file(path).text());
};

// About 4 MB, far above a pipe's capacity, so Codex exits while most of its output is still on the way.
const BURST_LINES = 4000;
const BURST_OUTPUT = `${Array.from(
  { length: BURST_LINES },
  (_, i) => `${i} ${"x".repeat(1000)}\n`,
).join("")}END\n`;

const readSlowly = async (stream: ReadableStream<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
    await Bun.sleep(1);
  }

  return Buffer.concat(chunks).toString();
};

const childPids = (pid: number) =>
  Bun.spawnSync(["pgrep", "-P", String(pid)])
    .stdout.toString()
    .split("\n")
    .filter((line) => line !== "")
    .map(Number);

const serverEvents = (stderr: string) =>
  stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line))
    .filter(
      (record) =>
        record.event === "server_closed" || record.event === "server_signaled",
    )
    .map((record) => record.signal ?? record.event);

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

type Report = {
  pid: number;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
};

// Records how it was started (renamed into place so readReport never sees a partial write), then echoes stdin and exits with FAKE_CODEX_EXIT, or waits for a signal when FAKE_CODEX_MODE=wait.
const FAKE_CODEX = `#!/usr/bin/env -S ${BUN} --no-env-file --config=/dev/null
import { renameSync, writeFileSync } from "node:fs";
if (process.argv[2] === "--version") {
  process.stdout.write(process.env.FAKE_CODEX_VERSION ?? "codex-cli 0.158.0-alpha.2.1");
  process.exit(0);
}
// Ignored before the report exists, so a test that has read the report knows SIGTERM can no longer end it.
if (process.env.FAKE_CODEX_MODE === "wait-ignore-term") process.on("SIGTERM", () => {});
const report = process.env.FAKE_CODEX_REPORT;
writeFileSync(
  report + ".tmp",
  JSON.stringify({
    pid: process.pid,
    argv: process.argv.slice(2),
    cwd: process.cwd(),
    env: process.env,
  }),
);
renameSync(report + ".tmp", report);
if (process.env.FAKE_CODEX_MODE === "burst") {
  const line = "x".repeat(1000);
  for (let i = 0; i < Number(process.env.FAKE_BURST_LINES); i++) {
    if (!process.stdout.write(i + " " + line + "\\n")) {
      await new Promise((resolve) => process.stdout.once("drain", resolve));
    }
  }
  await new Promise((resolve) => process.stdout.write("END\\n", resolve));
  process.exit(0);
} else if (process.env.FAKE_CODEX_MODE === "wait" || process.env.FAKE_CODEX_MODE === "wait-ignore-term") {
  // Still ends on its own if the test run is killed before afterAll can stop it.
  setTimeout(() => process.exit(0), 60_000);
} else {
  process.stdout.write(await Bun.stdin.text());
  process.exitCode = Number(process.env.FAKE_CODEX_EXIT ?? "0");
}
`;

// Perl, since a Bun process could change the flags it reports on; prints 1 for each of stdin, stdout and stderr left non-blocking.
const STDIO_FLAGS_CODEX = `#!/usr/bin/perl
use Fcntl qw(F_GETFL O_NONBLOCK);
if (($ARGV[0] // "") eq "--version") { print "codex-cli 9.0.0\\n"; exit 0; }
print STDERR "stdio-flags ", join(" ", map { (fcntl($_, F_GETFL, 0) & O_NONBLOCK) ? 1 : 0 } \\*STDIN, \\*STDOUT, \\*STDERR), "\\n";
`;

// Unlike closeSync(1) in Bun, which leaves the pipe open until exit, exec >&- gives the bridge EOF while Codex keeps running; the ignored SIGTERM survives exec.
const LINGERING_CODEX = `#!/bin/sh
trap '' TERM
exec >&-
exec sleep 30
`;

const FAKE_PS = `#!/bin/sh
printf '%s\\n' "$FAKE_PARENT_COMM"
`;

const FAKE_LAUNCHCTL = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LAUNCHCTL_REPORT"
exit 2
`;
