import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { Result, TaggedError } from "better-result";

class PermissionModeInvalid extends TaggedError("PermissionModeInvalid")<{
  message: string;
}> {}

class CursorToolsInvalid extends TaggedError("CursorToolsInvalid")<{
  message: string;
}> {}

class LogPathNotAbsolute extends TaggedError("LogPathNotAbsolute")<{
  path: string;
  message: string;
}> {}

class CallSocketPathNotAbsolute extends TaggedError(
  "CallSocketPathNotAbsolute",
)<{
  path: string;
  message: string;
}> {}

class StatePathNotAbsolute extends TaggedError("StatePathNotAbsolute")<{
  path: string;
  message: string;
}> {}

export const loadPermissionMode = (
  env: Record<string, string | undefined>,
): Result<"default" | "auto", PermissionModeInvalid> => {
  const mode = env.HARNEXUS_PERMISSION_MODE;
  if (mode === undefined || mode === "" || mode === "auto")
    return Result.ok("auto");
  if (mode === "default") return Result.ok("default");
  return Result.err(
    new PermissionModeInvalid({
      message: "HARNEXUS_PERMISSION_MODE must be default or auto",
    }),
  );
};

// Cursor chats stay read-only unless the user opts in, since their file edits are not offered for approval one by one.
export const loadCursorTools = (
  env: Record<string, string | undefined>,
): Result<"read" | "edit", CursorToolsInvalid> => {
  const tools = env.HARNEXUS_CURSOR_TOOLS;
  if (tools === undefined || tools === "" || tools === "read")
    return Result.ok("read");
  if (tools === "edit") return Result.ok("edit");
  return Result.err(
    new CursorToolsInvalid({
      message: "HARNEXUS_CURSOR_TOOLS must be read or edit",
    }),
  );
};

const LOG_PATH_ENV = "HARNEXUS_LOG_PATH";

export const loadLogPath = (
  env: Record<string, string | undefined>,
  statePath: string,
) => {
  const path = env[LOG_PATH_ENV];
  if (path === "off") return Result.ok(null);
  // The app may discard the bridge's stderr and a log is what a report of a failure needs, so the log is kept beside the thread store by default; only a path set here asks for every line.
  if (path === undefined || path === "") {
    return Result.ok({
      path: join(dirname(statePath), "bridge.log"),
      explicit: false,
    });
  }

  if (!isAbsolute(path)) {
    return Result.err(
      new LogPathNotAbsolute({
        path,
        message: `${LOG_PATH_ENV} must be off or an absolute path`,
      }),
    );
  }

  return Result.ok({ path, explicit: true });
};

const STATE_PATH_ENV = "HARNEXUS_STATE_PATH";

export const loadStatePath = (
  env: Record<string, string | undefined>,
  home: () => string = homedir,
) => {
  const path = env[STATE_PATH_ENV];
  if (path === undefined || path === "") {
    return Result.ok(join(home(), DEFAULT_STATE_PATH));
  }

  if (!isAbsolute(path)) {
    return Result.err(
      new StatePathNotAbsolute({
        path,
        message: `${STATE_PATH_ENV} must be an absolute path`,
      }),
    );
  }

  return Result.ok(path);
};

const SHUTDOWN_GRACE_ENV = "HARNEXUS_SHUTDOWN_GRACE_MS";

export const loadShutdownGraceMs = (
  env: Record<string, string | undefined>,
) => {
  const value = Number(env[SHUTDOWN_GRACE_ENV]);
  return Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_SHUTDOWN_GRACE_MS;
};

const UNVERIFIED_CODEX_ENV = "HARNEXUS_UNVERIFIED_CODEX";

export const loadUnverifiedCodexPolicy = (
  env: Record<string, string | undefined>,
): "run" | "fallback" =>
  // The app bundles a new Codex CLI almost daily, so only "fallback" refuses an unverified one.
  env[UNVERIFIED_CODEX_ENV] === "fallback" ? "fallback" : "run";

const CALL_SOCKET_ENV = "HARNEXUS_CALL_SOCKET";

type CallSocketSetting =
  | { kind: "unset" }
  | { kind: "off" }
  | { kind: "default" }
  | { kind: "path"; path: string };

const callSocketSetting = (
  env: Record<string, string | undefined>,
): Result<CallSocketSetting, CallSocketPathNotAbsolute> => {
  const value = env[CALL_SOCKET_ENV];
  if (value === undefined || value === "") return Result.ok({ kind: "unset" });
  if (value === "on") return Result.ok({ kind: "default" });
  if (value === "off") return Result.ok({ kind: "off" });
  if (!isAbsolute(value)) {
    return Result.err(
      new CallSocketPathNotAbsolute({
        path: value,
        message: `${CALL_SOCKET_ENV} must be on, off or an absolute path`,
      }),
    );
  }

  return Result.ok({ kind: "path", path: value });
};

export const loadCallSocketPath = (
  env: Record<string, string | undefined>,
  statePath: string,
) =>
  callSocketSetting(env).map((setting) => {
    // The socket lets any process of the user create and message threads in the app, so the bridge opens it only when asked to.
    if (setting.kind === "unset" || setting.kind === "off") return null;
    return setting.kind === "path"
      ? setting.path
      : defaultCallSocketPath(statePath);
  });

// Where a caller finds the bridge's call socket, or null when it is off, so a caller can say so instead of failing to connect.
export const loadCallerSocket = (
  env: Record<string, string | undefined>,
  home: () => string = homedir,
) =>
  Result.gen(function* () {
    // Read through the bridge's own setting, so a value the bridge refuses is refused here too.
    const setting = yield* callSocketSetting(env);
    if (setting.kind === "off") return Result.ok<string | null>(null);
    if (setting.kind === "path") return Result.ok(setting.path);
    // Unset still looks at the default path, since an app opened with "on" serves it while a terminal may lack the variable.
    const state = yield* loadStatePath(env, home);
    return Result.ok(defaultCallSocketPath(state));
  });

const defaultCallSocketPath = (statePath: string) =>
  join(dirname(statePath), "call.sock");

// Where the Codex App keeps its automations and worktrees; a relative CODEX_HOME is ignored, so the working directory never picks it.
export const loadCodexHome = (
  env: Record<string, string | undefined>,
  home: () => string = homedir,
) => {
  const value = env.CODEX_HOME;
  return value !== undefined && isAbsolute(value)
    ? value
    : join(home(), ".codex");
};

const DEFAULT_SHUTDOWN_GRACE_MS = 5000;

const DEFAULT_STATE_PATH = ".local/state/harnexus/threads.json";
