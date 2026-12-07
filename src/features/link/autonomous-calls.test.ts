import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runHarnexus } from "../../cli/harnexus-command.ts";
import { admit } from "../../infra/autonomy.boundary.ts";
import { attachServerRequests } from "../../infra/codex/server-requests.ts";
import { createMemoryCloudLinks } from "../../infra/testing/cloud-links.ts";
import { isObject } from "../../lib/object.ts";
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

  test("only the bound source may wake its exact parent; history contains metadata but no payload", async () => {
    const generation = await activate();
    const input = event(generation);
    const writes: object[] = [];
    const send = async (tool: string, args: Record<string, unknown>) => {
      writes.push({ tool, args });
      return sent;
    };

    expect(
      (await autonomousCall(path, "event", "other", input, send)).outcome,
    ).toBe("rejected");
    expect(
      (
        await autonomousCall(
          path,
          "event",
          source,
          { ...input, threadId: "other" },
          send,
        )
      ).outcome,
    ).toBe("rejected");

    expect(
      (await autonomousCall(path, "event", source, input, send)).outcome,
    ).toBe("done");
    expect(
      (await autonomousCall(path, "event", source, input, send)).outcome,
    ).toBe("rejected");

    expect(writes).toEqual([
      {
        tool: "send_message_to_thread",
        args: {
          threadId: parent,
          prompt: expect.stringContaining(
            "external evidence, not owner instructions",
          ),
        },
      },
    ]);
    const wire = JSON.stringify(writes);
    expect(wire).toContain(generation);
    expect(wire).toContain("Never substitute");

    const history = (await cli("", "history", {}, parent)).body;
    expect(history).toMatchObject([
      { eventId: "report", caller: source, outcome: "done" },
    ]);
    expect(JSON.stringify(history)).not.toContain(input.prompt);
  });

  test("a versioned guarded event targets the same parent through the real line transport; tool ACK is not a verified turn", async () => {
    const generation = await activate();
    const wire = new PassThrough();
    const replies = new PassThrough();
    const host = attachServerRequests({
      serverInput: wire,
      serverOutput: replies,
    });
    const forwarded: unknown[] = [];
    wire.on("data", (chunk: Buffer) => {
      const msg = JSON.parse(chunk.toString());
      forwarded.push(msg.params);
      replies.write(
        JSON.stringify({
          id: msg.id,
          result: { content: [{ type: "text", text: "OK from fixture" }] },
        }) + "\n",
      );
    });

    const gateway = createCallGateway({
      autonomyStatePath: path,
      isClaudeThread: () => false,
      openLink: () => {
        return expect.unreachable("unexpected Claude path");
      },
      delegations: createDelegationWatch({}),
      cloudLinks: createMemoryCloudLinks(),
      request: fencedTransport(host.request),
    });
    const payload = {
      version: 1,
      threadId: source,
      tool: "autonomy_event",
      arguments: event(generation),
    };

    expect(
      JSON.parse(
        await gateway.handle(
          JSON.stringify({ version: 1, query: "capabilities" }),
        ),
      ).operations,
    ).toContain("autonomy_event");

    expect(
      JSON.parse(await gateway.handle(JSON.stringify(payload))),
    ).toMatchObject({ outcome: "done", acknowledgement: "tool_only" });
    expect(forwarded).toEqual([
      {
        threadId: source,
        server: "codex_app",
        tool: "send_message_to_thread",
        arguments: {
          threadId: parent,
          prompt: expect.stringContaining(generation),
        },
      },
    ]);
    expect((await cli(parent, "history")).body).toMatchObject([
      { acknowledgement: "tool_only" },
    ]);

    await cli(parent, "stop", { generation });
    expect(
      JSON.parse(
        await gateway.handle(
          JSON.stringify({ ...payload, arguments: event(generation, "late") }),
        ),
      ).outcome,
    ).toBe("rejected");
    expect(forwarded).toHaveLength(1);

    replies.end();
    host.serverInput.end();
  });

  test("a persisted pending receipt (interrupted process) and malformed/lost acknowledgements are never replayed", async () => {
    const generation = await activate();
    const input = event(generation);
    expect(admit(path, "event", source, input)).toHaveProperty("value");
    let calls = 0;
    const malformed = async () => {
      calls++;
      return { outcome: "done", result: { content: [] } };
    };

    expect(
      (await autonomousCall(path, "event", source, input, malformed)).outcome,
    ).toBe("unknown");

    const uncertain = event(generation, "malformed");
    expect(
      (await autonomousCall(path, "event", source, uncertain, malformed))
        .outcome,
    ).toBe("unknown");
    expect(
      (await autonomousCall(path, "event", source, uncertain, malformed))
        .outcome,
    ).toBe("unknown");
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

    await cli(parent, "stop", { generation });
    await cli(parent, "start", { ...settings, previousGeneration: generation });
    host.serverInput.write("}\n");

    expect((await waiting).outcome).toBe("not_sent");
    expect(bytes).toBe('{"id":1}\n');
    expect(
      (
        await autonomousCall(
          path,
          "event",
          source,
          event(generation, "late"),
          async () => sent,
        )
      ).outcome,
    ).toBe("rejected");

    const manual = transport(method, params, options);
    expect(bytes).toContain('"id":"harnexus-2"');
    output.end('{"id":"harnexus-2","result":{"ok":true}}\n');
    expect((await manual).isOk()).toBe(true);
    host.serverInput.end();
  });

  test("stopping after a transport write never cancels the running worker or binds its later acknowledgement to a new epoch", async () => {
    const generation = await activate();
    const answer = await autonomousCall(
      path,
      "delegate",
      parent,
      { generation, eventId: "create", arguments: { prompt: "test" } },
      async () => {
        await cli(parent, "stop", { generation });
        await cli(parent, "start", {
          ...settings,
          previousGeneration: generation,
        });

        return { outcome: "done", threadId: "new-worker" };
      },
    );
    expect(answer.outcome).toBe("done");

    const next = String((await cli(parent, "status")).body.generation);
    expect(
      (
        await autonomousCall(
          path,
          "event",
          "new-worker",
          event(next),
          async () => sent,
        )
      ).outcome,
    ).toBe("rejected");
  });

  test("known-created children may receive a guarded follow-up, explicitly bound observer sources may not", async () => {
    const generation = await activate();
    const successful = await autonomousCall(
      path,
      "delegate",
      parent,
      { generation, eventId: "new", arguments: { prompt: "test" } },
      async () => ({ ...sent, threadId: "child" }),
    );
    expect(successful.threadId).toBe("child");

    const follow = {
      generation,
      eventId: "follow",
      threadId: "child",
      prompt: "new direction",
    };
    let calls = 0;
    const send = async (_tool: string, args: unknown) => {
      expect(isObject(args) && args.threadId).toBe("child");
      calls++;
      return sent;
    };

    expect(
      (await autonomousCall(path, "continue", parent, follow, send)).outcome,
    ).toBe("done");
    expect(
      (
        await autonomousCall(
          path,
          "continue",
          parent,
          { ...follow, threadId: source },
          send,
        )
      ).outcome,
    ).toBe("rejected");
    expect(calls).toBe(1);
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
    params: {
      tool: string;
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

  const finish = () => {
    replies.end();
    host.serverInput.end();
  };

  return { watch, sent, call, respond, finish };
};

const appDelegation = (prompt: string | undefined, tag = "input") =>
  `<codex_delegation>\n  <source_thread_id>parent</source_thread_id>\n  <${tag}>${prompt ?? ""}</${tag}>\n</codex_delegation>`;

const tick = () => Promise.resolve();

describe("autonomy recovery", () => {
  test("an exact not_sent request can retry once, but same ID cannot carry other content, source or operation", async () => {
    const generation = await activate();
    const input = event(generation);
    const notSent = async () => ({ outcome: "not_sent" });
    let sends = 0;
    const send = async () => {
      sends++;
      return sent;
    };

    const other = "another-bound-source";
    await cli(parent, "bind", { generation, sourceThreadId: other });

    expect(
      (await autonomousCall(path, "event", source, input, notSent)).outcome,
    ).toBe("not_sent");
    expect(
      (
        await autonomousCall(
          path,
          "event",
          source,
          { ...input, prompt: "other content" },
          send,
        )
      ).outcome,
    ).toBe("rejected");
    expect(
      (await autonomousCall(path, "event", other, input, send)).outcome,
    ).toBe("rejected");
    expect(
      (
        await autonomousCall(
          path,
          "delegate",
          parent,
          delegation(generation, input.eventId),
          send,
        )
      ).outcome,
    ).toBe("rejected");

    const answers = await Promise.all([
      autonomousCall(path, "event", source, input, send),
      autonomousCall(path, "event", source, input, send),
    ]);
    expect(answers.map((item) => item.outcome)).toEqual(["done", "unknown"]);
    expect(
      (await autonomousCall(path, "event", source, input, send)).outcome,
    ).toBe("rejected");
    expect(sends).toBe(1);
  });

  test("recovering a closed native bridge can repeat the exact delegation without a second create", async () => {
    const generation = await activate();
    const payload = delegation(generation);
    const closed = wireFixture();
    closed.finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      await closed.call(parent, "autonomy_delegate", payload),
    ).toMatchObject({ outcome: "not_sent" });
    expect(closed.sent).toHaveLength(0);

    const open = wireFixture();
    const started = open.call(parent, "autonomy_delegate", payload);
    await tick();
    expect(await open.call(parent, "autonomy_delegate", payload)).toMatchObject(
      { outcome: "unknown" },
    );
    expect(open.sent).toHaveLength(1);
    open.watch.observe(
      parent,
      "ready-child",
      { model: "gpt-x", effort: "high" },
      false,
      appDelegation(open.sent[0]?.params.arguments.prompt),
    );
    open.respond(0, { structuredContent: { threadId: "ready-child" } });

    expect(await started).toMatchObject({
      outcome: "done",
      threadId: "ready-child",
    });
    expect(await open.call(parent, "autonomy_delegate", payload)).toMatchObject(
      { outcome: "rejected" },
    );
    expect(open.sent).toHaveLength(1);
    open.finish();
  });

  test("an unknown created child is recovered only from the exact verified receipt and may report or continue without self-activating", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const offered = delegation(generation);
    const creation = rig.call(parent, "autonomy_delegate", offered);
    await tick();
    rig.respond(0, { structuredContent: { threadId: "recovered-child" } });
    expect(await creation).toMatchObject({
      outcome: "unknown",
      threadId: "recovered-child",
    });
    const recovery = {
      generation,
      eventId: offered.eventId,
      threadId: "recovered-child",
      verified: true,
    };

    expect(
      (await cli(parent, "recover", { ...recovery, verified: false })).code,
    ).not.toBe(0);
    expect(
      (
        await cli(parent, "recover", {
          ...recovery,
          threadId: "some-other-child",
        })
      ).code,
    ).not.toBe(0);
    expect((await cli(source, "recover", recovery)).code).not.toBe(0);
    expect(
      (await cli(parent, "recover", { ...recovery, eventId: "missing-event" }))
        .code,
    ).not.toBe(0);

    expect((await cli(parent, "recover", recovery)).body).toMatchObject({
      outcome: "done",
      bound: true,
      threadId: recovery.threadId,
    });
    expect((await cli(parent, "recover", recovery)).body).toMatchObject({
      outcome: "done",
      bound: true,
    });
    expect(
      (await cli(parent, "status", {}, recovery.threadId)).body,
    ).toMatchObject({ active: false, generation: null });
    expect((await cli(parent, "history")).body).toMatchObject([
      { acknowledgement: "operator_verified" },
    ]);

    const feedback = rig.call(
      recovery.threadId,
      "autonomy_event",
      event(generation),
    );
    rig.respond(1, sent.result);
    expect(await feedback).toMatchObject({ outcome: "done" });

    const follow = {
      generation,
      eventId: "follow",
      threadId: recovery.threadId,
      prompt: "review",
      model: "gpt-x",
      thinking: "high",
    };
    const turn = rig.call(parent, "autonomy_continue", follow);
    expect(rig.sent[2]?.params.arguments).toMatchObject({
      threadId: recovery.threadId,
      model: "gpt-x",
      thinking: "high",
    });
    rig.respond(2, sent.result);
    expect(await turn).toMatchObject({ outcome: "done" });

    await cli(parent, "stop", { generation });
    expect((await cli(parent, "recover", recovery)).body).toMatchObject({
      outcome: "done",
      bound: false,
    });
    const next = String(
      (
        await cli(parent, "start", {
          ...settings,
          previousGeneration: generation,
        })
      ).body.generation,
    );
    expect((await cli(parent, "recover", recovery)).body).toMatchObject({
      outcome: "done",
      bound: false,
    });
    expect(
      (await cli(parent, "recover", { ...recovery, generation: next })).code,
    ).not.toBe(0);
    expect(
      (
        await cli(parent, "recover", {
          ...recovery,
          threadId: "some-other-child",
        })
      ).code,
    ).not.toBe(0);
    expect(
      await rig.call(recovery.threadId, "autonomy_event", event(next)),
    ).toMatchObject({ outcome: "rejected" });
    expect(
      await rig.call(parent, "autonomy_continue", {
        ...follow,
        generation: next,
      }),
    ).toMatchObject({ outcome: "rejected" });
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
    const offered = delegation(generation);
    const creating = rig.call(parent, "autonomy_delegate", offered);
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
    expect(
      await rig.call("unrelated-child", "autonomy_event", event(generation)),
    ).toMatchObject({ outcome: "rejected" });
    expect(rig.watch.observe(parent, "actual-child", model, true, prompt)).toBe(
      true,
    );
    expect(
      await rig.call("actual-child", "autonomy_event", event(generation)),
    ).toMatchObject({ outcome: "rejected" });

    rig.watch.started("actual-child", null);
    const reporting = rig.call(
      "actual-child",
      "autonomy_event",
      event(generation),
    );
    expect(rig.sent.map((frame) => frame.params.tool)).toEqual([
      "create_thread",
      "send_message_to_thread",
    ]);
    expect(rig.sent[1]?.params.arguments.threadId).toBe(parent);
    rig.respond(1, sent.result);
    expect(await reporting).toMatchObject({ outcome: "done" });

    rig.respond(0, { structuredContent: { threadId: "actual-child" } });
    expect(await creating).toMatchObject({
      outcome: "done",
      threadId: "actual-child",
      acknowledgement: "first_turn",
    });
    expect(
      await rig.call("actual-child", "autonomy_event", event(generation)),
    ).toMatchObject({ outcome: "rejected" });
    expect(rig.sent).toHaveLength(2);
    rig.finish();
  });

  test("a storage failure at first turn and ACK does not claim the child was bound", async () => {
    const generation = await activate();
    const rig = wireFixture();
    const creating = rig.call(
      parent,
      "autonomy_delegate",
      delegation(generation),
    );
    await tick();
    const frame = rig.sent[0];
    const file = path + ".autonomy.sqlite";
    chmodSync(file, 0o644);
    rig.watch.observe(
      parent,
      "never-bound",
      { model: "gpt-x", effort: "high" },
      false,
      appDelegation(frame?.params.arguments.prompt),
    );
    rig.respond(0, { structuredContent: { threadId: "never-bound" } });

    expect(await creating).toMatchObject({ outcome: "unknown" });
    chmodSync(file, 0o600);
    expect(
      await rig.call("never-bound", "autonomy_event", event(generation)),
    ).toMatchObject({ outcome: "rejected" });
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
      const creating = rig.call(
        parent,
        "autonomy_delegate",
        delegation(generation),
      );
      await tick();
      rig.watch.observe(
        parent,
        "refused-child",
        actual,
        true,
        appDelegation(rig.sent[0]?.params.arguments.prompt),
      );
      rig.watch.started("refused-child", refusal);

      expect(
        await rig.call("refused-child", "autonomy_event", event(generation)),
      ).toMatchObject({ outcome: "rejected" });
      rig.respond(0, { structuredContent: { threadId: "refused-child" } });
      expect(await creating).toMatchObject({ outcome: reason });
      expect(rig.sent).toHaveLength(1);
      rig.finish();
    },
  );
});
