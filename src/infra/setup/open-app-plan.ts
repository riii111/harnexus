import { basename } from "node:path";

import { isProfileCommand } from "./profile.ts";

type OpenAppPaths = {
  app: string;
  launcher: string;
  codex: string;
  bun: string;
  profile?: { CODEX_HOME: string; CODEX_ELECTRON_USER_DATA_PATH: string };
};

export const appEnvironment = (
  paths: OpenAppPaths,
  env: Record<string, string | undefined>,
): Record<string, string> => ({
  ...(paths.profile && {
    CODEX_HOME: paths.profile.CODEX_HOME,
    CODEX_ELECTRON_USER_DATA_PATH: paths.profile.CODEX_ELECTRON_USER_DATA_PATH,
  }),
  CODEX_CLI_PATH: paths.launcher,
  HARNEXUS_CODEX_PATH: paths.codex,
  HARNEXUS_BUN_PATH: paths.bun,
  ...Object.fromEntries(
    PASSED_ENV.flatMap((name) => {
      const value = env[name];
      return value === undefined || value === "" ? [] : [[name, value]];
    }),
  ),
});

export const openArguments = (
  paths: OpenAppPaths,
  mode: "harnexus" | "standard",
  env: Record<string, string | undefined>,
  otherProfileRunning = false,
) => [
  ...(paths.profile || otherProfileRunning ? ["-n"] : []),
  "-a",
  paths.app,
  ...(mode === "standard"
    ? []
    : Object.entries(appEnvironment(paths, env)).flatMap(([key, value]) => [
        "--env",
        `${key}=${value}`,
      ])),
  ...(paths.profile
    ? [
        "--args",
        `--user-data-dir=${paths.profile.CODEX_ELECTRON_USER_DATA_PATH}`,
      ]
    : []),
];

export const APP_ENV_NAMES = [
  "CODEX_CLI_PATH",
  "HARNEXUS_CODEX_PATH",
  "HARNEXUS_BUN_PATH",
  "HARNEXUS_LOG_PATH",
  "HARNEXUS_STATE_PATH",
  "HARNEXUS_UNVERIFIED_CODEX",
  "HARNEXUS_PERMISSION_MODE",
  "HARNEXUS_CALL_SOCKET",
] as const;

// Another tool may point CODEX_CLI_PATH at its own launcher, so only a value naming this launcher counts as harnexus's.
export const splitVariables = (env: Record<string, string | undefined>) => {
  const present = APP_ENV_NAMES.filter((name) => env[name] !== undefined);
  const owned = present.filter(
    (name) =>
      name !== "CODEX_CLI_PATH" || basename(env[name] ?? "") === LAUNCHER_FILE,
  );
  return {
    owned,
    foreign: present.filter((name) => !owned.includes(name)),
  };
};

// open hands its own environment to the app, so a standard launch from a shell that ran harnexus would still go through the launcher.
export const openEnvironment = (
  mode: "harnexus" | "standard",
  env: Record<string, string | undefined>,
) => {
  if (mode === "harnexus") return env;
  const owned: readonly string[] = splitVariables(env).owned;
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !owned.includes(name)),
  );
};

export const runningApps = (
  processes: readonly { command: string }[],
  app: string,
  home: string,
) => {
  const binary = `${app}/Contents/MacOS/`;
  let named = false;
  for (const { command } of processes) {
    if (!command.startsWith(binary)) continue;
    if (!isProfileCommand(command, app, home)) return "default";
    named = true;
  }

  return named ? "named" : "none";
};

const PASSED_ENV = APP_ENV_NAMES.slice(3);
const LAUNCHER_FILE = "harnexus-codex";
