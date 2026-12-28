import { join } from "node:path";

export const profileOption = (args: readonly string[]) => {
  const [flag, name] = args;
  return args.length === 2 && flag === "--profile" && validName(name)
    ? name
    : undefined;
};

export const launcherOptions = (args: readonly string[]) => {
  const [action, name, flag, color = "blue"] = args;
  if (action !== "add" || !validName(name)) return null;
  if (args.length !== 2 && (args.length !== 4 || flag !== "--color"))
    return null;
  return ["blue", "green", "purple", "orange"].includes(color)
    ? { name, color }
    : null;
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
