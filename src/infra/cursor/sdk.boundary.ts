import type { Cursor, ModelListItem, SdkCredentialStore } from "@cursor/sdk";
import { Result, TaggedError } from "better-result";
import { z } from "zod";

export type CursorSdk = {
  Cursor: Pick<typeof Cursor, "auth" | "me" | "models">;
  FileCredentialStore: new (path?: string) => SdkCredentialStore;
};

export class CursorFailure extends TaggedError("CursorFailure")<{
  kind:
    | "sdk"
    | "storage"
    | "configuration"
    | "logged_out"
    | "invalid_selection";
}> {}

export const cursorFailure = (kind: CursorFailure["kind"]) =>
  new CursorFailure({ kind });

export const loadCursorSdk = (): Promise<Result<CursorSdk, CursorFailure>> =>
  Result.tryPromise({
    try: () => import("@cursor/sdk"),
    catch: () => cursorFailure("sdk"),
  });

export const cursorCall = <T>(operation: () => Promise<T>) =>
  Result.tryPromise({
    try: operation,
    catch: () => cursorFailure("sdk"),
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

export const validateCursorModels = (
  value: unknown,
): Result<ModelListItem[], CursorFailure> => {
  const parsed = MODEL_CATALOG.safeParse(value);
  return parsed.success
    ? Result.ok(value as ModelListItem[])
    : Result.err(cursorFailure("sdk"));
};
