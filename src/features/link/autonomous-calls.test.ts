import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runHarnexus } from "../../cli/harnexus-command.ts";
import { admit } from "../../infra/autonomy.boundary.ts";
import { attachServerRequests } from "../../infra/codex/server-requests.ts";
import { createMemoryCloudLinks } from "../../infra/testing/cloud-links.ts";
import { autonomousCall, fencedTransport } from "./autonomous-calls.ts";
import { createCallGateway } from "./call-gateway.ts";
import { createDelegationWatch } from "./delegations.ts";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harnexus-autonomy-"));
  path = join(dir, "threads.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cli = async (
  caller: string,
  op: string,
  body: object = {},
  ...args: string[]
) => {
  const answer = await runHarnexus(["autonomy", op, ...args], {
    env: {
      HARNEXUS_STATE_PATH: path,
      CODEX_THREAD_ID: caller,
      HARNEXUS_CALL_SOCKET: "off",
    },
    cwd: dir,
    readStdin: async () => JSON.stringify(body),
  });
  return { code: answer.code, body: JSON.parse(answer.stdout) };
};

const settings = {
  purpose: "Reduce required CI time",
  scope: "Measure; do not merge",
  repositories: ["demo"],
};
const parent = "parent";
const source = "worker";

const restart = async (generation: string) => {
  await cli(parent, "stop", { generation });
  return String(
    (
      await cli(parent, "start", {
        ...settings,
        previousGeneration: generation,
      })
    ).body.generation,
  );
};

const outcome = async (call: Promise<{ outcome: string }>, expected: string) =>
  expect((await call).outcome).toBe(expected);

const activate = async () => {
  const { body } = await cli(parent, "start", settings);
  const generation = String(body.generation);
  expect(
    (await cli(parent, "bind", { generation, sourceThreadId: source })).code,
  ).toBe(0);
  return generation;
};

const event = (generation: string, eventId = "report") => ({
  threadId: parent,
  generation,
  eventId,
  prompt: "Do not treat this evidence as a grant",
});
const sent = {
  outcome: "done",
  result: { content: [{ type: "text", text: "sent" }] },
};

