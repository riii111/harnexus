import { describe, expect, test } from "bun:test";

import { cursorCall, describeCursorError } from "./sdk.boundary.ts";

const sdkError = (name: string, fields: object) =>
  Object.assign(new Error("synthetic-secret"), { name }, fields);

describe("Cursor errors", () => {
  test("keeps only a known class, a stable code and an HTTP status", () => {
    expect(
      describeCursorError(
        sdkError("RateLimitError", { code: "rate_limited", status: 429 }),
      ),
    ).toEqual({ name: "RateLimitError", code: "rate_limited", status: 429 });
    expect(
      describeCursorError(
        sdkError("ConfigurationError", {
          code: "has spaces synthetic-secret",
          status: 9999,
        }),
      ),
    ).toEqual({ name: "ConfigurationError", code: null, status: null });
    expect(
      describeCursorError(sdkError("Custom", { code: "agent_busy" })),
    ).toEqual({ name: "other", code: null, status: null });
    expect(describeCursorError("synthetic-secret")).toEqual({
      name: "other",
      code: null,
      status: null,
    });
  });

  test("carries the error's detail on a failed call", async () => {
    const failed = await cursorCall(async () => {
      // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports failure by throwing.
      throw sdkError("NetworkError", { code: "unavailable", status: 503 });
    });
    expect(failed.isErr() && failed.error.detail).toEqual({
      name: "NetworkError",
      code: "unavailable",
      status: 503,
    });
    expect(JSON.stringify(failed)).not.toContain("synthetic-secret");
  });
});
