import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runHarnexus } from "../../cli/harnexus-command.ts";
import { admit, beginWrite, settle } from "../../infra/autonomy.boundary.ts";
import { attachServerRequests } from "../../infra/codex/server-requests.ts";
import { createMemoryCloudLinks } from "../../infra/testing/cloud-links.ts";
import {
  autonomousCall,
  fencedTransport,
  ordinarySend,
} from "./autonomous-calls.ts";
import { createCallGateway } from "./call-gateway.ts";
import { createDelegationWatch } from "./delegations.ts";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harnexus-autonomy-"));
  path = join(dir, "threads.json");
});
afterEach(() => {
  setSystemTime();
  rmSync(dir, { recursive: true, force: true });
});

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
  test("ordinary send initializes missing bridge history and forwards", async () => {
    const rig = wireFixture();
    const sending = rig.call(source, "send_to_ordinary_thread", {
      threadId: "manual",
      prompt: "hello",
    });
    expect(rig.sent).toHaveLength(1);
    rig.ack(0);
    expect((await sending).outcome).toBe("done");
    rig.finish();
  });

  test("ordinary send reports unknown when its forwarded request loses the answer", async () => {
    const rig = wireFixture();
    const sending = rig.call(source, "send_to_ordinary_thread", {
      threadId: "manual",
      prompt: "hello",
    });
    expect(rig.sent).toHaveLength(1);
    rig.finish();
    expect((await sending).outcome).toBe("unknown");
    expect(rig.sent).toHaveLength(1);
  });

  test("ordinary sends use bridge history and reject delegated children after stop", async () => {
    const generation = await activate();
    const rig = wireFixture();
    expect(await rig.capabilities()).toContain("send_to_ordinary_thread");
    const creating = rig.start(generation);
    await tick();
    rig.firstTurn("child");
    rig.respond(0, { structuredContent: { threadId: "child" } });
    expect(await creating).toMatchObject({ outcome: "done", bound: true });
    await cli(parent, "stop", { generation });

    const denied = await rig.call(source, "send_to_ordinary_thread", {
      threadId: "child",
      prompt: "hello",
    });
    expect(denied.outcome).toBe("not_sent");
    expect(rig.sent).toHaveLength(1);
    const allowed = rig.call(source, "send_to_ordinary_thread", {
      threadId: "manual",
      prompt: "hello",
    });
    expect(rig.sent[1]?.params).toMatchObject({
      tool: "send_message_to_thread",
      arguments: { threadId: "manual", prompt: "hello" },
    });
    rig.ack(1);
    expect((await allowed).outcome).toBe("done");
    rig.finish();
  });

  test("ordinary sends fail closed when bridge history is unreadable", async () => {
    await activate();
    chmodSync(path + ".autonomy.sqlite", 0o644);
    const rig = wireFixture();
    expect(
      (
        await rig.call(source, "send_to_ordinary_thread", {
          threadId: "manual",
          prompt: "hello",
        })
      ).outcome,
    ).toBe("not_sent");
    expect(rig.sent).toHaveLength(0);
    rig.finish();
  });

  test("ordinary send checks history at the buffered transport write", async () => {
    const generation = await activate();
    const wire = new PassThrough();
    const replies = new PassThrough();
    let bytes = "";
    wire.on("data", (chunk: Buffer) => {
      bytes += chunk.toString();
    });
    const host = attachServerRequests({
      serverInput: wire,
      serverOutput: replies,
    });
    const transport = fencedTransport(host.request);
    host.serverInput.write('{"id":1');
    const waiting = ordinarySend(path, "child", () =>
      transport(
        "mcpServer/tool/call",
        {
          tool: "send_message_to_thread",
          arguments: { threadId: "child", prompt: "hello" },
        },
        { timeoutMs: 1000 },
      ),
    );

    const rig = wireFixture();
    const creating = rig.start(generation);
    await tick();
    rig.firstTurn("child");
    host.serverInput.write("}\n");
    const answer = await waiting;
    expect(answer.isErr() && answer.error._tag).toBe("ServerRequestNotSent");
    expect(bytes).toBe('{"id":1}\n');
    rig.respond(0, { structuredContent: { threadId: "child" } });
    expect(await creating).toMatchObject({ outcome: "done", bound: true });
    rig.finish();
    replies.end();
    host.serverInput.end();
  });

  test("origin preserves observed delegation across stop and restart", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const creation = rig.start(generation);
    await tick();
    rig.firstTurn("child");

    expect(await cli(source, "origin", {}, "child")).toEqual({
      code: 0,
      body: { threadId: "child", delegated: true },
    });
    expect((await cli(source, "origin", {}, source)).body).toEqual({
      threadId: source,
      delegated: false,
    });
    rig.respond(0, { structuredContent: { threadId: "child" } });
    expect(await creation).toMatchObject({ outcome: "done", bound: true });
    await cli(parent, "stop", { generation });
    expect((await cli(source, "origin", {}, "child")).body.delegated).toBe(
      true,
    );
    await cli(parent, "start", { ...settings, previousGeneration: generation });
    expect((await cli(source, "origin", {}, "child")).body.delegated).toBe(
      true,
    );
    rig.finish();
  });

  test("origin treats an uninitialized store as unregistered without creating it", async () => {
    expect(await cli(source, "origin", {}, "child")).toEqual({
      code: 0,
      body: { threadId: "child", delegated: false },
    });
    expect(existsSync(path + ".autonomy.sqlite")).toBe(false);
  });

  test("origin rejects a corrupt store instead of treating it as unregistered", async () => {
    writeFileSync(path + ".autonomy.sqlite", "not a database", { mode: 0o600 });
    expect((await cli(source, "origin", {}, "child")).code).not.toBe(0);
  });

  test("origin rejects a dangling store symlink instead of treating it as unregistered", async () => {
    symlinkSync(join(dir, "missing"), path + ".autonomy.sqlite");
    expect((await cli(source, "origin", {}, "child")).code).not.toBe(0);
  });

  test("origin rejects a store symlink even if its target exists", async () => {
    await activate();
    expect((await cli(source, "origin", {}, "child")).body.delegated).toBe(
      false,
    );
    const target = join(dir, "database");
    renameSync(path + ".autonomy.sqlite", target);
    symlinkSync(target, path + ".autonomy.sqlite");
    expect((await cli(source, "origin", {}, "child")).code).not.toBe(0);
  });

  test("origin rejects an unsafe store instead of treating it as unregistered", async () => {
    await activate();
    chmodSync(path + ".autonomy.sqlite", 0o644);
    expect((await cli(source, "origin", {}, "child")).code).not.toBe(0);
  });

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

  test("internal event admission forwards only the exact bound event and records a tool-only acknowledgement", async () => {
    const generation = await activate();
    const destination = "other-parent";
    const otherGrant = await cli(destination, "start", settings);
    const input = event(generation);
    const rig = wireFixture();

    expect(await rig.capabilities()).toContain("autonomy_send");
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
    expect((await cli(source, "origin", {}, child)).body).toEqual({
      threadId: child,
      delegated: true,
    });
    await outcome(rig.report(child, generation), "rejected");
    await outcome(rig.report(child, next), "rejected");
    rig.respond(0, { structuredContent: { threadId: child } });
    expect(await creating).toMatchObject({ outcome: "done", bound: false });
    expect((await cli(source, "origin", {}, child)).body.delegated).toBe(true);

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
  const publicCall = async (caller: string, tool: string, args: object) =>
    JSON.parse(
      await gateway.handle(
        JSON.stringify({ version: 1, threadId: caller, tool, arguments: args }),
      ),
    );
  // Exercise legacy admission internally for observer and stored-receipt invariants.
  const call = (caller: string, tool: string, args: object) =>
    tool === "autonomy_event" || tool === "autonomy_continue"
      ? autonomousCall(
          path,
          tool === "autonomy_event" ? "event" : "continue",
          caller,
          args as Record<string, unknown>,
          (action, input) => publicCall(caller, action, input),
        )
      : publicCall(caller, tool, args);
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

  const turn = (
    threadId: string,
    method: string,
    id: string,
    status = "completed",
  ) => gateway.turnChanged(method, { threadId, turn: { id, status } });

  const queryCapabilities = async () =>
    JSON.parse(
      await gateway.handle(
        JSON.stringify({ version: 1, query: "capabilities" }),
      ),
    );
  const capabilities = async () => (await queryCapabilities()).operations;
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
    publicCall,
    turn,
    respond,
    reject,
    finish,
    capabilities,
    queryCapabilities,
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

describe("Desk responses", () => {
  const snapshot = (generation: string, revision = "v1") => ({
    generation,
    taskId: "task",
    workerThreadId: parent,
    revision,
    reportRevision: 1,
    expiresAt: "2099-01-01T00:00:00Z",
    questions: [
      {
        id: "method",
        text: "Which method?",
        options: ["A", "B"],
        expiresAt: "2099-01-01T00:00:00Z",
      },
    ],
  });
  const answer = (generation: string, eventId = "answer-1") => ({
    deskProtocol: 1,
    parentThreadId: parent,
    generation,
    taskId: "task",
    workerThreadId: parent,
    revision: "v1",
    eventId,
    response: { kind: "answer", questionId: "method", option: "A" },
  });
  const reportQuestions = [
    {
      id: "method",
      recipient: "person",
      kind: "decision",
      text: "Which method?",
      options: [{ text: "A", recommended: true }, { text: "B" }],
    },
  ];
  const activateDesk = async () => {
    const generation = await activate();
    expect(
      (
        await cli(parent, "report-write", {
          parentThreadId: parent,
          generation,
          taskId: "task",
          eventId: "report",
          expectedRevision: 0,
          workerThreadId: null,
          payload: { selfReport: { questions: reportQuestions } },
        })
      ).code,
    ).toBe(0);
    return generation;
  };

  test.each([
    { name: "missing self report", selfReport: undefined },
    { name: "malformed self report", selfReport: "invalid" },
  ])("rejects top-level questions with $name", async ({ selfReport }) => {
    const generation = await activate();
    const payload = {
      questions: reportQuestions,
      ...(selfReport === undefined ? {} : { selfReport }),
    };
    expect(
      (
        await cli(parent, "report-write", {
          parentThreadId: parent,
          generation,
          taskId: "task",
          eventId: "report",
          expectedRevision: 0,
          workerThreadId: null,
          payload,
        })
      ).code,
    ).toBe(0);
    expect(
      (await cli(parent, "desk-register", snapshot(generation))).code,
    ).not.toBe(0);
  });

  test("delivers one registered answer only to its parent and keeps its receipt", async () => {
    const generation = await activateDesk();
    expect(
      (await cli(parent, "desk-register", snapshot(generation))).code,
    ).toBe(0);
    const rig = wireFixture();
    const request = answer(generation);
    const sending = rig.call("arbitrary-caller", "autonomy_desk", request);
    expect(rig.sent).toHaveLength(1);
    expect(rig.sent[0]?.params).toMatchObject({
      threadId: parent,
      tool: "send_message_to_thread",
      arguments: { threadId: parent },
    });
    expect(rig.sent[0]?.params.arguments.prompt).toContain(
      "not owner authorization",
    );
    expect(
      (
        await rig.call("arbitrary-caller", "autonomy_desk", {
          ...request,
          eventId: "another",
        })
      ).outcome,
    ).toBe("rejected");
    rig.ack(0);
    expect((await sending).outcome).toBe("done");
    expect(
      (await rig.call("arbitrary-caller", "autonomy_desk", request)).outcome,
    ).toBe("rejected");
    expect(
      (
        await cli(parent, "desk-status", {
          parentThreadId: parent,
          generation,
          eventId: request.eventId,
        })
      ).body,
    ).toMatchObject({ outcome: "done", questionId: "method" });
    expect(rig.sent).toHaveLength(1);
    rig.finish();
  });

  test("rejects unregistered, stale, expired and out-of-choice answers", async () => {
    const generation = await activateDesk();
    expect(
      (await cli(parent, "desk-register", snapshot(generation))).code,
    ).toBe(0);
    const request = answer(generation);
    const denied = [
      { ...request, parentThreadId: "other" },
      { ...request, generation: "old" },
      { ...request, taskId: "other" },
      { ...request, workerThreadId: "other" },
      { ...request, revision: "old" },
      {
        ...request,
        response: { kind: "answer", questionId: "other", option: "A" },
      },
      {
        ...request,
        response: { kind: "answer", questionId: "method", option: "C" },
      },
    ];
    for (const input of denied)
      expect(admit(path, "desk", "caller", input)).toHaveProperty(
        "outcome",
        "rejected",
      );
    const expired = {
      ...snapshot(generation, "v2"),
      questions: [
        {
          ...snapshot(generation).questions[0],
          expiresAt: "2000-01-01T00:00:00Z",
        },
      ],
    };
    expect((await cli(parent, "desk-register", expired)).code).not.toBe(0);
    expect(
      (await cli("other", "desk-register", snapshot(generation))).code,
    ).not.toBe(0);
    expect(
      (
        await cli(parent, "desk-register", {
          ...snapshot(generation),
          workerThreadId: "other",
        })
      ).code,
    ).not.toBe(0);
  });

  test("requires the Desk protocol in the actual transport request", async () => {
    const generation = await activateDesk();
    expect(
      (await cli(parent, "desk-register", snapshot(generation))).code,
    ).toBe(0);
    const { deskProtocol: _deskProtocol, ...oldRequest } = answer(generation);
    expect(admit(path, "desk", "caller", oldRequest)).toHaveProperty(
      "outcome",
      "invalid",
    );
    expect(
      admit(path, "desk", "caller", { ...oldRequest, deskProtocol: 0 }),
    ).toHaveProperty("outcome", "invalid");
    expect(admit(path, "desk", "caller", answer(generation))).toHaveProperty(
      "value",
    );
  });

  test("fences a queued write when the task revision changes or the grant stops", async () => {
    const generation = await activateDesk();
    await cli(parent, "desk-register", snapshot(generation));
    const admission = admit(path, "desk", "caller", answer(generation));
    if (!("value" in admission)) return expect.unreachable("not admitted");
    await cli(parent, "desk-register", snapshot(generation, "v2"));
    expect(beginWrite(path, admission.value, () => "sent")).toHaveProperty(
      "outcome",
      "rejected",
    );
    expect(
      (await cli(parent, "desk-register", snapshot(generation))).code,
    ).not.toBe(0);
    const next = admit(path, "desk", "caller", {
      ...answer(generation, "consult"),
      revision: "v2",
      response: { kind: "consultation", text: "More context" },
    });
    if (!("value" in next)) return expect.unreachable("not admitted");
    await cli(parent, "stop", { generation });
    expect(beginWrite(path, next.value, () => "sent")).toHaveProperty(
      "outcome",
      "rejected",
    );
  });

  test("accepts a confirmed child's questions and invalidates them after an update", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const creating = rig.start(generation);
    await tick();
    rig.firstTurn("child");
    rig.respond(0, { structuredContent: { threadId: "child" } });
    expect(await creating).toMatchObject({ outcome: "done", bound: true });
    expect(
      (
        await cli(parent, "report-write", {
          parentThreadId: parent,
          generation,
          taskId: "task",
          eventId: "report",
          expectedRevision: 0,
          workerThreadId: "child",
          payload: {},
        })
      ).code,
    ).toBe(0);
    expect(
      (
        await cli("child", "report-write", {
          parentThreadId: parent,
          generation,
          taskId: "task",
          eventId: "worker-report",
          expectedRevision: 1,
          workerThreadId: "child",
          payload: { questions: reportQuestions },
        })
      ).code,
    ).toBe(0);
    expect(
      (
        await cli(parent, "desk-register", {
          ...snapshot(generation),
          workerThreadId: "child",
          reportRevision: 2,
        })
      ).code,
    ).toBe(0);
    const oldAnswer = { ...answer(generation), workerThreadId: "child" };
    const admitted = admit(path, "desk", "caller", oldAnswer);
    if (!("value" in admitted)) return expect.unreachable("not admitted");
    expect(
      (
        await cli("child", "report-write", {
          parentThreadId: parent,
          generation,
          taskId: "task",
          eventId: "worker-report-2",
          expectedRevision: 2,
          workerThreadId: "child",
          payload: { questions: reportQuestions },
        })
      ).code,
    ).toBe(0);
    expect(beginWrite(path, admitted.value, () => "sent")).toHaveProperty(
      "outcome",
      "rejected",
    );
    expect(
      admit(path, "desk", "caller", { ...oldAnswer, eventId: "new" }),
    ).toHaveProperty("outcome", "rejected");
    rig.finish();
  });

  test("fences an answer after its deadline even when already admitted", async () => {
    const generation = await activateDesk();
    const expiry = new Date(Date.now() + 60_000);
    const task = snapshot(generation);
    task.questions[0]!.expiresAt = expiry.toISOString();
    await cli(parent, "desk-register", task);
    const admission = admit(path, "desk", "caller", answer(generation));
    if (!("value" in admission)) return expect.unreachable("not admitted");
    try {
      setSystemTime(new Date(expiry.getTime() + 1));
      expect(beginWrite(path, admission.value, () => "sent")).toHaveProperty(
        "outcome",
        "rejected",
      );
    } finally {
      setSystemTime();
    }
  });

  test("only the identical operation can retry a confirmed not-sent delivery", async () => {
    const generation = await activateDesk();
    await cli(parent, "desk-register", snapshot(generation));
    const request = answer(generation);
    const first = admit(path, "desk", "caller", request);
    if (!("value" in first)) return expect.unreachable("not admitted");
    expect(settle(path, first.value, "not_sent")).toHaveProperty("value");
    expect(
      admit(path, "desk", "caller", { ...request, eventId: "new" }),
    ).toHaveProperty("outcome", "rejected");
    expect(
      admit(path, "desk", "caller", {
        ...request,
        response: { ...request.response, option: "B" },
      }),
    ).toHaveProperty("outcome", "rejected");
    const retry = admit(path, "desk", "caller", request);
    if (!("value" in retry)) return expect.unreachable("retry refused");
    expect(settle(path, retry.value, "unknown")).toHaveProperty("value");
    expect(admit(path, "desk", "caller", request)).toHaveProperty(
      "outcome",
      "unknown",
    );
    expect(
      (
        await cli(parent, "desk-status", {
          parentThreadId: parent,
          generation,
          eventId: request.eventId,
        })
      ).body.outcome,
    ).toBe("unknown");
  });

  test("desk-get exposes consumed questions and becomes stale after a report update", async () => {
    const generation = await activateDesk();
    const key = { parentThreadId: parent, generation, taskId: "task" };
    expect((await cli(parent, "desk-get", key)).body).toEqual({
      status: "unregistered",
    });
    expect(
      (await cli(parent, "desk-register", snapshot(generation))).code,
    ).toBe(0);
    expect((await cli(parent, "desk-get", key)).body).toMatchObject({
      status: "registered",
      reportRevision: 1,
      questions: [{ id: "method", consumed: false }],
    });
    const admission = admit(path, "desk", "caller", answer(generation));
    expect(admission).toHaveProperty("value");
    expect(
      (await cli(parent, "desk-get", key)).body.questions[0].consumed,
    ).toBe(true);
    expect(
      (
        await cli(parent, "report-write", {
          parentThreadId: parent,
          generation,
          taskId: "task",
          eventId: "report-2",
          expectedRevision: 1,
          workerThreadId: null,
          payload: { selfReport: { questions: reportQuestions } },
        })
      ).code,
    ).toBe(0);
    expect((await cli(parent, "desk-get", key)).body).toEqual({
      status: "stale",
    });
    if (!("value" in admission)) return expect.unreachable("not admitted");
    expect(beginWrite(path, admission.value, () => "sent")).toHaveProperty(
      "outcome",
      "rejected",
    );
    expect(
      (
        await cli(parent, "desk-register", {
          ...snapshot(generation, "v2"),
          reportRevision: 2,
        })
      ).code,
    ).toBe(0);
    expect(
      (await cli(parent, "desk-get", key)).body.questions[0].consumed,
    ).toBe(true);
    await cli(parent, "stop", { generation });
    expect((await cli(parent, "desk-get", key)).body).toEqual({
      status: "stopped",
    });
  });
});

describe("autonomous work reports", () => {
  test("keeps the normal parent and reports across gateway restart and stop", async () => {
    const generation = String(
      (await cli(parent, "start", settings)).body.generation,
    );
    const db = new Database(path + ".autonomy.sqlite");
    db.run(
      "CREATE TABLE reservation_records (id TEXT PRIMARY KEY, record TEXT)",
    );
    db.run("INSERT INTO reservation_records VALUES (?, ?)", [
      "old",
      "preserved",
    ]);
    db.close();

    const rig = wireFixture();
    const creating = rig.start(generation);
    await tick();
    rig.firstTurn("child");
    rig.respond(0, { structuredContent: { threadId: "child" } });
    expect(await creating).toMatchObject({ outcome: "done", bound: true });
    const report = {
      parentThreadId: parent,
      generation,
      taskId: "task",
      eventId: "assignment",
      expectedRevision: 0,
      workerThreadId: "child",
      payload: { goal: "draft" },
    };
    expect((await cli(parent, "report-write", report)).body.revision).toBe(1);
    expect(
      (
        await cli("child", "report-write", {
          ...report,
          eventId: "progress",
          expectedRevision: 1,
          payload: { progress: "done" },
        })
      ).body.revision,
    ).toBe(2);
    const sending = rig.call("child", "autonomy_send", {
      threadId: parent,
      prompt: "work complete",
    });
    await tick();
    expect(rig.sent[1]?.params).toMatchObject({
      tool: "send_message_to_thread",
      arguments: {
        threadId: parent,
        prompt: expect.stringContaining("work complete"),
      },
    });
    rig.ack(1);
    await outcome(sending, "done");
    rig.finish();

    const reopened = wireFixture();
    expect((await cli(parent, "status")).body).toMatchObject({
      active: true,
      generation,
    });
    const afterRestart = reopened.call("child", "autonomy_send", {
      threadId: parent,
      prompt: "progress after restart",
    });
    await tick();
    expect(reopened.sent[0]?.params.arguments.threadId).toBe(parent);
    reopened.ack(0);
    await outcome(afterRestart, "done");
    const beforeStop = (
      await cli(parent, "report-list", { parentThreadId: parent, generation })
    ).body.records;
    expect(beforeStop).toMatchObject([
      { taskId: "task", workerPayload: { progress: "done" } },
    ]);
    await cli(parent, "stop", { generation });
    expect(
      (await cli(parent, "report-list", { parentThreadId: parent, generation }))
        .body.records,
    ).toEqual(beforeStop);
    const saved = new Database(path + ".autonomy.sqlite", { readonly: true });
    expect(
      saved
        .query("SELECT record FROM reservation_records WHERE id = ?")
        .get("old"),
    ).toEqual({ record: "preserved" });
    saved.close();
    reopened.finish();
  });

  test("advertises the local report protocol without a bridge or stdin", async () => {
    const result = await runHarnexus(["autonomy", "report-capabilities"], {
      env: { HARNEXUS_CALL_SOCKET: "off" },
      cwd: dir,
      readStdin: async () => "not JSON",
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ reportProtocol: 1 });
  });

  test("requires a confirmed direct delegation and keeps each author's payload", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const creating = rig.start(generation);
    await tick();
    rig.firstTurn("child");
    const input = {
      parentThreadId: parent,
      generation,
      taskId: "task",
      eventId: "one",
      expectedRevision: 0,
      workerThreadId: "child",
      payload: { goal: "draft" },
    };
    expect((await cli(parent, "report-write", input)).code).not.toBe(0);
    rig.respond(0, { structuredContent: { threadId: "child" } });
    expect((await creating).outcome).toBe("done");
    expect((await cli("child", "report-write", input)).code).not.toBe(0);
    const first = await cli(parent, "report-write", input);
    expect(first.body).toEqual({ revision: 1, updatedAt: expect.any(String) });
    expect((await cli(parent, "report-write", input)).body).toEqual(first.body);
    expect(
      (
        await cli(parent, "report-write", {
          ...input,
          payload: { goal: "merge" },
        })
      ).code,
    ).not.toBe(0);
    expect(
      (
        await cli("other", "report-write", {
          ...input,
          eventId: "other",
          expectedRevision: 1,
        })
      ).code,
    ).not.toBe(0);
    expect(
      (
        await cli("child", "report-write", {
          ...input,
          eventId: "worker",
          expectedRevision: 1,
          payload: { progress: "done" },
        })
      ).body.revision,
    ).toBe(2);
    expect(
      (
        await cli(parent, "report-write", {
          ...input,
          eventId: "stale",
          expectedRevision: 1,
        })
      ).code,
    ).not.toBe(0);
    expect(
      (
        await cli(parent, "report-write", {
          ...input,
          eventId: "reassign",
          expectedRevision: 2,
          workerThreadId: null,
        })
      ).code,
    ).not.toBe(0);
    expect(
      (await cli(parent, "report-list", { parentThreadId: parent, generation }))
        .body.records,
    ).toEqual([
      {
        taskId: "task",
        workerThreadId: "child",
        revision: 2,
        updatedAt: expect.any(String),
        parentPayload: { goal: "draft" },
        workerPayload: { progress: "done" },
      },
    ]);
    rig.finish();
  });

  test("isolates generations, refuses writes after stop, and preserves retries", async () => {
    const generation = await activate();
    const input = {
      parentThreadId: parent,
      generation,
      taskId: "solo",
      eventId: "save",
      expectedRevision: 0,
      workerThreadId: null,
      payload: { evidence: [1, 2] },
    };
    const first = await cli(parent, "report-write", input);
    expect(first.body.revision).toBe(1);
    expect(
      (
        await cli(parent, "report-write", {
          ...input,
          eventId: "large",
          payload: { text: "a".repeat(64000) },
        })
      ).body.outcome,
    ).toBe("invalid");
    expect(
      (
        await cli(parent, "report-write", {
          ...input,
          eventId: "spoof",
          callerThreadId: parent,
        })
      ).body.outcome,
    ).toBe("invalid");
    await cli(parent, "stop", { generation });
    expect((await cli(parent, "report-write", input)).code).not.toBe(0);
    expect(
      (await cli(parent, "report-list", { parentThreadId: parent, generation }))
        .body.records,
    ).toHaveLength(1);
    const next = String(
      (
        await cli(parent, "start", {
          ...settings,
          previousGeneration: generation,
        })
      ).body.generation,
    );
    expect(
      (await cli(parent, "report-write", { ...input, eventId: "stale" })).code,
    ).not.toBe(0);
    expect(
      (
        await cli(parent, "report-list", {
          parentThreadId: parent,
          generation: next,
        })
      ).body.records,
    ).toEqual([]);
    expect(
      (await cli(parent, "report-write", { ...input, generation: next })).body
        .revision,
    ).toBe(1);
  });

  test("preserves special JSON keys and refuses a changed retry", async () => {
    const generation = await activate();
    const raw = (value: number) =>
      `{"parentThreadId":"parent","generation":"${generation}","taskId":"special","eventId":"special-write","expectedRevision":0,"workerThreadId":null,"payload":{"__proto__":${value},"nested":{"__proto__":3}}}`;
    const write = async (value: number) =>
      runHarnexus(["autonomy", "report-write"], {
        env: { HARNEXUS_STATE_PATH: path, CODEX_THREAD_ID: parent },
        cwd: dir,
        readStdin: async () => raw(value),
      });
    const first = await write(1);
    expect(first.code).toBe(0);
    expect((await write(1)).stdout).toBe(first.stdout);
    expect((await write(2)).code).not.toBe(0);
    const records = (
      await cli(parent, "report-list", { parentThreadId: parent, generation })
    ).body.records;
    expect(JSON.stringify(records[0].parentPayload)).toBe(
      '{"__proto__":1,"nested":{"__proto__":3}}',
    );
  });

  test("keeps the content timestamp on a new unchanged write", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const creating = rig.start(generation);
    await tick();
    rig.firstTurn("child");
    rig.respond(0, { structuredContent: { threadId: "child" } });
    expect((await creating).outcome).toBe("done");
    const input = {
      parentThreadId: parent,
      generation,
      taskId: "clock",
      eventId: "initial",
      expectedRevision: 0,
      workerThreadId: "child",
      payload: { a: 1, b: 2 },
    };
    setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const first = await cli(parent, "report-write", input);
    expect(first.body).toEqual({
      revision: 1,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
    const reordered = {
      ...input,
      eventId: "reordered",
      expectedRevision: 1,
      payload: { b: 2, a: 1 },
    };
    const unchanged = await cli(parent, "report-write", reordered);
    expect(unchanged.body).toEqual({
      revision: 2,
      updatedAt: first.body.updatedAt,
    });
    const changed = await cli("child", "report-write", {
      ...input,
      eventId: "child-change",
      expectedRevision: 2,
      payload: { progress: 1 },
    });
    expect(changed.body).toEqual({
      revision: 3,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    setSystemTime(new Date("2026-01-03T00:00:00.000Z"));
    const afterChild = await cli(parent, "report-write", {
      ...reordered,
      eventId: "after-child",
      expectedRevision: 3,
    });
    expect(afterChild.body).toEqual({
      revision: 4,
      updatedAt: changed.body.updatedAt,
    });
    expect((await cli(parent, "report-write", reordered)).body).toEqual(
      unchanged.body,
    );
    expect(
      (await cli(parent, "report-write", { ...reordered, eventId: "stale" }))
        .code,
    ).not.toBe(0);
    const records = (
      await cli(parent, "report-list", { parentThreadId: parent, generation })
    ).body.records;
    expect(records[0]).toMatchObject({
      revision: 4,
      updatedAt: changed.body.updatedAt,
      parentPayload: { a: 1, b: 2 },
      workerPayload: { progress: 1 },
    });
    rig.finish();
  });

  test("serializes competing processes and stop with report writes", async () => {
    const generation = await activate();
    const input = {
      parentThreadId: parent,
      generation,
      taskId: "race",
      eventId: "initial",
      expectedRevision: 0,
      workerThreadId: null,
      payload: { step: 0 },
    };
    expect((await cli(parent, "report-write", input)).code).toBe(0);
    const run = async (op: string, body: object) => {
      const process = Bun.spawn({
        cmd: [
          Bun.which("bun")!,
          join(import.meta.dir, "../../cli/harnexus.ts"),
          "autonomy",
          op,
        ],
        env: { ...Bun.env, HARNEXUS_STATE_PATH: path, CODEX_THREAD_ID: parent },
        stdin: new Blob([JSON.stringify(body)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(process.stdout).text();
      return { code: await process.exited, body: JSON.parse(output) };
    };

    const competing = await Promise.all([
      run("report-write", { ...input, eventId: "a", expectedRevision: 1 }),
      run("report-write", { ...input, eventId: "b", expectedRevision: 1 }),
    ]);
    expect(competing.filter((result) => result.code === 0)).toHaveLength(1);
    const [write, stopped] = await Promise.all([
      run("report-write", { ...input, eventId: "final", expectedRevision: 2 }),
      run("stop", { generation }),
    ]);
    expect(stopped.code).toBe(0);
    const records = (
      await cli(parent, "report-list", { parentThreadId: parent, generation })
    ).body.records;
    expect(records[0].revision).toBe(write.code === 0 ? 3 : 2);
    expect(
      (
        await cli(parent, "report-write", {
          ...input,
          eventId: "after",
          expectedRevision: records[0].revision,
        })
      ).code,
    ).not.toBe(0);
  });
});

describe("autonomy recovery", () => {
  test("an autonomy-enabled bridge advertises review protocol support", async () => {
    const rig = wireFixture();
    expect(await rig.queryCapabilities()).toMatchObject({ reviewProtocol: 1 });
    rig.finish();
  });

  test("a new round binds a continuation to its intended reviewer", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const worker = "created-worker";
    const workerCreation = rig.start(generation);
    await tick();
    rig.firstTurn(worker);
    rig.respond(0, { structuredContent: { threadId: worker } });
    await workerCreation;
    for (const [index, reviewer] of ["reviewer-a", "reviewer-b"].entries()) {
      const creation = rig.call(worker, "autonomy_delegate", {
        ...delegation(generation, `create-${index}`),
        parentThreadId: parent,
      });
      await tick();
      rig.firstTurn(reviewer, undefined, false, worker, index + 1);
      rig.respond(index + 1, { structuredContent: { threadId: reviewer } });
      await creation;
    }

    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const key = {
      parentThreadId: parent,
      generation,
      eventId: "round-2-result",
    };
    expect(
      (
        await cli(worker, "review-register", {
          ...key,
          workerThreadId: worker,
          taskId: "AU-H1",
          base,
          head,
          requestEventId: "round-2-request",
        })
      ).body,
    ).toEqual({ registered: true });
    const report = {
      ...key,
      threadId: worker,
      prompt: "result",
      review: {
        base,
        head,
        verdict: "changes",
        findingIds: ["f1"],
        evidence: "diff",
      },
    };
    const continuation = rig.call(worker, "autonomy_continue", {
      parentThreadId: parent,
      generation,
      eventId: "round-2-request",
      threadId: "reviewer-a",
      prompt: "review again",
    });
    await settled();
    await outcome(rig.call("reviewer-b", "autonomy_event", report), "rejected");
    rig.ack(3);
    await outcome(continuation, "done");
    const reporting = rig.call("reviewer-a", "autonomy_event", report);
    await settled();
    rig.ack(4);
    await outcome(reporting, "done");
    expect((await cli(worker, "review-status", key)).body).toMatchObject({
      reviewerThreadId: "reviewer-a",
      verdict: "changes",
      findingIds: ["f1"],
      deliveryOutcome: "done",
    });
    rig.finish();
  });

  test("structured review binds the request to the actual reviewer and survives delivery uncertainty and history truncation", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const worker = "created-worker";
    const reviewer = "reviewer";
    const workerCreation = rig.start(generation);
    await tick();
    rig.firstTurn(worker);
    rig.respond(0, { structuredContent: { threadId: worker } });
    await workerCreation;

    const key = { parentThreadId: parent, generation, eventId: "result-1" };
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    const request = {
      ...key,
      workerThreadId: worker,
      taskId: "AU-H1",
      base,
      head,
      requestEventId: "request-1",
    };
    expect((await cli(source, "review-register", request)).code).not.toBe(0);
    expect((await cli(worker, "review-register", request)).body).toEqual({
      registered: true,
    });
    expect((await cli(worker, "review-register", request)).body).toEqual({
      registered: true,
    });
    expect(
      (await cli(worker, "review-register", { ...request, head: base })).code,
    ).not.toBe(0);
    expect((await cli(worker, "review-status", key)).body.verdict).toBe(
      "not_recorded",
    );

    const report = {
      ...key,
      threadId: worker,
      prompt: "review result",
      review: {
        base,
        head,
        verdict: "lgtm",
        findingIds: [],
        evidence: "fixed diff",
      },
    };
    await outcome(rig.call(reviewer, "autonomy_event", report), "rejected");
    const creation = rig.call(worker, "autonomy_delegate", {
      ...delegation(generation, "request-1"),
      parentThreadId: parent,
    });
    await tick();
    rig.firstTurn(reviewer, undefined, false, worker, 1);
    await outcome(
      rig.call(reviewer, "autonomy_event", { ...report, review: undefined }),
      "rejected",
    );
    await outcome(
      rig.call(reviewer, "autonomy_event", {
        ...report,
        review: { ...report.review, head: base },
      }),
      "rejected",
    );
    await outcome(rig.call(reviewer, "autonomy_event", report), "not_sent");
    expect((await cli(worker, "review-status", key)).body).toMatchObject({
      verdict: "not_recorded",
      deliveryOutcome: null,
    });
    rig.respond(1, { structuredContent: { threadId: reviewer } });
    await creation;
    const reporting = rig.call(reviewer, "autonomy_event", report);
    await settled();
    const recorded = (await cli(worker, "review-status", key)).body;
    expect(recorded).toMatchObject({
      ...key,
      workerThreadId: worker,
      reviewerThreadId: reviewer,
      taskId: "AU-H1",
      requestEventId: "request-1",
      ...report.review,
      deliveryOutcome: "pending",
    });
    expect(typeof recorded.at).toBe("number");
    rig.finish();
    await outcome(reporting, "unknown");
    expect((await cli(worker, "review-status", key)).body.deliveryOutcome).toBe(
      "unknown",
    );
    expect(admit(path, "event", reviewer, report)).toMatchObject({
      outcome: "unknown",
    });
    expect(
      admit(path, "event", reviewer, { ...report, prompt: "changed" }),
    ).toMatchObject({ outcome: "rejected" });

    for (let i = 0; i < 205; i++) {
      const admission = admit(
        path,
        "event",
        worker,
        event(generation, `later-${i}`),
      );
      expect("value" in admission).toBe(true);
      if ("value" in admission) settle(path, admission.value, "done");
    }

    expect((await cli(parent, "history")).body).toHaveLength(200);
    expect((await cli(worker, "review-status", key)).body).toMatchObject({
      reviewerThreadId: reviewer,
      verdict: "lgtm",
    });
    const callerless = await runHarnexus(["autonomy", "review-status"], {
      env: { HARNEXUS_STATE_PATH: path },
      cwd: dir,
      readStdin: async () => JSON.stringify(key),
    });
    expect(callerless.code).toBe(0);
    expect(JSON.parse(callerless.stdout).verdict).toBe("lgtm");
    await cli(parent, "stop", { generation });
    expect((await cli(worker, "review-status", key)).body.verdict).toBe("lgtm");
    expect(admit(path, "event", reviewer, report)).toMatchObject({
      outcome: "rejected",
    });
  });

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
    await settled();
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
    await settled();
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
    await settled();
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
    await settled();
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
    await settled();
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

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

test("autonomy send resolves delegated directions, review rounds, and stale generations", async () => {
  const generation = await activate();
  const rig = wireFixture();
  expect(await rig.capabilities()).not.toContain("autonomy_event");
  expect(await rig.capabilities()).not.toContain("autonomy_continue");
  await outcome(rig.publicCall(parent, "autonomy_event", {}), "invalid");
  const worker = "send-worker";
  const reviewer = "send-reviewer";
  const creating = rig.start(generation);
  await tick();
  rig.firstTurn(worker);
  rig.respond(0, { structuredContent: { threadId: worker } });
  expect(await creating).toMatchObject({ outcome: "done" });

  const base = "a".repeat(40);
  const head = "b".repeat(40);
  expect(
    (
      await cli(worker, "review-register", {
        parentThreadId: parent,
        generation,
        eventId: "return-1",
        workerThreadId: worker,
        taskId: "send",
        base,
        head,
        requestEventId: "review-1",
      })
    ).code,
  ).toBe(0);
  const reviewCreation = rig.call(worker, "autonomy_delegate", {
    ...delegation(generation, "review-1"),
    parentThreadId: parent,
  });
  await tick();
  rig.firstTurn(reviewer, undefined, false, worker, 1);
  rig.respond(1, { structuredContent: { threadId: reviewer } });
  expect(await reviewCreation).toMatchObject({ outcome: "done" });

  const review = {
    base,
    head,
    verdict: "lgtm",
    findingIds: [],
    evidence: "reviewed",
  };
  const report = {
    threadId: worker,
    prompt: "review complete",
    reviewId: "return-1",
    review,
  };
  await outcome(rig.call("impostor", "autonomy_send", report), "rejected");
  await outcome(
    rig.call(reviewer, "autonomy_send", { ...report, reviewId: "wrong" }),
    "rejected",
  );
  await outcome(
    rig.call(reviewer, "autonomy_send", {
      threadId: worker,
      prompt: "unregistered",
    }),
    "rejected",
  );
  const sentReview = rig.call(reviewer, "autonomy_send", report);
  await settled();
  rig.ack(2);
  await outcome(sentReview, "done");
  await outcome(rig.call(reviewer, "autonomy_send", report), "rejected");
  expect(
    (
      await cli(worker, "review-status", {
        parentThreadId: parent,
        generation,
        eventId: "return-1",
      })
    ).body,
  ).toMatchObject({ verdict: "lgtm", reviewerThreadId: reviewer });

  expect(
    (
      await cli(worker, "review-register", {
        parentThreadId: parent,
        generation,
        eventId: "return-2",
        workerThreadId: worker,
        taskId: "send",
        base,
        head,
        requestEventId: "review-2",
      })
    ).code,
  ).toBe(0);
  const followup = {
    threadId: reviewer,
    prompt: "review again",
    generation,
    eventId: "review-2",
    model: "claude-opus-5-5",
    thinking: "medium",
  };
  await outcome(
    rig.call(worker, "autonomy_send", { ...followup, eventId: "unregistered" }),
    "rejected",
  );
  const sendingFollowup = rig.call(worker, "autonomy_send", followup);
  await settled();
  rig.ack(3);
  await outcome(sendingFollowup, "done");
  const second = rig.call(reviewer, "autonomy_send", {
    ...report,
    reviewId: "return-2",
  });
  await settled();
  rig.ack(4);
  await outcome(second, "done");
  expect(
    (
      await cli(worker, "review-status", {
        parentThreadId: parent,
        generation,
        eventId: "return-2",
      })
    ).body,
  ).toMatchObject({ verdict: "lgtm", requestEventId: "review-2" });

  const message = { threadId: parent, prompt: "worker complete" };
  const sentMessage = rig.call(worker, "autonomy_send", message);
  await settled();
  rig.ack(5);
  await outcome(sentMessage, "done");
  await outcome(rig.call(worker, "autonomy_send", message), "rejected");
  await outcome(
    rig.call(worker, "autonomy_send", { ...message, generation }),
    "invalid",
  );
  await restart(generation);
  await outcome(
    rig.call(worker, "autonomy_send", { ...message, prompt: "after restart" }),
    "rejected",
  );
  rig.finish();
});