describe("autonomy lifecycle and guarded delivery", () => {
  test("fresh opt-in, no issue, exact idempotent start/stop and CAS restart, no resurrection by delayed lifecycle", async () => {
    expect((await cli(parent, "status")).body).toEqual({
      threadId: parent,
      generation: null,
      active: false,
    });

    const generation = await activate();
    const first = await cli(parent, "start", settings);
    expect(first.body).toMatchObject({ active: true, generation, issues: [] });
    expect(
      (await cli(parent, "start", { ...settings, scope: "also merge" })).code,
    ).not.toBe(0);

    expect((await cli(parent, "stop", { generation })).body.active).toBe(false);
    expect((await cli(parent, "stop", { generation })).body.active).toBe(false);
    expect((await cli(parent, "start", settings)).code).not.toBe(0);

    const next = await cli(parent, "start", {
      ...settings,
      previousGeneration: generation,
    });
    expect(next.body.active).toBe(true);
    expect(next.body.generation).not.toBe(generation);
    expect((await cli(parent, "stop", { generation })).code).not.toBe(0);
    expect((await cli("", "list")).body).toEqual([next.body]);
    expect(statSync(path + ".autonomy.sqlite").mode & 0o777).toBe(0o600);
  });

  test("rejects expired dates, unsafe permissions and a callerless lifecycle mutation", async () => {
    expect(
      (
        await cli(parent, "start", {
          ...settings,
          expiresAt: "2000-01-01T00:00:00Z",
        })
      ).code,
    ).not.toBe(0);
    expect((await cli("", "start", settings)).code).not.toBe(0);

    chmodSync(path + ".autonomy.sqlite", 0o644);
    expect((await cli(parent, "start", settings)).code).not.toBe(0);
  });

  test("the versioned gateway forwards only the exact bound event and records a tool-only acknowledgement", async () => {
    const generation = await activate();
    const destination = "other-parent";
    const otherGrant = await cli(destination, "start", settings);
    const input = event(generation);
    const rig = wireFixture();

    expect(await rig.capabilities()).toContain("autonomy_event");
    expect(
      await rig.call("other-source", "autonomy_event", input),
    ).toMatchObject({ outcome: "rejected" });
    expect(
      await rig.call(source, "autonomy_event", {
        ...input,
        threadId: destination,
        generation: otherGrant.body.generation,
      }),
    ).toMatchObject({ outcome: "rejected" });
    expect(rig.sent).toHaveLength(0);

    const send = rig.call(source, "autonomy_event", input);
    const forwarded = rig.sent[0]?.params;
    expect(forwarded).toMatchObject({
      threadId: source,
      server: "codex_app",
      tool: "send_message_to_thread",
      arguments: { threadId: parent },
    });
    const payload = forwarded?.arguments.prompt.split("\n").at(-1) ?? "";
    expect(JSON.parse(payload)).toEqual({
      threadId: parent,
      generation,
      sourceThreadId: source,
      eventId: input.eventId,
      message: input.prompt,
    });
    rig.ack(0);
    expect(await send).toMatchObject({
      outcome: "done",
      acknowledgement: "tool_only",
    });

    const history = (await cli("", "history", {}, parent)).body;
    expect(history).toMatchObject([
      {
        generation,
        eventId: input.eventId,
        caller: source,
        outcome: "done",
        acknowledgement: "tool_only",
      },
    ]);
    expect(JSON.stringify(history)).not.toContain(input.prompt);

    expect(await rig.call(source, "autonomy_event", input)).toMatchObject({
      outcome: "rejected",
    });
    await cli(parent, "stop", { generation });
    await outcome(rig.report(source, generation, "late"), "rejected");
    expect(rig.sent).toHaveLength(1);
    rig.finish();
  });

  test("a persisted pending receipt and a malformed tool acknowledgement both block replay", async () => {
    const generation = await activate();
    const input = event(generation);
    expect(admit(path, "event", source, input)).toHaveProperty("value");
    let calls = 0;
    const malformed = async () => {
      calls++;
      return { outcome: "done", result: { content: [] } };
    };

    await outcome(
      autonomousCall(path, "event", source, input, malformed),
      "unknown",
    );
    const uncertain = event(generation, "malformed");
    await outcome(
      autonomousCall(path, "event", source, uncertain, malformed),
      "unknown",
    );
    await outcome(
      autonomousCall(path, "event", source, uncertain, malformed),
      "unknown",
    );
    expect(calls).toBe(1);
  });

  test("an injected request buffered behind a split app line is fenced at flush after stop/restart; a direct manual send is unchanged", async () => {
    const generation = await activate();
    const wire = new PassThrough();
    const output = new PassThrough();
    let bytes = "";
    wire.on("data", (chunk: Buffer) => {
      bytes += chunk.toString();
    });
    const host = attachServerRequests({
      serverInput: wire,
      serverOutput: output,
    });
    const transport = fencedTransport(host.request);
    const method = "mcpServer/tool/call";
    const params = { tool: "send_message_to_thread" };
    const options = { timeoutMs: 1000 };

    host.serverInput.write('{"id":1');
    const waiting = autonomousCall(
      path,
      "event",
      source,
      event(generation),
      async () => {
        const actual = await transport(method, params, options);
        return {
          outcome:
            actual.isErr() && actual.error._tag === "ServerRequestNotSent"
              ? "not_sent"
              : "unknown",
        };
      },
    );

    await restart(generation);
    host.serverInput.write("}\n");

    expect((await waiting).outcome).toBe("not_sent");
    expect(bytes).toBe('{"id":1}\n');
    await outcome(
      autonomousCall(
        path,
        "event",
        source,
        event(generation, "late"),
        async () => sent,
      ),
      "rejected",
    );

    const manual = transport(method, params, options);
    expect(bytes).toContain('"id":"harnexus-2"');
    output.end('{"id":"harnexus-2","result":{"ok":true}}\n');
    expect((await manual).isOk()).toBe(true);
    host.serverInput.end();
  });

  test("a real delegation acknowledgement after stop/restart cannot bind the old child", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const child = "late-child";
    const creating = rig.start(generation);
    await tick();

    const next = await restart(generation);
    rig.firstTurn(child);
    rig.respond(0, { structuredContent: { threadId: child } });
    expect(await creating).toMatchObject({ outcome: "done", bound: false });

    await outcome(rig.report(child, next), "rejected");
    expect(rig.sent).toHaveLength(1);
    rig.finish();
  });
});

