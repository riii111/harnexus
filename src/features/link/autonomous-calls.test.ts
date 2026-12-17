import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { admit } from "../../infra/autonomy.boundary.ts";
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
const sidebar = (id: string, isUnread: boolean) => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({
        threads: [
          { id, isUnread, hostId: "local", kind: "codex", status: "idle" },
        ],
      }),
    },
  ],
});

const wireFixture = (initialUnread = false) => {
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
  let readingResult = false;
  wire.on("data", (chunk: Buffer) => {
    const frame = JSON.parse(chunk.toString());
    if (frame.method === "thread/read") readingResult = true;
    if (frame.params.tool === "list_threads" && !readingResult) {
      queueMicrotask(() =>
        replies.write(
          JSON.stringify({
            id: frame.id,
            result: sidebar("delegated-worker", initialUnread),
          }) + "\n",
        ),
      );
      return;
    }

    sent.push(frame);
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

  const turn = (
    threadId: string,
    method: string,
    id: string,
    status = "completed",
  ) => gateway.turnChanged(method, { threadId, turn: { id, status } });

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
    turn,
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

const completedTurn = (
  status = "completed",
  turnId = "result-turn",
  extraItems: readonly object[] = [],
  assignment: object = {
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
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

const setupCompletion = async ({
  reviewer = false,
  manualOrigin = false,
  continued = false,
  initialUnread = false,
  interveningTurn = false,
} = {}) => {
  const generation = await activate();
  const rig = wireFixture(initialUnread);
  const worker = "delegated-worker";
  const review = "delegated-reviewer";

  const start = rig.start(generation);
  await settled();
  rig.firstTurn(worker);
  rig.respond(0, { structuredContent: { threadId: worker } });
  expect(await start).toMatchObject({ outcome: "done", bound: true });
  if (reviewer) {
    const create = rig.call(worker, "autonomy_delegate", {
      ...delegation(generation, "review"),
      parentThreadId: parent,
    });
    await settled();
    rig.firstTurn(review, undefined, false, worker, 1);
    rig.respond(1, { structuredContent: { threadId: review } });
    expect(await create).toMatchObject({ outcome: "done", bound: true });
  }

  const sourceThreadId = reviewer ? review : worker;
  const receiver = reviewer ? worker : parent;
  const input = event(generation, "completed-report");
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
    if (interveningTurn) {
      void rig.turn(sourceThreadId, "turn/started", "manual", "inProgress");
      void rig.turn(sourceThreadId, "turn/completed", "manual");
    }

    await settled();
    rig.ack(next);
    expect(await continueWork).toMatchObject({ outcome: "done" });
  }

  const assignment = {
    type: "functionCallOutput",
    id: "assignment",
    name:
      manualOrigin || continued ? "send_message_to_thread" : "create_thread",
    output: appDelegation(
      manualOrigin
        ? "Please follow up on yesterday's work"
        : continued
          ? rig.sent.at(-1)?.params.arguments.prompt
          : launchPrompt,
      reviewer ? "prompt" : "input",
      receiver,
    ),
  };

  void rig.turn(sourceThreadId, "turn/started", "result-turn", "inProgress");
  const before = rig.sent.length;
  const sending = rig.call(sourceThreadId, "autonomy_event", {
    ...input,
    ...(reviewer && { parentThreadId: parent, threadId: worker }),
  });
  await settled();
  const forwarded = rig.sent.at(before);
  expect(forwarded?.params.arguments.threadId).toBe(receiver);
  const prompt = forwarded?.params.arguments.prompt ?? "";
  expect(JSON.parse(prompt.split("\n").at(-1) ?? "")).toEqual({
    threadId: parent,
    generation,
    sourceThreadId,
    eventId: input.eventId,
    message: input.prompt,
  });
  expect(prompt).not.toContain("acknowledge");
  rig.ack(before);
  expect(await sending).toMatchObject({
    outcome: "done",
    acknowledgement: "tool_only",
  });
  expect(rig.sent).toHaveLength(before + 1);

  return {
    rig,
    generation,
    sourceThreadId,
    before: before + 1,
    assignment,
    olderAssignment,
    complete: (status = "completed") =>
      rig.turn(sourceThreadId, "turn/completed", "result-turn", status),
  };
};

describe("Desktop-only unread flags", () => {
  test.each([
    { scenario: "fresh", clears: true },
    { scenario: "reviewer", clears: true },
    { scenario: "continued", clears: true },
    { scenario: "already unread", clears: false },
    { scenario: "stale snapshot", clears: false },
    { scenario: "new turn", clears: false },
  ])("delivered child with $scenario", async ({ scenario, clears }) => {
    const { rig, before, complete, sourceThreadId, assignment } =
      await setupCompletion({
        reviewer: scenario === "reviewer",
        continued: scenario !== "fresh" && scenario !== "reviewer",
        initialUnread: scenario === "already unread",
        interveningTurn: scenario === "stale snapshot",
      });
    const marking = complete();
    rig.respond(before, { readState: null });
    await settled();
    rig.respond(
      before + 1,
      completedTurn("completed", "result-turn", [], assignment),
    );
    await settled();
    if (scenario !== "already unread" && scenario !== "stale snapshot") {
      expect(rig.sent[before + 2]?.params.tool).toBe("list_threads");
      if (scenario === "new turn")
        void rig.turn(sourceThreadId, "turn/started", "later", "inProgress");
      rig.respond(before + 2, sidebar(sourceThreadId, true));
      await settled();
    }

    if (clears) {
      expect(rig.sent[before + 3]?.params).toMatchObject({
        tool: "set_thread_read_state",
        arguments: { threadId: sourceThreadId, read: true },
      });
      rig.respond(before + 3, {
        content: [
          {
            type: "text",
            text: JSON.stringify({ threadId: sourceThreadId, read: true }),
          },
        ],
      });
    }

    expect(await marking).toBe(clears);
    expect(
      rig.sent.filter((f) => f.params.tool === "set_thread_read_state"),
    ).toHaveLength(clears ? 1 : 0);
    rig.finish();
  });
});

describe("reading delivered autonomous child turns", () => {
  test.each([
    { role: "worker", reviewer: false },
    { role: "reviewer", reviewer: true },
  ])(
    "a completed $role turn that delivered an event is read without an acknowledgement",
    async ({ reviewer }) => {
      const { rig, sourceThreadId, before, assignment, complete } =
        await setupCompletion({ reviewer });
      const marking = complete();
      expect(rig.sent.at(before)).toMatchObject({
        method: "thread/read",
        params: { threadId: sourceThreadId },
      });
      rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
      await settled();
      expect(rig.sent.at(before + 1)).toMatchObject({
        method: "thread/turns/list",
        params: { threadId: sourceThreadId, limit: 1 },
      });
      rig.respond(
        before + 1,
        completedTurn("completed", "result-turn", [], assignment),
      );
      await settled();
      expect(rig.sent.at(before + 2)).toMatchObject({
        method: "thread/readState/update",
        params: {
          threadId: sourceThreadId,
          expectedRevision: "read-revision",
          operation: { type: "read" },
        },
      });
      rig.respond(before + 2, receipt(null));
      expect(await marking).toBe(true);
      rig.finish();
    },
  );

  test("a turn that delivered no event keeps its unread mark", async () => {
    const { rig, sourceThreadId, before } = await setupCompletion();
    void rig.turn(sourceThreadId, "turn/started", "next", "inProgress");
    expect(rig.turn(sourceThreadId, "turn/completed", "next")).toBeUndefined();
    expect(
      rig.turn(sourceThreadId, "turn/completed", "result-turn"),
    ).toBeUndefined();
    expect(rig.sent).toHaveLength(before);
    rig.finish();
  });

  test.each([{ status: "failed" }, { status: "interrupted" }])(
    "a $status turn keeps its unread mark",
    async ({ status }) => {
      const { rig, before, complete } = await setupCompletion();
      expect(complete(status)).toBeUndefined();
      expect(rig.sent).toHaveLength(before);
      rig.finish();
    },
  );

  test.each([
    {
      name: "earlier owner input",
      extra: [{ type: "userMessage", id: "owner-input" }],
      manualOrigin: false,
    },
    {
      name: "another external input",
      extra: [
        {
          type: "functionCallOutput",
          id: "second-input",
          name: "automation_update",
        },
      ],
      manualOrigin: false,
    },
    { name: "a normal manual message", extra: [], manualOrigin: true },
  ])(
    "a turn started by $name keeps its unread mark",
    async ({ extra, manualOrigin }) => {
      const { rig, before, assignment, complete } = await setupCompletion({
        manualOrigin,
      });
      const marking = complete();
      rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
      await settled();
      rig.respond(
        before + 1,
        completedTurn("completed", "result-turn", extra, assignment),
      );
      expect(await marking).toBe(false);
      expect(rig.sent).toHaveLength(before + 2);
      rig.finish();
    },
  );

  test.each([
    { prefix: "managed" },
    { prefix: "manual" },
    { prefix: "mixed generations" },
    { prefix: "unavailable" },
  ])(
    "an unread suffix with $prefix history is cleared only when it is all this delegation",
    async ({ prefix }) => {
      const { rig, generation, before, assignment, olderAssignment, complete } =
        await setupCompletion({ continued: true });
      const marking = complete();
      rig.respond(before, receipt({ type: "turn", turnId: "older" }));
      await settled();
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
          generation,
          "another-generation",
        ),
      };
      rig.respond(before + 1, {
        data: [
          ...completedTurn("completed", "result-turn", [], assignment).data,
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
        await settled();
        expect(rig.sent.at(before + 2)?.method).toBe("thread/readState/update");
        rig.respond(before + 2, receipt(null));
      }

      expect(await marking).toBe(prefix === "managed");
      expect(rig.sent).toHaveLength(before + (prefix === "managed" ? 3 : 2));
      rig.finish();
    },
  );

  test.each([
    {
      name: "explicitly unread",
      state: receipt({ type: "threadStart" }),
      extra: [],
      latest: "result-turn",
    },
    {
      name: "a newer turn",
      state: receipt({ type: "turn", turnId: "result-turn" }),
      extra: [],
      latest: "later",
    },
    {
      name: "delegated input steered into the same turn",
      state: receipt({ type: "turn", turnId: "result-turn" }),
      extra: [
        { type: "agentMessage", id: "result" },
        {
          type: "functionCallOutput",
          id: "new-input",
          name: "send_message_to_thread",
        },
      ],
      latest: "result-turn",
    },
  ])("keeps unread state with $name", async ({ state, extra, latest }) => {
    const { rig, before, assignment, complete } = await setupCompletion();
    const marking = complete();
    rig.respond(before, state);
    await settled();
    const checksTurn = rig.sent.at(before + 1)?.method === "thread/turns/list";
    if (checksTurn)
      rig.respond(
        before + 1,
        completedTurn("completed", latest, extra, assignment),
      );
    expect(await marking).toBe(false);
    expect(rig.sent).toHaveLength(before + (checksTurn ? 2 : 1));
    rig.finish();
  });

  test("a failed read keeps the unread mark", async () => {
    const { rig, before, complete } = await setupCompletion();
    const marking = complete();
    rig.reject(before, "thread not loaded");
    expect(await marking).toBe(false);
    expect(rig.sent).toHaveLength(before + 1);
    rig.finish();
  });

  test("the native revision conflict never causes a retry", async () => {
    const { rig, before, assignment, complete } = await setupCompletion();
    const marking = complete();
    rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
    await settled();
    rig.respond(
      before + 1,
      completedTurn("completed", "result-turn", [], assignment),
    );
    await settled();
    rig.reject(before + 2, "readStateConflict");
    expect(await marking).toBe(false);
    expect(rig.sent).toHaveLength(before + 3);
    rig.finish();
  });

  test("a stopped grant keeps the unread mark", async () => {
    const { rig, generation, before, assignment, complete } =
      await setupCompletion();
    const marking = complete();
    rig.respond(before, receipt({ type: "turn", turnId: "result-turn" }));
    await settled();
    await cli(parent, "stop", { generation });
    rig.respond(
      before + 1,
      completedTurn("completed", "result-turn", [], assignment),
    );
    expect(await marking).toBe(false);
    expect(rig.sent).toHaveLength(before + 2);
    rig.finish();
  });
});
