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