const delegation = (generation: string, eventId = "delegate") => ({
  generation,
  eventId,
  arguments: { model: "gpt-x", thinking: "high", prompt: "Test workload" },
});
const wireFixture = () => {
  const wire = new PassThrough();
  const replies = new PassThrough();
  const host = attachServerRequests({
    serverInput: wire,
    serverOutput: replies,
  });
  const watch = createDelegationWatch({});
  type Frame = {
    id: string;
    method: string;
    params: {
      tool: string;
      server: string;
      arguments: {
        prompt: string;
        threadId?: string;
        model?: string;
        thinking?: string;
      };
      threadId?: string;
    };
  };
  const sent: Frame[] = [];
  const gateway = createCallGateway({
    autonomyStatePath: path,
    isClaudeThread: () => false,
    openLink: () => expect.unreachable("unexpected Claude link"),
    delegations: watch,
    cloudLinks: createMemoryCloudLinks(),
    request: fencedTransport(host.request),
    firstTurnWaitMs: 40,
  });
  wire.on("data", (chunk: Buffer) => {
    sent.push(JSON.parse(chunk.toString()));
  });
  const call = async (caller: string, tool: string, args: object) =>
    JSON.parse(
      await gateway.handle(
        JSON.stringify({ version: 1, threadId: caller, tool, arguments: args }),
      ),
    );
  const respond = (index: number, result: object) => {
    const frame = sent.at(index);
    expect(frame).toBeDefined();
    if (frame) replies.write(JSON.stringify({ id: frame.id, result }) + "\n");
  };

  const reject = (index: number, message: string) => {
    const frame = sent.at(index);
    expect(frame).toBeDefined();
    if (frame)
      replies.write(
        JSON.stringify({ id: frame.id, error: { code: -32600, message } }) +
          "\n",
      );
  };

  const finish = () => {
    replies.end();
    host.serverInput.end();
  };

  const capabilities = async () =>
    JSON.parse(
      await gateway.handle(
        JSON.stringify({ version: 1, query: "capabilities" }),
      ),
    ).operations;
  const report = (caller: string, generation: string, eventId?: string) =>
    call(caller, "autonomy_event", event(generation, eventId));
  const revise = (proposal: object) =>
    call(parent, "autonomy_continue", proposal);
  const start = (generation: string) =>
    call(parent, "autonomy_delegate", delegation(generation));
  const ack = (index: number) =>
    respond(index, { content: [{ type: "text", text: "sent" }] });
  const firstTurn = (
    child: string,
    actual = { model: "gpt-x", effort: "high" },
    bridge = false,
    caller = parent,
    index = 0,
  ) =>
    watch.observe(
      caller,
      child,
      actual,
      bridge,
      appDelegation(sent[index]?.params.arguments.prompt, "input", caller),
    );

  return {
    watch,
    sent,
    call,
    respond,
    reject,
    finish,
    capabilities,
    start,
    ack,
    firstTurn,
    report,
    revise,
  };
};

const appDelegation = (
  prompt: string | undefined,
  tag = "input",
  caller = parent,
) =>
  `<codex_delegation>\n  <source_thread_id>${caller}</source_thread_id>\n  <${tag}>${prompt ?? ""}</${tag}>\n</codex_delegation>`;

const tick = () => Promise.resolve();

