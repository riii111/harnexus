import { describe, expect, test } from "bun:test";

import { errorCode, leadingErrorCode } from "./error-code.ts";

describe("error codes", () => {
  test("keeps only a plain identifier", () => {
    expect(errorCode("model_unavailable")).toBe("model_unavailable");
    expect(errorCode("NOT_HIGH_ENOUGH_PERMISSIONS")).toBe(
      "NOT_HIGH_ENOUGH_PERMISSIONS",
    );
    expect(errorCode("two words")).toBeNull();
    expect(errorCode(42)).toBeNull();
  });

  test("reads only the code of a stored run error", () => {
    expect(leadingErrorCode("[model_unavailable] synthetic-secret")).toBe(
      "model_unavailable",
    );
    expect(leadingErrorCode("synthetic-secret")).toBeNull();
    expect(leadingErrorCode("[two words] synthetic-secret")).toBeNull();
    expect(leadingErrorCode(null)).toBeNull();
  });
});
