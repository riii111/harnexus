import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import {
  admit,
  beginWrite,
  childAutonomyGrants,
  lifecycle,
  observerMayReadChild,
  parentsOf,
  settle,
} from "../../infra/autonomy.boundary.ts";
import { attachServerRequests } from "../../infra/codex/server-requests.ts";
import {
  readObserverSetting,
  serveObserverInbox,
} from "../../infra/observer-inbox.boundary.ts";
import { createObserverGateway } from "./observer-gateway.ts";
import { createObserverProgress } from "./observer-progress.ts";

let dir: string;
let statePath: string;
let close: (() => void) | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "observer-progress-"));
  statePath = join(dir, "threads.json");
});
afterEach(() => {
  close?.();
  close = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("observer progress through the CLI and inbox", () => {
  test("returns an observed resume only for its accepted started turn and current grant", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    const start = {
      threadId: "child",
      requestId: 7,
      bridge: false,
      turnTrigger: "resume_interrupted_task",
    };
    rig.progress.observe("turn/start", start);
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 7,
      turnId: "turn",
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      turnId: "turn",
      resumeTrigger: "resume_interrupted_task",
    });
    expect(await rig.query(input)).not.toHaveProperty("resumeTrigger");
    expect(await rig.reconnect({ ...input, generation: "stale" })).toEqual({
      outcome: "rejected",
    });
    expect(
      await rig.reconnect({ ...input, childThreadId: "stranger" }),
    ).toEqual({ outcome: "rejected" });
    rig.progress.observe("turn/start", {
      ...start,
      requestId: 8,
      turnTrigger: "composer",
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
  });

  test("does not treat rejected, steered, mismatched or overlapping requests as a resume", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    const start = {
      threadId: "child",
      bridge: false,
      turnTrigger: "resume_interrupted_task",
    };
    rig.progress.observe("turn/start", { ...start, requestId: 1 });
    rig.progress.observe("turn/rejected", { threadId: "child", requestId: 1 });
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
    rig.progress.observe("turn/start", { ...start, requestId: 2 });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 2,
      turnId: "turn",
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
    rig.progress.observe("turn/start", { ...start, requestId: 3 });
    rig.progress.observe("turn/start", { ...start, requestId: 4 });
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 4,
      turnId: "turn",
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
  });

  test("observes a later resume after an ordinary request steers an active turn", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "old" },
    });
    rig.progress.observe("turn/start", {
      threadId: "child",
      requestId: 1,
      bridge: false,
      turnTrigger: "app_tool_send_message",
    });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 1,
      turnId: "old",
    });
    rig.progress.observe("turn/completed", {
      threadId: "child",
      turn: { id: "old" },
    });
    rig.progress.observe("turn/start", {
      threadId: "child",
      requestId: 2,
      bridge: false,
      turnTrigger: "resume_interrupted_task",
    });
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 2,
      turnId: "turn",
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: "resume_interrupted_task",
    });
  });

  test("does not associate an accepted turn with a different start notification", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    rig.progress.observe("turn/start", {
      threadId: "child",
      requestId: 1,
      bridge: false,
      turnTrigger: "resume_interrupted_task",
    });
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 1,
      turnId: "different",
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
  });

  test("observes a later unambiguous resume after overlapping requests settle", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    const start = {
      threadId: "child",
      bridge: false,
      turnTrigger: "resume_interrupted_task",
    };
    rig.progress.observe("turn/start", { ...start, requestId: 1 });
    rig.progress.observe("turn/start", {
      ...start,
      requestId: 2,
      overlapping: true,
    });
    rig.progress.observe("turn/rejected", { threadId: "child", requestId: 1 });
    rig.progress.observe("turn/rejected", { threadId: "child", requestId: 2 });
    rig.progress.observe("turn/start", { ...start, requestId: 3 });
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 3,
      turnId: "turn",
    });
    expect(await rig.reconnect(input)).toMatchObject({
      outcome: "done",
      resumeTrigger: "resume_interrupted_task",
    });
  });

  test("does not carry an observed resume into a later generation of the same child", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    rig.progress.observe("turn/start", {
      threadId: "child",
      requestId: 1,
      bridge: false,
      turnTrigger: "resume_interrupted_task",
    });
    rig.progress.observe("turn/accepted", {
      threadId: "child",
      requestId: 1,
      turnId: "turn",
    });
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });
    expect(await rig.reconnect(input)).toMatchObject({
      resumeTrigger: "resume_interrupted_task",
    });
    expect(
      "value" in
        lifecycle(statePath, "stop", "parent", { generation: rig.generation }),
    ).toBe(true);
    const next = lifecycle(statePath, "start", "parent", {
      purpose: "test",
      scope: "test",
      repositories: [],
      previousGeneration: rig.generation,
    });
    if (!("value" in next)) expect.unreachable("start failed");
    const generation = (next.value as { generation: string }).generation;
    expect(
      "value" in
        lifecycle(statePath, "bind", "parent", {
          generation,
          sourceThreadId: "observer:dot",
        }),
    ).toBe(true);
    const admission = admit(statePath, "delegate", "parent", {
      generation,
      eventId: "new",
      arguments: {},
    });
    if (!("value" in admission)) expect.unreachable("admission failed");
    expect("value" in beginWrite(statePath, admission.value, () => true)).toBe(
      true,
    );
    expect("value" in settle(statePath, admission.value, "done", "child")).toBe(
      true,
    );
    expect(await rig.reconnect({ ...input, generation })).toMatchObject({
      outcome: "done",
      resumeTrigger: null,
    });
    expect(await rig.reconnect(input)).toEqual({ outcome: "rejected" });
  });

  test("returns only authorized progress, keeps tokens stable, and advances on activity", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    rig.progress.observe("turn/started", {
      threadId: "child",
      turn: { id: "turn" },
    });

    const first = await rig.query(input);
    const same = await rig.query(input);
    rig.progress.observe("item/agentMessage/delta", {
      threadId: "child",
      turnId: "turn",
    });
    const advanced = await rig.query(input);
    const firstToken = first.progressToken;
    const advancedToken = advanced.progressToken;

    expect(first).toMatchObject({
      outcome: "done",
      childThreadId: "child",
      turnId: "turn",
      status: "inProgress",
      progressToken: expect.any(String),
    });
    expect(same.progressToken).toBe(firstToken);
    expect(advanced).toMatchObject({
      outcome: "done",
      progressToken: expect.any(String),
    });
    expect(advancedToken).not.toBe(firstToken);
    expect(await rig.query({ ...input, childThreadId: "stranger" })).toEqual({
      outcome: "rejected",
    });
    expect(await rig.query({ ...input, generation: "stale" })).toEqual({
      outcome: "rejected",
    });
    expect(rig.requests()).toBe(3);
  });

  test("rechecks authority after an asynchronous read and hides its result after stop", async () => {
    const rig = await openRig(false);
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    const pending = rig.query(input);
    await until(() => rig.requests() === 1);
    expect(
      "value" in
        lifecycle(statePath, "stop", "parent", { generation: rig.generation }),
    ).toBe(true);
    rig.reply();
    expect(await pending).toEqual({ outcome: "rejected" });
  });

  test("reports unavailable state without returning the server error", async () => {
    const rig = await openRig(true, true);
    const answer = await rig.query({
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    });
    expect(answer).toEqual({ outcome: "tool_error" });
  });

  test("returns no token when the bridge did not observe the turn start", async () => {
    const rig = await openRig();
    const answer = await rig.query({
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    });

    expect(answer).toMatchObject({ outcome: "done", progressToken: null });
  });

  test("withholds a result when the observer is disabled during the read", async () => {
    const rig = await openRig(false);
    const pending = rig.query({
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    });
    await until(() => rig.requests() === 1);
    expect((await cli(["observer", "disable"])).outcome).toBe("done");
    rig.reply();

    expect(await pending).toEqual({ outcome: "rejected" });
  });

  test("hides inbox paths in both outputs when disabled or the inbox disappears", async () => {
    const rig = await openRig();
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "child",
    };
    expect((await cli(["observer", "disable"])).outcome).toBe("done");
    const disabled = await cliRun(["observer", "progress", "dot"], input);
    expect(disabled).toEqual({
      stdout: '{"outcome":"rejected"}\n',
      stderr: "harnexus observer: rejected\n",
      code: 4,
    });
    expect((await cli(["observer", "enable"])).outcome).toBe("done");
    rig.removeRequests();
    const missing = await cliRun(["observer", "progress", "dot"], input);
    expect(missing).toEqual({
      stdout: '{"outcome":"tool_error"}\n',
      stderr: "harnexus observer: tool_error\n",
      code: 1,
    });
  });

  test("accepts an explicitly recovered child only while its generation is active", async () => {
    const rig = await openRig();
    const admission = admit(statePath, "delegate", "parent", {
      generation: rig.generation,
      eventId: "recovery",
      arguments: {},
    });
    if (!("value" in admission)) expect.unreachable("admission failed");
    expect("value" in beginWrite(statePath, admission.value, () => true)).toBe(
      true,
    );
    expect("value" in settle(statePath, admission.value, "unknown")).toBe(true);
    const input = {
      threadId: "parent",
      generation: rig.generation,
      childThreadId: "recovered-child",
    };
    expect(await rig.query(input)).toEqual({ outcome: "rejected" });
    expect(
      "value" in
        lifecycle(statePath, "recover", "parent", {
          generation: rig.generation,
          eventId: "recovery",
          threadId: "recovered-child",
          verified: true,
        }),
    ).toBe(true);
    expect(await rig.query(input)).toMatchObject({
      outcome: "done",
      childThreadId: "recovered-child",
    });
    expect(
      "value" in
        lifecycle(statePath, "stop", "parent", { generation: rig.generation }),
    ).toBe(true);
    expect(await rig.query(input)).toEqual({ outcome: "rejected" });
  });
});