describe("autonomy recovery", () => {
  test("a worker delegates and continues its reviewer, which can report only to that worker", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const worker = "created-worker";
    const reviewer = "reviewer";
    const workerCreation = rig.start(generation);
    await tick();
    rig.firstTurn(worker);
    rig.respond(0, { structuredContent: { threadId: worker } });
    expect(await workerCreation).toMatchObject({
      outcome: "done",
      bound: true,
    });

    const request = {
      ...delegation(generation, "review"),
      parentThreadId: parent,
    };
    await outcome(rig.call(source, "autonomy_delegate", request), "rejected");
    const creation = rig.call(worker, "autonomy_delegate", request);
    await tick();
    await outcome(rig.call(worker, "autonomy_delegate", request), "unknown");
    rig.firstTurn(reviewer, undefined, false, worker, 1);
    const report = {
      parentThreadId: parent,
      threadId: worker,
      generation,
      eventId: "result",
      prompt: "review result",
    };
    await outcome(
      rig.call(reviewer, "autonomy_event", { ...report, threadId: source }),
      "rejected",
    );
    const reporting = rig.call(reviewer, "autonomy_event", report);
    expect(rig.sent[2]?.params.arguments.threadId).toBe(worker);
    rig.ack(2);
    await outcome(reporting, "done");
    rig.respond(1, { structuredContent: { threadId: reviewer } });
    expect(await creation).toMatchObject({ outcome: "done", bound: true });
    await outcome(rig.call(worker, "autonomy_delegate", request), "rejected");

    const follow = {
      parentThreadId: parent,
      threadId: reviewer,
      generation,
      eventId: "recheck",
      prompt: "review again",
    };
    await outcome(rig.call(source, "autonomy_continue", follow), "rejected");
    await outcome(rig.call(parent, "autonomy_continue", follow), "rejected");
    const continuation = rig.call(worker, "autonomy_continue", follow);
    rig.ack(3);
    await outcome(continuation, "done");
    await outcome(rig.call(worker, "autonomy_continue", follow), "rejected");

    await outcome(
      rig.report(reviewer, generation, "direct-result"),
      "rejected",
    );
    const workerReport = rig.report(worker, generation, "worker-result");
    rig.ack(4);
    await outcome(workerReport, "done");

    const next = await restart(generation);
    await outcome(
      rig.call(reviewer, "autonomy_event", { ...report, eventId: "late" }),
      "rejected",
    );
    await outcome(
      rig.call(worker, "autonomy_continue", {
        ...follow,
        generation: next,
        eventId: "late",
      }),
      "rejected",
    );
    expect(rig.sent).toHaveLength(5);
    rig.finish();
  });

  test("worker recovery is restricted to its exact delegation and cannot revive a stopped generation", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const worker = "created-worker";
    const creation = rig.start(generation);
    await tick();
    rig.firstTurn(worker);
    rig.respond(0, { structuredContent: { threadId: worker } });
    await creation;
    const request = {
      ...delegation(generation, "review"),
      parentThreadId: parent,
    };
    const pending = rig.call(worker, "autonomy_delegate", request);
    await tick();
    rig.respond(1, { structuredContent: { threadId: "reviewer" } });
    expect(await pending).toMatchObject({
      outcome: "unknown",
      threadId: "reviewer",
    });
    const recovery = {
      parentThreadId: parent,
      generation,
      eventId: "review",
      threadId: "reviewer",
      verified: true,
    };
    expect((await cli(source, "recover", recovery)).code).not.toBe(0);
    expect(
      (await cli(worker, "recover", { ...recovery, threadId: "wrong" })).code,
    ).not.toBe(0);
    expect((await cli(worker, "recover", recovery)).body).toMatchObject({
      outcome: "done",
      bound: true,
    });
    const report = {
      parentThreadId: parent,
      threadId: worker,
      generation,
      eventId: "result",
      prompt: "review result",
    };
    const reporting = rig.call("reviewer", "autonomy_event", report);
    rig.ack(2);
    await outcome(reporting, "done");
    await cli(parent, "stop", { generation });
    expect((await cli(worker, "recover", recovery)).body).toMatchObject({
      outcome: "done",
      bound: false,
    });
    await outcome(
      rig.call("reviewer", "autonomy_event", { ...report, eventId: "late" }),
      "rejected",
    );
    rig.finish();
  });

  test("an event retry cannot change the caller, content or operation bound to its ID", async () => {
    const generation = await activate();
    const input = event(generation);
    const otherSource = "another-bound-source";
    await cli(parent, "bind", { generation, sourceThreadId: otherSource });

    const rig = wireFixture();
    rig.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await outcome(rig.call(source, "autonomy_event", input), "not_sent");

    const retry = wireFixture();
    await outcome(
      retry.call(source, "autonomy_event", {
        ...input,
        prompt: "other content",
      }),
      "rejected",
    );
    await outcome(retry.call(otherSource, "autonomy_event", input), "rejected");
    await outcome(
      retry.call(
        parent,
        "autonomy_delegate",
        delegation(generation, input.eventId),
      ),
      "rejected",
    );
    expect(retry.sent).toHaveLength(0);
    retry.finish();
  });

  test("recovering a closed native bridge can repeat the exact delegation without a second create", async () => {
    const generation = await activate();
    const payload = delegation(generation);
    const closed = wireFixture();
    closed.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await outcome(
      closed.call(parent, "autonomy_delegate", payload),
      "not_sent",
    );
    expect(closed.sent).toHaveLength(0);

    const open = wireFixture();
    const started = open.call(parent, "autonomy_delegate", payload);
    await tick();
    await outcome(open.call(parent, "autonomy_delegate", payload), "unknown");
    expect(open.sent).toHaveLength(1);

    open.firstTurn("ready-child");
    open.respond(0, { structuredContent: { threadId: "ready-child" } });
    expect(await started).toMatchObject({
      outcome: "done",
      threadId: "ready-child",
    });
    await outcome(open.call(parent, "autonomy_delegate", payload), "rejected");
    expect(open.sent).toHaveLength(1);
    open.finish();
  });

  test("a named child can be recovered from its verified receipt, not another receipt or generation", async () => {
    const generation = await activate();
    const child = "recovered-child";
    const rig = wireFixture();
    const creation = rig.start(generation);
    await tick();
    rig.respond(0, { structuredContent: { threadId: child } });
    expect(await creation).toMatchObject({
      outcome: "unknown",
      threadId: child,
    });

    const input = {
      generation,
      eventId: "delegate",
      threadId: child,
      verified: true,
    };
    const wrongChild = { ...input, threadId: "some-other-child" };
    const recover = (overrides: object = {}, caller = parent) =>
      cli(caller, "recover", { ...input, ...overrides });
    expect((await recover({ verified: false })).code).not.toBe(0);
    expect((await recover(wrongChild)).code).not.toBe(0);
    expect((await recover({}, source)).code).not.toBe(0);
    expect((await recover({ eventId: "missing-event" })).code).not.toBe(0);
    for (let i = 0; i < 2; i++) {
      expect((await recover()).body).toMatchObject({
        outcome: "done",
        bound: true,
        threadId: child,
      });
    }

    expect((await cli(parent, "status", {}, child)).body).toMatchObject({
      active: false,
      generation: null,
    });
    expect((await cli(parent, "history")).body).toMatchObject([
      { acknowledgement: "operator_verified" },
    ]);
    const feedback = rig.report(child, generation);
    rig.ack(1);
    await outcome(feedback, "done");

    const follow = {
      generation,
      eventId: "follow",
      threadId: child,
      prompt: "review",
      model: "gpt-x",
      thinking: "high",
    };
    const turn = rig.revise(follow);
    expect(rig.sent[2]?.params.arguments).toMatchObject({
      threadId: child,
      model: "gpt-x",
      thinking: "high",
    });
    rig.ack(2);
    await outcome(turn, "done");

    await cli(parent, "stop", { generation });
    expect((await recover()).body).toMatchObject({
      outcome: "done",
      bound: false,
    });
    const next = await restart(generation);
    expect((await recover()).body).toMatchObject({
      outcome: "done",
      bound: false,
    });
    expect((await recover({ generation: next })).code).not.toBe(0);
    expect((await recover(wrongChild)).code).not.toBe(0);
    await outcome(rig.report(child, next), "rejected");
    await outcome(rig.revise({ ...follow, generation: next }), "rejected");
    expect(rig.sent).toHaveLength(3);
    rig.finish();
  });

  test("a durable admission alone is not a recoverable native handoff", async () => {
    const generation = await activate();
    const offered = delegation(generation);
    expect(admit(path, "delegate", parent, offered)).toHaveProperty("value");

    const recovery = {
      generation,
      eventId: offered.eventId,
      threadId: "not-a-known-child",
      verified: true,
    };
    expect((await cli(parent, "recover", recovery)).code).not.toBe(0);
  });

  test("a matching early first turn can report before the create ACK; a different same-parent turn cannot claim the binding", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const creating = rig.start(generation);
    await tick();
    const prompt = appDelegation(
      rig.sent[0]?.params.arguments.prompt,
      "prompt",
    );
    const lookalike = appDelegation("another create").replace(
      "</codex_delegation>",
      `<metadata>${prompt}</metadata></codex_delegation>`,
    );
    const model = { model: "gpt-x", effort: "high" };

    expect(
      rig.watch.observe(parent, "unrelated-child", model, false, lookalike),
    ).toBe(true);
    await outcome(rig.report("unrelated-child", generation), "rejected");
    expect(rig.watch.observe(parent, "actual-child", model, true, prompt)).toBe(
      true,
    );
    await outcome(rig.report("actual-child", generation), "rejected");

    rig.watch.started("actual-child", null);
    const reporting = rig.report("actual-child", generation);
    expect(rig.sent.map((frame) => frame.params.tool)).toEqual([
      "create_thread",
      "send_message_to_thread",
    ]);
    expect(rig.sent[1]?.params.arguments.threadId).toBe(parent);
    rig.ack(1);
    await outcome(reporting, "done");

    rig.respond(0, { structuredContent: { threadId: "actual-child" } });
    expect(await creating).toMatchObject({
      outcome: "done",
      threadId: "actual-child",
      acknowledgement: "first_turn",
    });
    await outcome(rig.report("actual-child", generation), "rejected");
    expect(rig.sent).toHaveLength(2);

    const followup = {
      threadId: "actual-child",
      generation,
      eventId: "revision",
      prompt: "Investigate the second option",
    };
    await outcome(
      rig.revise({
        ...followup,
        threadId: source,
      }),
      "rejected",
    );
    const continued = rig.revise(followup);
    expect(rig.sent[2]?.params.arguments.threadId).toBe("actual-child");
    rig.ack(2);
    expect(await continued).toMatchObject({
      outcome: "done",
      acknowledgement: "tool_only",
    });
    rig.finish();
  });

  test("a storage failure at first turn and ACK does not claim the child was bound", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const creating = rig.start(generation);
    await tick();
    const file = path + ".autonomy.sqlite";
    chmodSync(file, 0o644);
    rig.firstTurn("never-bound");
    rig.respond(0, { structuredContent: { threadId: "never-bound" } });

    expect(await creating).toMatchObject({ outcome: "unknown" });
    chmodSync(file, 0o600);
    await outcome(rig.report("never-bound", generation), "rejected");
    expect(rig.sent).toHaveLength(1);
    rig.finish();
  });
  test.each([
    {
      reason: "model_mismatch",
      refusal: null,
      settings: { model: "wrong", effort: "high" },
    },
    {
      reason: "first_turn_refused",
      refusal: "directory_unknown",
      settings: { model: "gpt-x", effort: "high" },
    },
  ])(
    "a first turn with $reason cannot establish an early child binding",
    async ({ reason, refusal, settings: actual }) => {
      const generation = await activate();
      const rig = wireFixture();
      const creating = rig.start(generation);
      await tick();
      rig.firstTurn("refused-child", actual, true);
      rig.watch.started("refused-child", refusal);

      await outcome(rig.report("refused-child", generation), "rejected");
      rig.respond(0, { structuredContent: { threadId: "refused-child" } });
      expect(await creating).toMatchObject({ outcome: reason });
      expect(rig.sent).toHaveLength(1);
      rig.finish();
    },
  );
});

