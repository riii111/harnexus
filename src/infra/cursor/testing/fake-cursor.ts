import type {
  ModelListItem,
  SdkCredentialStore,
  StoredSdkCredentials,
  SDKUser,
} from "@cursor/sdk";
import { Result } from "better-result";

import type { CursorSdk } from "../sdk.boundary.ts";

export const fakeCursor = () => {
  const stores = new Map<string | undefined, StoredSdkCredentials>();
  const calls: { operation: string; apiKey?: string; teamId?: number }[] = [];
  const state: {
    key: string;
    userId?: number;
    models: ModelListItem[];
    loginFails: boolean;
    logoutFails: boolean;
    userResponse?: unknown;
    beforeMe?: () => Promise<void>;
    beforeModels?: () => Promise<void>;
    meFails?: boolean;
    modelsFail?: boolean;
  } = {
    key: "synthetic-cursor-key",
    userId: 42,
    models: [],
    loginFails: false,
    logoutFails: false,
  };
  class Store implements SdkCredentialStore {
    constructor(private path?: string) {}
    async load() {
      return stores.get(this.path);
    }
    async save(credentials: StoredSdkCredentials) {
      stores.set(this.path, credentials);
    }
    async clear() {
      stores.delete(this.path);
    }
  }
  const api: CursorSdk = {
    FileCredentialStore: Store,
    Cursor: {
      auth: {
        login: async (options) => {
          calls.push({ operation: "login" });
          if (state.loginFails)
            // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports login failure by throwing.
            throw new Error("synthetic failure containing a secret");
          const credentials = {
            version: 1 as const,
            backendUrl: "https://api2.cursor.sh",
            apiKey: state.key,
            createdAtMs: Date.now(),
            apiKeyExpiresAtMs: Date.now() + 60000,
          };
          await options?.store?.save(credentials);
          return {
            apiKey: credentials.apiKey,
            apiKeyExpiresAtMs: credentials.apiKeyExpiresAtMs,
          };
        },
        status: async (options) => {
          const credentials = await options?.store?.load();
          return credentials &&
            (credentials.apiKeyExpiresAtMs === undefined ||
              credentials.apiKeyExpiresAtMs > Date.now())
            ? { status: "logged-in", backendUrl: credentials.backendUrl }
            : { status: "logged-out" };
        },
        logout: async (options) => {
          if (state.logoutFails)
            // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports logout failure by throwing.
            throw new Error("synthetic logout failure");
          await options?.store?.clear();
        },
      },
      me: async (options) => {
        calls.push({
          operation: "me",
          ...(typeof options?.apiKey === "string"
            ? { apiKey: options.apiKey }
            : {}),
          ...(options?.teamId !== undefined ? { teamId: options.teamId } : {}),
        });
        await state.beforeMe?.();
        if (state.meFails)
          // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports identity failures by throwing.
          throw new Error("synthetic identity failure");
        if ("userResponse" in state) return state.userResponse as SDKUser;
        return {
          apiKeyName: "synthetic",
          createdAt: "2020-01-01",
          ...(state.userId !== undefined ? { userId: state.userId } : {}),
        };
      },
      models: {
        list: async (options) => {
          calls.push({
            operation: "models",
            ...(typeof options?.apiKey === "string"
              ? { apiKey: options.apiKey }
              : {}),
            ...(options?.teamId !== undefined
              ? { teamId: options.teamId }
              : {}),
          });
          await state.beforeModels?.();
          if (state.modelsFail)
            // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports catalog failures by throwing.
            throw new Error("synthetic catalog failure");
          return state.models;
        },
      },
    },
  };
  return { state, calls, stores, loadSdk: async () => Result.ok(api) };
};