const until = async (check: () => boolean) => {
  for (let n = 0; n < 400 && !check(); n++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

const cli = async (args: string[], body: object = {}) => {
  const run = await cliRun(args, body);
  return JSON.parse(run.stdout) as Record<string, unknown>;
};

const cliRun = async (args: string[], body: object = {}) => {
  const proc = Bun.spawn(["bun", "src/cli/harnexus.ts", ...args], {
    env: {
      ...process.env,
      HARNEXUS_STATE_PATH: statePath,
      CODEX_THREAD_ID: "parent",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await proc.stdin.write(JSON.stringify(body));
  await proc.stdin.end();
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
};

const openRig = async (autoReply = true, fail = false) => {
  expect((await cli(["observer", "enable"])).outcome).toBe("done");
  expect((await cli(["observer", "register", "dot"])).outcome).toBe("done");
  const start = lifecycle(statePath, "start", "parent", {
    purpose: "test",
    scope: "test",
    repositories: [],
  });
  if (!("value" in start)) expect.unreachable("start failed");
  const generation = (start.value as { generation: string }).generation;
  expect(
    "value" in
      lifecycle(statePath, "bind", "parent", {
        generation,
        sourceThreadId: "observer:dot",
      }),
  ).toBe(true);
  const admission = admit(statePath, "delegate", "parent", {
    generation,
    eventId: "delegate",
    arguments: {},
  });
  if (!("value" in admission)) expect.unreachable("admission failed");
  expect("value" in beginWrite(statePath, admission.value, () => true)).toBe(
    true,
  );
  expect("value" in settle(statePath, admission.value, "done", "child")).toBe(
    true,
  );
  const wire = new PassThrough();
  const replies = new PassThrough();
  const host = attachServerRequests({
    serverInput: wire,
    serverOutput: replies,
  });
  const frames: { id: string }[] = [];
  const reply = () => {
    const id = frames.at(-1)?.id;
    replies.write(
      JSON.stringify(
        fail
          ? { id, error: { code: -1, message: "secret" } }
          : {
              id,
              result: { data: [{ id: "turn", status: "inProgress" }] },
            },
      ) + "\n",
    );
  };

  wire.on("data", (chunk: Buffer) => {
    frames.push(JSON.parse(chunk.toString()));
    if (autoReply) reply();
  });
  const progress = createObserverProgress(
    host.request,
    () => false,
    (child) => {
      const result = childAutonomyGrants(statePath, child);
      return "value" in result ? result.value : [];
    },
  );
  const inbox = await serveObserverInbox(
    dir,
    createObserverGateway({
      readSetting: async () => (await readObserverSetting(dir)).unwrap(),
      parents: (source) => parentsOf(statePath, source),
      deliver: async () => ({ outcome: "rejected" }),
      authorizeProgress: (source, args) =>
        observerMayReadChild(
          statePath,
          source,
          args.threadId,
          args.generation,
          args.childThreadId,
        ),
      readProgress: progress.read,
      readReconnect: progress.reconnect,
    }).handle,
    { root: dir, pollMs: 5 },
  );
  close = () => {
    inbox.unwrap().close();
    replies.end();
    host.serverInput.end();
  };

  return {
    generation,
    progress,
    reply,
    removeRequests: () =>
      rmSync(join(inbox.unwrap().inbox, "requests"), { recursive: true }),
    requests: () => frames.length,
    query: (body: object) => cli(["observer", "progress", "dot"], body),
    reconnect: (body: object) => cli(["observer", "reconnect", "dot"], body),
  };
};
