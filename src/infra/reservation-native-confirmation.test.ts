import { expect, test } from "bun:test";

import { confirmationFromProcess } from "./reservation-native-confirmation.boundary.ts";

const request = {
  requestId: "request",
  reservationId: "reservation",
  revision: "version",
  proposal: { taskId: "example" },
};

test("a confirmation process must return the same request and reservation version", async () => {
  const script =
    "import json,sys; r=json.load(sys.stdin); r.pop('proposal'); r['decision']='confirmed'; print(json.dumps(r))";
  expect(
    await confirmationFromProcess("/usr/bin/python3", ["-c", script])(request),
  ).toEqual({
    requestId: "request",
    reservationId: "reservation",
    revision: "version",
    decision: "confirmed",
  });
  const mismatch =
    "import json,sys; r=json.load(sys.stdin); r.pop('proposal'); r['decision']='confirmed'; r['revision']='other'; print(json.dumps(r))";
  expect(
    await confirmationFromProcess("/usr/bin/python3", ["-c", mismatch])(
      request,
    ),
  ).toBeNull();
  const crash = "import sys; sys.exit(1)";
  expect(
    await confirmationFromProcess("/usr/bin/python3", ["-c", crash])(request),
  ).toBeNull();
});
