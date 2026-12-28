import { join } from "node:path";

export const profileOption = (
  args: readonly string[],
  option: "--profile" | "add" = "--profile",
) => {
  const [flag, name] = args;
  return args.length === 2 && flag === option && validName(name)
    ? name
    : undefined;
};

export const defaultEnvironment = (
  home: string,
  inherited: Record<string, string | undefined>,
) => {
  const env = { ...inherited };
  const prefix = profilesDirectory(home) + "/";
  const namedState = env.HARNEXUS_STATE_PATH?.startsWith(prefix);
  // A terminal opened by a named profile inherits its paths and socket opt-in.
  for (const key of [
    "CODEX_HOME",
    "CODEX_ELECTRON_USER_DATA_PATH",
    "HARNEXUS_STATE_PATH",
    "HARNEXUS_LOG_PATH",
    "HARNEXUS_CALL_SOCKET",
  ]) {
    if (env[key]?.startsWith(prefix)) delete env[key];
  }

  if (namedState && env.HARNEXUS_CALL_SOCKET === "on")
    delete env.HARNEXUS_CALL_SOCKET;
  return env;
};

export const profileEnvironment = (home: string, profile: string) => {
  const root = join(profilesDirectory(home), profile);
  return {
    CODEX_HOME: join(root, "codex"),
    CODEX_ELECTRON_USER_DATA_PATH: join(root, "app"),
    HARNEXUS_STATE_PATH: join(root, "threads.json"),
    HARNEXUS_CALL_SOCKET: "on",
    HARNEXUS_LOG_PATH: "",
  };
};

export const isProfileCommand = (
  command: string,
  app: string,
  home: string,
) => {
  const prefix = `${app}/Contents/MacOS/ChatGPT --user-data-dir=${profilesDirectory(home)}/`;
  return (
    command.startsWith(prefix) &&
    command.endsWith("/app") &&
    validName(command.slice(prefix.length, -4))
  );
};

const profilesDirectory = (home: string) =>
  join(home, ".local/state/harnexus/profiles");

const validName = (name: string | undefined): name is string =>
  name !== undefined && /^[a-z][a-z0-9-]{0,23}$/.test(name);