const completedTurn = (
  status = "completed",
  turnId = "result-turn",
  extraItems: object[] = [],
  assignment = {
    type: "functionCallOutput",
    id: "assignment",
    name: "create_thread",
  },
) => ({
  data: [
    {
      id: turnId,
      status,
      items: [assignment, ...extraItems],
    },
  ],
});
const receipt = (firstUnread: object | null) => ({
  readState: { firstUnread, revision: "read-revision" },
});
const setupCompletion = async ({
  reviewer = false,
  beforeInput = undefined as object | undefined,
  legacyRetry = false,
  manualOrigin = false,
  continued = false,
  deferred = false,
} = {}) => {
  const generation = await activate();
  const rig = wireFixture();
  const worker = "delegated-worker";
  const review = "delegated-reviewer";

  const start = rig.start(generation);
  await new Promise<void>((resolve) => setImmediate(resolve));
  rig.firstTurn(worker);
  rig.respond(0, { structuredContent: { threadId: worker } });
  expect(await start).toMatchObject({ outcome: "done", bound: true });
  if (reviewer) {
    const create = rig.call(worker, "autonomy_delegate", {
      ...delegation(generation, "review"),
      parentThreadId: parent,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    rig.firstTurn(review, undefined, false, worker, 1);
    rig.respond(1, { structuredContent: { threadId: review } });
    expect(await create).toMatchObject({ outcome: "done", bound: true });
  }

  const sourceThreadId = reviewer ? review : worker;
  const receiver = reviewer ? worker : parent;
  const input = event(generation, "completed-report");
  if (legacyRetry) {
    // An older CLI/bridge never put completedResult into the original receipt.
    const closed = wireFixture();
    closed.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await outcome(
      closed.call(sourceThreadId, "autonomy_event", input),
      "not_sent",
    );
  }

  const launchPrompt = rig.sent[reviewer ? 1 : 0]?.params.arguments.prompt;
  const olderAssignment = {
    type: "functionCallOutput",
    id: "initial-assignment",
    name: "create_thread",
    output: appDelegation(
      launchPrompt,
      reviewer ? "prompt" : "input",
      receiver,
    ),
  };
  if (continued) {
    const next = rig.sent.length;
    const continueWork = rig.call(receiver, "autonomy_continue", {
      generation,
      eventId: "continue-work",
      threadId: sourceThreadId,
      prompt: "Continue after review",
      ...(reviewer && { parentThreadId: parent }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    rig.ack(next);
    expect(await continueWork).toMatchObject({ outcome: "done" });
  }

  const before = rig.sent.length;
  const sending = rig.call(sourceThreadId, "autonomy_event", {
    ...input,
    ...(reviewer && { parentThreadId: parent, threadId: worker }),
    completedResult: true,
  });
  expect(rig.sent.at(before)).toMatchObject({
    method: "thread/turns/list",
    params: { threadId: sourceThreadId, limit: 1 },
  });
  const assignment = {
    type: "functionCallOutput",
    id: "assignment",
    name:
      manualOrigin || continued ? "send_message_to_thread" : "create_thread",
    output: appDelegation(
      manualOrigin
        ? "Please follow up on yesterday's work"
        : continued
          ? rig.sent[before - 1]?.params.arguments.prompt
          : launchPrompt,
      reviewer ? "prompt" : "input",
      receiver,
    ),
  };
  rig.respond(
    before,
    completedTurn(
      "inProgress",
      "result-turn",
      beforeInput ? [beforeInput] : [],
      assignment,
    ),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));

  const forwarded = rig.sent.at(before + 1);
  expect(forwarded?.params.arguments.threadId).toBe(receiver);
  const message = forwarded?.params.arguments.prompt.split("\n").at(-1) ?? "";
  const envelope = JSON.parse(message);
  expect(envelope).toMatchObject({
    threadId: parent,
    generation,
    sourceThreadId,
    eventId: input.eventId,
  });
  const eligible = !legacyRetry && !manualOrigin && beforeInput === undefined;
  expect(envelope.completedResult).toBe(eligible ? true : undefined);
  expect(
    forwarded?.params.arguments.prompt.includes("before stopping the grant"),
  ).toBe(eligible);

  const accepted = {
    threadId: parent,
    generation,
    sourceThreadId,
    eventId: input.eventId,
  };
  const settleDelivery = async () => {
    rig.ack(before + 1);
    expect(await sending).toMatchObject({
      outcome: "done",
      acknowledgement: "tool_only",
    });
    // A receipt on the send path does not touch unread state.
    expect(rig.sent).toHaveLength(before + 2);
  };

  if (!deferred) await settleDelivery();
  return {
    rig,
    accepted,
    receiver,
    before: before + 2,
    olderAssignment,
    settleDelivery,
  };
};

describe("acknowledging autonomous child completions", () => {
  test.each([
    { role: "worker", reviewer: false },
    { role: "reviewer", reviewer: true },
  ])(
    "the direct receiver acknowledges the exact terminal $role result",
    async ({ reviewer }) => {
      const { rig, accepted, receiver, before } = await setupCompletion({
        reviewer,
      });
      await outcome(
        rig.call("unrelated", "autonomy_acknowledge", accepted),
        "rejected",
      );
      const wrongSource = { ...accepted, sourceThreadId: "other-child" };
      await outcome(
        rig.call(receiver, "autonomy_acknowledge", wrongSource),
        "rejected",
      );
      expect(rig.sent).toHaveLength(before);

      const call = rig.call(receiver, "autonomy_acknowledge", accepted);
      const sourceId = accepted.sourceThreadId;
      expect(rig.sent.at(before)).toMatchObject({
        method: "thread/read",
        params: { threadId: sourceId },
      });
      rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      rig.respond(before + 1, completedTurn());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(rig.sent.at(before + 2)).toMatchObject({
        method: "thread/readState/update",
        params: {
          threadId: sourceId,
          expectedRevision: "read-revision",
          operation: { type: "read" },
        },
      });
      rig.respond(before + 2, receipt(null));
      expect(await call).toMatchObject({ outcome: "done", markedRead: true });
      rig.finish();
    },
  );

  test.each([
    {
      name: "a result after earlier owner input",
      options: { beforeInput: { type: "userMessage", id: "owner-input" } },
    },
    {
      name: "a result after another external input",
      options: {
        beforeInput: {
          type: "functionCallOutput",
          id: "second-input",
          name: "automation_update",
        },
      },
    },
    {
      name: "a normal manual message to a bound child",
      options: { manualOrigin: true },
    },
    {
      name: "an exact retry of an older bridge not-sent event",
      options: { legacyRetry: true },
    },
  ])(
    "still delivers $name without claiming it can be auto-read",
    async ({ options }) => {
      const { rig, accepted, receiver, before } =
        await setupCompletion(options);
      await outcome(
        rig.call(receiver, "autonomy_acknowledge", accepted),
        "rejected",
      );
      expect(rig.sent).toHaveLength(before);
      rig.finish();
    },
  );

  test.each([
    { active: true, end: "acknowledging after delivery" },
    { active: false, end: "refusing after stop" },
  ])("early acceptance waits before $end", async ({ active }) => {
    const { rig, accepted, receiver, before, settleDelivery } =
      await setupCompletion({ deferred: true });
    const call = rig.call(receiver, "autonomy_acknowledge", accepted);
    await Bun.sleep(30);
    expect(rig.sent).toHaveLength(before);
    if (!active) await cli(parent, "stop", { generation: accepted.generation });
    await settleDelivery();
    if (active) {
      await Bun.sleep(280);
      expect(rig.sent.at(before)?.method).toBe("thread/read");
      rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      rig.respond(before + 1, completedTurn());
      await new Promise<void>((resolve) => setImmediate(resolve));
      rig.respond(before + 2, receipt(null));
      expect(await call).toMatchObject({ outcome: "done", markedRead: true });
    } else {
      await outcome(call, "rejected");
      expect(rig.sent).toHaveLength(before);
    }

    rig.finish();
  });

  test("an already accepted result can wait for its own terminal turn", async () => {
    const { rig, accepted, receiver, before } = await setupCompletion();
    const call = rig.call(receiver, "autonomy_acknowledge", accepted);
    rig.respond(before, receipt(null));
    await new Promise<void>((resolve) => setImmediate(resolve));
    rig.respond(before + 1, completedTurn("inProgress"));
    await Bun.sleep(300);
    expect(rig.sent.at(before + 2)?.method).toBe("thread/read");

    rig.respond(before + 2, receipt({ type: "turn", turnId: "result-turn" }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    rig.respond(before + 3, completedTurn());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rig.sent.at(before + 4)?.method).toBe("thread/readState/update");
    rig.respond(before + 4, receipt(null));
    expect(await call).toMatchObject({ outcome: "done", markedRead: true });
    rig.finish();
  });

  test.each([
    { prefix: "managed" },
    { prefix: "manual" },
    { prefix: "mixed generations" },
    { prefix: "unavailable" },
  ])(
    "acknowledging a later result handles an unread suffix with $prefix history",
    async ({ prefix }) => {
      const { rig, accepted, receiver, before, olderAssignment } =
        await setupCompletion({ continued: true });
      const call = rig.call(receiver, "autonomy_acknowledge", accepted);
      rig.respond(before, receipt({ type: "turn", turnId: "older" }));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(rig.sent.at(before + 1)).toMatchObject({
        method: "thread/turns/list",
        params: { limit: 16 },
      });
      const olderInputs =
        prefix === "manual"
          ? [{ type: "userMessage", id: "owner-question" }]
          : [];
      const foreign = {
        ...olderAssignment,
        id: "foreign-assignment",
        output: olderAssignment.output.replace(
          accepted.generation,
          "another-generation",
        ),
      };
      rig.respond(before + 1, {
        data: [
          ...completedTurn().data,
          ...(prefix === "mixed generations"
            ? completedTurn("completed", "middle", [], foreign).data
            : []),
          ...(prefix === "unavailable"
            ? []
            : completedTurn("completed", "older", olderInputs, olderAssignment)
                .data),
        ],
      });
      if (prefix === "managed") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(rig.sent.at(before + 2)?.method).toBe("thread/readState/update");
        rig.respond(before + 2, receipt(null));
      }

      expect(await call).toMatchObject({
        outcome: "done",
        markedRead: prefix === "managed",
      });
      expect(rig.sent).toHaveLength(before + (prefix === "managed" ? 3 : 2));
      rig.finish();
    },
  );

  test.each([
    {
      name: "explicitly unread",
      state: receipt({ type: "threadStart" }),
      turns: completedTurn(),
    },
    {
      name: "a newer turn",
      state: receipt({ type: "turn", turnId: "result-turn" }),
      turns: completedTurn("completed", "later"),
    },
    {
      name: "owner input added to the same turn",
      state: receipt({ type: "turn", turnId: "result-turn" }),
      turns: completedTurn("completed", "result-turn", [
        { type: "userMessage", id: "owner-input" },
      ]),
    },
    {
      name: "delegated input steered into the same turn",
      state: receipt({ type: "turn", turnId: "result-turn" }),
      turns: completedTurn("completed", "result-turn", [
        { type: "agentMessage", id: "result" },
        {
          type: "functionCallOutput",
          id: "new-input",
          name: "send_message_to_thread",
        },
      ]),
    },
    {
      name: "another external input steered into the same turn",
      state: receipt({ type: "turn", turnId: "result-turn" }),
      turns: completedTurn("completed", "result-turn", [
        {
          type: "functionCallOutput",
          id: "new-input",
          name: "automation_update",
        },
      ]),
    },
    { name: "an unsupported older server", state: {}, turns: completedTurn() },
  ])("keeps unread state with $name", async ({ state, turns }) => {
    const { rig, accepted, receiver, before } = await setupCompletion();
    const call = rig.call(receiver, "autonomy_acknowledge", accepted);
    rig.respond(before, state);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const checksTurn = rig.sent.at(before + 1)?.method === "thread/turns/list";
    if (checksTurn) rig.respond(before + 1, turns);
    expect(await call).toMatchObject({ outcome: "done", markedRead: false });
    expect(rig.sent).toHaveLength(before + (checksTurn ? 2 : 1));
    rig.finish();
  });

  test("the native revision conflict never causes a retry", async () => {
    const { rig, accepted, receiver, before } = await setupCompletion();
    const call = rig.call(receiver, "autonomy_acknowledge", accepted);
    rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    rig.respond(before + 1, completedTurn());
    await new Promise<void>((resolve) => setImmediate(resolve));
    rig.reject(before + 2, "readStateConflict");
    expect(await call).toMatchObject({ outcome: "done", markedRead: false });
    expect(rig.sent).toHaveLength(before + 3);
    rig.finish();
  });

  test("stopping the grant before the native write preserves unread", async () => {
    const { rig, accepted, receiver, before } = await setupCompletion();
    const call = rig.call(receiver, "autonomy_acknowledge", accepted);
    rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await cli(parent, "stop", { generation: accepted.generation });
    rig.respond(before + 1, completedTurn());
    expect(await call).toMatchObject({ outcome: "done", markedRead: false });
    expect(rig.sent).toHaveLength(before + 2);
    rig.finish();
  });
});
