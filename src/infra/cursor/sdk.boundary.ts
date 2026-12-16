import type { Cursor, SdkCredentialStore } from "@cursor/sdk";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

import { errorCode } from "../../lib/error-code.ts";

export type CursorSdk = {
  Cursor: Pick<typeof Cursor, "auth" | "me" | "models">;
  FileCredentialStore: new (path?: string) => SdkCredentialStore;
};

// Only the error's class, its stable code and its HTTP status are kept, never its message, which can quote the input or a credential.
export type CursorErrorDetail = {
  name: CursorErrorName;
  code: string | null;
  status: number | null;
};

const ERROR_NAMES = [
  "AuthenticationError",
  "RateLimitError",
  "ConfigurationError",
  "AgentBusyError",
  "IntegrationNotConnectedError",
  "NetworkError",
  "UnknownAgentError",
  "FeatureUnavailableError",
  "RunLimitReachedError",
  "AgentNotFoundError",
  "UnsupportedRunOperationError",
  "CursorSdkError",
  "CursorAgentError",
] as const;
export type CursorErrorName = (typeof ERROR_NAMES)[number] | "other";

export class CursorFailure extends TaggedError("CursorFailure")<{
  kind: "sdk" | "storage" | "configuration" | "logged_out";
  detail?: CursorErrorDetail;
}> {}

export const cursorFailure = (kind: CursorFailure["kind"]) =>
  new CursorFailure({ kind });

export const describeCursorError = (error: unknown): CursorErrorDetail => {
  if (!(error instanceof Error))
    return { name: "other", code: null, status: null };
  const fields = error as Error & { code?: unknown; status?: unknown };
  const name = ERROR_NAMES.find((known) => known === error.name) ?? "other";
  return {
    name,
    code: name === "other" ? null : errorCode(fields.code),
    status:
      name !== "other" &&
      Number.isInteger(fields.status) &&
      (fields.status as number) >= 100 &&
      (fields.status as number) <= 599
        ? (fields.status as number)
        : null,
  };
};

export const loadCursorSdk = (): Promise<Result<CursorSdk, CursorFailure>> =>
  Result.tryPromise({
    try: () => import("@cursor/sdk"),
    catch: () => cursorFailure("sdk"),
  });

export const cursorCall = <T>(operation: () => Promise<T>) =>
  Result.tryPromise({
    try: operation,
    catch: (error) =>
      new CursorFailure({ kind: "sdk", detail: describeCursorError(error) }),
  });

const MODEL_PARAMETER = z.object({
  id: z.string(),
  value: z.string(),
});
const MODEL_CATALOG = z.array(
  z.object({
    id: z.string(),
    displayName: z.string(),
    description: z.string().optional(),
    aliases: z.array(z.string()).optional(),
    parameters: z
      .array(
        z.object({
          id: z.string(),
          displayName: z.string().optional(),
          values: z.array(
            z.object({ value: z.string(), displayName: z.string().optional() }),
          ),
        }),
      )
      .optional(),
    variants: z
      .array(
        z.object({
          params: z.array(MODEL_PARAMETER),
          displayName: z.string(),
          description: z.string().optional(),
          isDefault: z.boolean().optional(),
          isMaxMode: z.boolean().optional(),
        }),
      )
      .optional(),
  }),
);

export type CursorCatalogModel = z.infer<typeof MODEL_CATALOG>[number];

export const validateCursorModels = (
  value: unknown,
): Result<CursorCatalogModel[], CursorFailure> => {
  const parsed = MODEL_CATALOG.safeParse(value);
  return parsed.success
    ? Result.ok(parsed.data)
    : Result.err(cursorFailure("sdk"));
};

const CURSOR_USER = z.object({
  userId: z.number().int().positive().safe().optional(),
});

export const validateCursorUserId = (
  value: unknown,
): Result<number | null, CursorFailure> => {
  const parsed = CURSOR_USER.safeParse(value);
  return parsed.success
    ? Result.ok(parsed.data.userId ?? null)
    : Result.err(cursorFailure("sdk"));
};
