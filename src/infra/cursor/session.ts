import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { SdkCredentialStore, StoredSdkCredentials } from "@cursor/sdk";
import { Result } from "better-result";
import { z } from "zod";

import { connectionSettingsPath } from "../../lib/connection-settings.boundary.ts";
import {
  prepareDirectory,
  readRegularTextFileIfExists,
  readTextFileIfExists,
  removeFile,
  writeFileAtomic,
} from "../../lib/fs.boundary.ts";
import { parseJson } from "../../lib/json.boundary.ts";
import { acquireLock } from "../state-locks.ts";
import { cursorModels } from "./models.ts";
import {
  cursorCall,
  cursorFailure,
  type CursorSdk,
  loadCursorSdk,
  validateCursorModels,
  validateCursorUserId,
} from "./sdk.boundary.ts";

const SETTINGS = z.strictObject({
  version: z.literal(1),
  loginId: z.uuid(),
  keyDigest: z.string().regex(/^[0-9a-f]{64}$/),
  teamId: z.number().int().positive().safe().nullable(),
});

type Settings = z.infer<typeof SETTINGS>;
type Deps = {
  env: Record<string, string | undefined>;
  home?: () => string;
  loadSdk?: typeof loadCursorSdk;
};

export const cursorSession = (deps: Deps) => {
  const dir = dirname(connectionSettingsPath(deps.env, deps.home ?? homedir));
  const settingsPath = join(dir, "cursor.json");
  const authPath = join(dir, "cursor-auth.json");
  const sdk = deps.loadSdk ?? loadCursorSdk;

  const locked = async <T>(
    operation: () => Promise<Result<T, ReturnType<typeof cursorFailure>>>,
  ) => {
    const made = await prepareDirectory(dir);
    if (made.isErr()) return Result.err(cursorFailure("storage"));
    const lock = await acquireLock(join(dir, "cursor.lock"), 10000);
    if (lock.isErr()) return Result.err(cursorFailure("storage"));
    try {
      return await operation();
    } finally {
      await lock.value.release();
    }
  };

  const load = async () => {
    const loaded = await sdk();
    if (loaded.isErr()) return loaded;
    return Result.ok({
      api: loaded.value,
      store: new loaded.value.FileCredentialStore(authPath),
    });
  };

  const login = (teamId: number | null) =>
    locked(async () => {
      if (
        !safeEnvironment(deps.env) ||
        (teamId !== null && (!Number.isSafeInteger(teamId) || teamId <= 0))
      )
        return Result.err(cursorFailure("configuration"));
      const loaded = await load();
      if (loaded.isErr()) return loaded;
      // Invalidating first keeps a failed or interrupted login from pairing a new key with an old team.
      const pending = await writeFileAtomic(
        settingsPath,
        JSON.stringify({ version: 1, pending: true }),
      );
      if (pending.isErr()) return Result.err(cursorFailure("storage"));
      const { api, store } = loaded.value;
      const result = await cursorCall(() => api.Cursor.auth.login({ store }));
      if (result.isErr()) return result;
      const credentials = await cursorCall(() => store.load());
      if (credentials.isErr()) return credentials;
      if (!usable(credentials.value))
        return Result.err(cursorFailure("logged_out"));
      const loginId = randomUUID();
      const settings: Settings = {
        version: 1,
        loginId,
        keyDigest: digest(credentials.value.apiKey, loginId, teamId),
        teamId,
      };
      const saved = await writeFileAtomic(
        settingsPath,
        JSON.stringify(settings),
      );
      return saved.isErr() ? Result.err(cursorFailure("storage")) : Result.ok();
    });

  const logout = () =>
    locked(async () => {
      const pending = await writeFileAtomic(
        settingsPath,
        JSON.stringify({ version: 1, pending: true }),
      );
      if (pending.isErr()) return Result.err(cursorFailure("storage"));
      const loaded = await load();
      if (loaded.isErr()) return loaded;
      const cleared = await cursorCall(() =>
        loaded.value.api.Cursor.auth.logout({ store: loaded.value.store }),
      );
      if (cleared.isErr()) return cleared;
      const removed = await removeFile(settingsPath);
      return removed.isErr()
        ? Result.err(cursorFailure("storage"))
        : Result.ok();
    });

  const snapshot = () =>
    locked(async () => {
      if (!safeEnvironment(deps.env))
        return Result.err(cursorFailure("configuration"));
      const read = await readTextFileIfExists(settingsPath);
      if (read.isErr()) return Result.err(cursorFailure("storage"));
      if (read.value === null) return Result.err(cursorFailure("logged_out"));
      const settings = SETTINGS.safeParse(parseJson(read.value).unwrapOr(null));
      if (!settings.success) return Result.err(cursorFailure("configuration"));
      const loaded = await load();
      if (loaded.isErr()) return loaded;
      const { api, store } = loaded.value;
      const current = await credentialsFor(api, store, settings.data);
      if (current.isErr()) return current;
      const options = {
        apiKey: current.value.apiKey,
        ...(settings.data.teamId !== null
          ? { teamId: settings.data.teamId }
          : {}),
      };
      return Result.ok({ api, options, settings: settings.data });
    });

  const withSession = async <T>(
    operation: (context: {
      api: CursorSdk;
      options: { apiKey: string; teamId?: number };
      identity: {
        userId: number | null;
        loginId: string;
        teamId: number | null;
      };
    }) => Promise<Result<T, ReturnType<typeof cursorFailure>>>,
  ) => {
    const initial = await snapshot();
    if (initial.isErr()) return initial;
    const { api, options, settings } = initial.value;
    const user = await cursorCall(() => api.Cursor.me(options));
    if (user.isErr()) return user;
    const userId = validateCursorUserId(user.value);
    if (userId.isErr()) return Result.err(userId.error);
    const checked = await snapshot();
    if (checked.isErr()) return checked;
    if (
      checked.value.settings.loginId !== settings.loginId ||
      checked.value.settings.teamId !== settings.teamId ||
      checked.value.settings.keyDigest !== settings.keyDigest ||
      checked.value.options.apiKey !== options.apiKey
    )
      return Result.err(cursorFailure("configuration"));
    return operation({
      api,
      options,
      identity: {
        userId: userId.value,
        loginId: settings.loginId,
        teamId: settings.teamId,
      },
    });
  };

  const models = () =>
    withSession(async ({ api, options, identity }) => {
      const list = await cursorCall(() => api.Cursor.models.list(options));
      if (list.isErr()) return Result.err(list.error);
      const checked = validateCursorModels(list.value);
      if (checked.isErr()) return Result.err(checked.error);
      return Result.ok({ identity, models: cursorModels(checked.value) });
    });
  return { login, logout, models, withSession };
};

