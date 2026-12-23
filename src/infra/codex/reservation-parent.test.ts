import { expect, test } from "bun:test";

import { Result } from "better-result";

import { reservationParentProvisioner } from "./reservation-parent.ts";
import type { ServerRequest } from "./server-requests.ts";

const parent = "019abcde-1234-7123-8123-123456789abc";
const attempt = (recordParent: (parent: string) => boolean) => ({
  requestId: "attempt",
  reservationId: "r1",
  revision: "v1",
  recordParent,
});
const thread = {
  id: parent,
  ephemeral: false,
  path: "/tmp/thread.jsonl",
  status: { type: "idle" },
  turns: [],
};

test("records the created thread before verifying it and never starts a turn", async () => {
  const calls: string[] = [];
  let recorded = "";
  const request: ServerRequest = async (method) => {
    calls.push(method);
    if (method === "thread/start") return Result.ok({ thread });
    expect(recorded).toBe(parent);
    if (method === "thread/read") return Result.ok({ thread });
    return Result.ok({ data: [], nextCursor: null });
  };

  const provision = reservationParentProvisioner(request, "/tmp");
  expect(
    await provision(
      attempt((id) => {
        recorded = id;
        return true;
      }),
    ),
  ).toEqual({
    requestId: "attempt",
    reservationId: "r1",
    revision: "v1",
    parent,
    idle: true,
  });
  expect(calls).toEqual(["thread/start", "thread/read", "thread/turns/list"]);
});

test("unrecorded, active, non-durable or nonempty parents stay unknown", async () => {
  for (const changed of [
    { ...thread, ephemeral: true },
    { ...thread, path: null },
    { ...thread, status: { type: "active", activeFlags: [] } },
    { ...thread, turns: [{}] },
  ]) {
    let recorded = false;
    const request: ServerRequest = async (method) =>
      Result.ok(method === "thread/start" ? { thread } : { thread: changed });
    const result = await reservationParentProvisioner(
      request,
      "/tmp",
    )(
      attempt(() => {
        recorded = true;
        return true;
      }),
    );
    expect(recorded).toBe(true);
    expect(result).toBeNull();
  }

  const calls: string[] = [];
  const request: ServerRequest = async (method) => {
    calls.push(method);
    return Result.ok({ thread });
  };

  expect(
    await reservationParentProvisioner(request, "/tmp")(attempt(() => false)),
  ).toBeNull();
  expect(calls).toEqual(["thread/start"]);
});
