import { join } from "node:path";

type Profile = "personal" | "work";

export const profileOption = (args: readonly string[]) => {
  const [flag, name] = args;
  return args.length === 2 &&
    flag === "--profile" &&
    (name === "personal" || name === "work")
    ? name
    : undefined;
};

export const profileEnvironment = (home: string, profile: Profile) => {
  const root = join(home, ".local/state/harnexus/profiles", profile);
  return {
    CODEX_HOME: join(root, "codex"),
    CODEX_ELECTRON_USER_DATA_PATH: join(root, "app"),
    HARNEXUS_STATE_PATH: join(root, "threads.json"),
    HARNEXUS_CALL_SOCKET: "on",
    HARNEXUS_LOG_PATH: "",
  };
};
