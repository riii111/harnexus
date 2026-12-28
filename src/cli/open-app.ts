import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { parseProcesses } from "../features/diagnostics/doctor-report.ts";
import { REPO } from "../features/diagnostics/repo.ts";
import { clearLegacyLaunchd } from "../infra/setup/launchd.boundary.ts";
import {
  runningApps,
  openArguments,
  openEnvironment,
} from "../infra/setup/open-app-plan.ts";
import {
  defaultEnvironment,
  profileEnvironment,
  profileOption,
} from "../infra/setup/profile.ts";
import {
  loadCallSocketPath,
  loadLogPath,
  loadPermissionMode,
  loadStatePath,
} from "../lib/config.ts";
import { checkAccess, prepareDirectory } from "../lib/fs.boundary.ts";
import { readCommandOutput, runCommand } from "../lib/process.boundary.ts";

const APP = resolve(
  process.env.HARNEXUS_APP_PATH || "/Applications/ChatGPT.app",
);
const flags = process.argv.slice(2);
const name = profileOption(flags);
const profile = name && profileEnvironment(homedir(), name);
const env = profile
  ? { ...process.env, ...profile }
  : defaultEnvironment(homedir(), process.env);
const mode = flags.includes("--standard") ? "standard" : "harnexus";

const paths = {
  app: APP,
  ...(profile && { profile }),
  launcher: join(REPO, "bin", "harnexus-codex"),
  codex:
    process.env.HARNEXUS_CODEX_PATH ||
    join(APP, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
  bun: process.execPath,
};

const unknown = profile ? [] : flags.filter((flag) => flag !== "--standard");
if (unknown.length > 0) {
  process.stderr.write(`harnexus: unknown option ${unknown.join(" ")}\n`);
  process.exit(1);
}

// An earlier version's login-wide setup sends every Dock launch through harnexus, so it is cleared even when the running app refuses this run below.
const cleared = await clearLegacyLaunchd();
if (cleared.isErr()) {
  process.stderr.write(
    `harnexus: ${cleared.error.message}; cannot clear the login-wide setup an earlier harnexus registered, rerun open-app\n`,
  );
  process.exit(1);
}

if (cleared.value.variables.length > 0 || cleared.value.agent)
  process.stdout.write(
    "Cleared the login-wide setup an earlier harnexus registered.\n",
  );
if (cleared.value.kept.length > 0)
  process.stdout.write(
    `Kept ${cleared.value.kept.join(", ")}, which another tool registered with launchd.\n`,
  );

const listed = await readCommandOutput("/bin/ps", [
  "-ww",
  "-axo",
  "pid=,ppid=,command=",
]);
if (listed.isErr()) {
  process.stderr.write(
    "harnexus: cannot list processes to see whether the app runs\n",
  );
  process.exit(1);
}

const running = runningApps(parseProcesses(listed.value), APP, homedir());
if (!profile && running === "default") {
  process.stderr.write(
    `harnexus: quit ${APP} first, since it reads its environment only when it starts\n`,
  );
  process.exit(1);
}

const problem = await findProblem();
if (problem !== null) {
  process.stderr.write(`harnexus: ${problem}\n`);
  process.exit(1);
}

if (profile) {
  for (const path of [
    profile.CODEX_HOME,
    profile.CODEX_ELECTRON_USER_DATA_PATH,
  ]) {
    const prepared = await prepareDirectory(path);
    if (prepared.isErr()) {
      process.stderr.write(`harnexus: ${prepared.error.message}\n`);
      process.exit(1);
    }
  }
}

const opened = await runCommand(
  "/usr/bin/open",
  openArguments(paths, mode, env, running === "named"),
  openEnvironment(mode, env),
);
if (opened.isErr() || opened.value.status !== 0) {
  process.stderr.write(`harnexus: cannot open ${APP}\n`);
  process.exit(1);
}

process.stdout.write(
  profile
    ? `Opened ${APP} with the ${name} profile.\n`
    : mode === "standard"
      ? `Opened ${APP} without harnexus. Run harnexus doctor to see that no bridge is left running.\n`
      : `Opened ${APP} with harnexus until it quits; opened from the Dock or Finder it runs as usual. Run harnexus doctor to check the setup.\n`,
);

async function findProblem() {
  if (mode === "standard") return null;
  // The bridge and the launcher refuse a relative path where nobody sees it, so it is refused here first.
  const permissionMode = loadPermissionMode(env);
  if (permissionMode.isErr()) return permissionMode.error.message;
  const state = loadStatePath(env);
  if (state.isErr()) return state.error.message;
  const log = loadLogPath(env, state.value);
  if (log.isErr()) return log.error.message;
  const socket = loadCallSocketPath(env, state.value);
  if (socket.isErr()) return socket.error.message;
  if (!isAbsolute(paths.codex)) {
    return "HARNEXUS_CODEX_PATH must be an absolute path";
  }

  for (const [name, path] of [
    ["the launcher", paths.launcher],
    ["the Codex CLI", paths.codex],
    ["Bun", paths.bun],
  ] as const) {
    if ((await checkAccess(path, "execute")).isErr()) {
      return `cannot run ${name} at ${path}`;
    }
  }

  return null;
}