export const inspectCursorLogin = async (deps: Pick<Deps, "env" | "home">) => {
  const dir = dirname(connectionSettingsPath(deps.env, deps.home ?? homedir));
  const settingsFile = await readRegularTextFileIfExists(
    join(dir, "cursor.json"),
  );
  if (settingsFile.isErr()) return "unreadable" as const;
  if (settingsFile.value === null) return "not_configured" as const;
  const settings = SETTINGS.safeParse(
    parseJson(settingsFile.value).unwrapOr(null),
  );
  if (!settings.success || !safeEnvironment(deps.env))
    return "invalid" as const;
  const authFile = await readRegularTextFileIfExists(
    join(dir, "cursor-auth.json"),
  );
  if (authFile.isErr()) return "unreadable" as const;
  if (authFile.value === null) return "invalid" as const;
  const auth = LOCAL_CREDENTIALS.safeParse(
    parseJson(authFile.value).unwrapOr(null),
  );
  if (!auth.success) return "invalid" as const;
  if (
    auth.data.apiKeyExpiresAtMs !== undefined &&
    auth.data.apiKeyExpiresAtMs <= Date.now()
  )
    return "expired" as const;
  if (
    auth.data.backendUrl.replace(/\/+$/, "") !== "https://api2.cursor.sh" ||
    auth.data.apiKey.trim().length === 0 ||
    digest(auth.data.apiKey, settings.data.loginId, settings.data.teamId) !==
      settings.data.keyDigest
  )
    return "invalid" as const;
  return "configured" as const;
};

const LOCAL_CREDENTIALS = z.object({
  version: z.literal(1),
  backendUrl: z.string(),
  apiKey: z.string(),
  apiKeyExpiresAtMs: z.number().optional(),
  createdAtMs: z.number(),
});

const credentialsFor = async (
  api: CursorSdk,
  store: SdkCredentialStore,
  settings: Settings,
) => {
  const status = await cursorCall(() => api.Cursor.auth.status({ store }));
  if (status.isErr()) return status;
  if (status.value.status !== "logged-in")
    return Result.err(cursorFailure("logged_out"));
  const credentials = await cursorCall(() => store.load());
  if (credentials.isErr()) return credentials;
  if (
    !usable(credentials.value) ||
    digest(credentials.value.apiKey, settings.loginId, settings.teamId) !==
      settings.keyDigest
  )
    return Result.err(cursorFailure("configuration"));
  return Result.ok(credentials.value);
};

const usable = (
  credentials: StoredSdkCredentials | undefined,
): credentials is StoredSdkCredentials =>
  credentials !== undefined &&
  credentials.backendUrl.replace(/\/+$/, "") === "https://api2.cursor.sh" &&
  credentials.apiKey.trim().length > 0 &&
  (credentials.apiKeyExpiresAtMs === undefined ||
    credentials.apiKeyExpiresAtMs > Date.now());

const digest = (key: string, loginId: string, teamId: number | null) =>
  createHash("sha256")
    .update(JSON.stringify([key, loginId, teamId]))
    .digest("hex");
const safeEnvironment = (env: Record<string, string | undefined>) =>
  ["CURSOR_BACKEND_URL", "CURSOR_WEBSITE_URL", "CURSOR_API_BASE_URL"].every(
    (key) => env[key] === undefined,
  );
