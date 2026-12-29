import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";

import { runHarnexus } from "../../cli/harnexus-command.ts";
import { parentsOf } from "../../infra/autonomy.boundary.ts";
import { attachServerRequests } from "../../infra/codex/server-requests.ts";
import {
  readObserverSetting,
  requestObserver,
  serveObserverInbox,
} from "../../infra/observer-inbox.boundary.ts";
import { createMemoryCloudLinks } from "../../infra/testing/cloud-links.ts";
import { fencedTransport } from "./autonomous-calls.ts";
import { createCallGateway } from "./call-gateway.ts";
import { createDelegationWatch } from "./delegations.ts";
import { createObserverGateway } from "./observer-gateway.ts";

let dir: string;
let path: string;
let close: (() => void) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harnexus-observer-events-"));
  path = join(dir, "threads.json");
});

afterEach(() => {
  close?.();
  close = undefined;
  rmSync(dir, { recursive: true, force: true });
});

type Frame = {
  id: string;
  method: string;
  params: {
    threadId: string;
    tool: string;
    arguments: { threadId?: string; prompt?: string };
  };
};

// The bridge as it runs: the inbox answers through the observer gateway, whose events go out through the call gateway to an app that only records what it is sent.
const openBridge = async (isClaudeThread = (_: string) => false) => {
  const wire = new PassThrough();
  const replies = new PassThrough();
  const host = attachServerRequests({
    serverInput: wire,
    serverOutput: replies,
  });
  const sent: Frame[] = [];
  wire.on("data", (chunk: Buffer) => sent.push(JSON.parse(chunk.toString())));
  const calls = createCallGateway({
    autonomyStatePath: path,
    isClaudeThread,
    openLink: () => expect.unreachable("unexpected Claude link"),
    delegations: createDelegationWatch({}),
    cloudLinks: createMemoryCloudLinks(),
    request: fencedTransport(host.request),
  });
  const inbox = await serveObserverInbox(
    dir,
    createObserverGateway({
      readSetting: async () => (await readObserverSetting(dir)).unwrap(),
      parents: (source) => parentsOf(path, source),
      deliver: calls.deliverObserved,
    }).handle,
    { root: dir, pollMs: 5 },
  );
  close = () => {
    inbox.unwrap().close();
    replies.end();
    host.serverInput.end();
  };

  const ack = (index: number) =>
    replies.write(
      `${JSON.stringify({
        id: sent[index]?.id,
        result: { content: [{ type: "text", text: "sent" }] },
      })}\n`,
    );
  return { sent, ack };
};

const harnexus = async (
  argv: string[],
  body: object = {},
  thread = "run-1",
) => {
  const run = await runHarnexus(argv, {
    env: {
      HARNEXUS_STATE_PATH: path,
      CODEX_THREAD_ID: thread,
      HARNEXUS_CALL_SOCKET: "off",
    },
    cwd: dir,
    readStdin: async () => JSON.stringify(body),
  });
  return { code: run.code, body: JSON.parse(run.stdout) };
};

const settings = {
  purpose: "Keep CI fast",
  scope: "Report findings; do not merge",
  repositories: ["demo"],
};

const start = async (parent: string, previousGeneration?: string) =>
  String(
    (
      await harnexus(
        ["autonomy", "start"],
        {
          ...settings,
          ...(previousGeneration !== undefined && { previousGeneration }),
        },
        parent,
      )
    ).body.generation,
  );

const stop = (parent: string, generation: string) =>
  harnexus(["autonomy", "stop"], { generation }, parent);

const bind = (parent: string, generation: string, source = "observer:dot") =>
  harnexus(
    ["autonomy", "bind"],
    { generation, sourceThreadId: source },
    parent,
  );

const setUp = async () => {
  await harnexus(["observer", "enable"]);
  await harnexus(["observer", "register", "dot"]);
};

const event = (threadId: string, generation: string, eventId = "finding") => ({
  threadId,
  generation,
  eventId,
  prompt: "CI spends half its time on one test",
});

const until = async (check: () => boolean) => {
  for (let tries = 0; tries < 400 && !check(); tries++)
    await new Promise((resolve) => setTimeout(resolve, 5));
};

describe("observer events through the inbox", () => {
  test("grants only new generations within the private observer policy", async () => {
    await setUp();
    const file = path + ".observer.json";
    const grant = { observer: "dot", root: dirname(dir), owner: "demo" };
    const input = {
      ...settings,
      repositories: ["demo/app", "demo/lib"],
      issues: ["demo/tasks#1"],
    };
    const register = async (thread: string, changes: object = {}) => {
      const answer = await harnexus(
        ["autonomy", "start"],
        { ...input, ...changes },
        thread,
      );
      expect(answer.code).toBe(0);
      return answer.body.generation;
    };

    const visible = () => parentsOf(path, "observer:dot");
    writeFileSync(file, JSON.stringify(grant), { mode: 0o600 });
    const generation = await register("parent");
    expect(visible()).toEqual({
      value: [expect.objectContaining({ threadId: "parent", generation })],
    });
    expect((await stop("parent", generation)).code).toBe(0);
    await register("parent", {
      previousGeneration: generation,
      repositories: ["demo/app", "other/lib"],
    });
    await register("mixed", { issues: ["other/tasks#1"] });
    await register("empty", { repositories: [] });
    writeFileSync(file, JSON.stringify({ ...grant, root: dir }));
    await register("outside");
    writeFileSync(file, JSON.stringify(grant));
    chmodSync(file, 0o644);
    await register("unsafe");
    expect(visible()).toEqual({ value: [] });
  });

  test("limits the workspace, targets and issue references to listed repositories", async () => {
    await setUp();
    const policy = (repositories: string[]) =>
      writeFileSync(
        path + ".observer.json",
        JSON.stringify({
          observer: "dot",
          root: dirname(dir),
          owner: "demo",
          repositories,
        }),
        { mode: 0o600 },
      );
    const register = async (
      thread: string,
      target = "app",
      issue = "tasks",
    ) => {
      const result = await harnexus(
        ["autonomy", "start"],
        {
          ...settings,
          repositories: ["demo/" + target],
          issues: ["demo/" + issue + "#2"],
        },
        thread,
      );
      expect(result.code).toBe(0);
    };

    policy(["app", "tasks"]);
    await register("outside");
    policy([basename(dir), "app", "tasks"]);
    await register("inside");
    await register("unlisted-target", "other");
    await register("unlisted-issue", "app", "other");
    expect(parentsOf(path, "observer:dot")).toEqual({
      value: [expect.objectContaining({ threadId: "inside" })],
    });
  });

  test("lists only the active parents whose current generation bound the observer", async () => {
    await setUp();
    await openBridge();
    const generation = await start("parent");
    await bind("parent", generation);
    await bind("other-parent", await start("other-parent"), "worker");
    const stopped = await start("stopped-parent");
    await bind("stopped-parent", stopped);
    await stop("stopped-parent", stopped);
    const earlier = await start("restarted-parent");
    await bind("restarted-parent", earlier);
    await stop("restarted-parent", earlier);
    await start("restarted-parent", earlier);

    const parents = await harnexus(["observer", "parents", "dot"]);

    expect(parents).toEqual({
      code: 0,
      body: {
        outcome: "done",
        parents: [
          {
            threadId: "parent",
            active: true,
            generation,
            ...settings,
            issues: [],
            expiresAt: null,
          },
        ],
      },
    });
  });

  test("sends the event to the parent once, from the parent itself", async () => {
    await setUp();
    const app = await openBridge();
    const generation = await start("parent");
    await bind("parent", generation);

    const delivering = harnexus(
      ["observer", "event", "dot"],
      event("parent", generation),
    );
    await until(() => app.sent.length > 0);
    app.ack(0);
    const delivered = await delivering;
    const resent = await harnexus(
      ["observer", "event", "dot"],
      event("parent", generation),
    );
    const history = await harnexus(["autonomy", "history", "parent"]);

    expect(delivered).toMatchObject({
      code: 0,
      body: { outcome: "done", acknowledgement: "tool_only" },
    });
    expect(app.sent).toHaveLength(1);
    expect(app.sent[0]?.params).toMatchObject({
      threadId: "parent",
      tool: "send_message_to_thread",
      arguments: { threadId: "parent" },
    });
    const payload = app.sent[0]?.params.arguments.prompt?.split("\n").at(-1);
    expect(JSON.parse(payload ?? "")).toEqual({
      threadId: "parent",
      generation,
      sourceThreadId: "observer:dot",
      eventId: "finding",
      message: "CI spends half its time on one test",
    });
    expect(resent).toMatchObject({ code: 4, body: { outcome: "rejected" } });
    expect(history.body).toMatchObject([
      { eventId: "finding", caller: "observer:dot", outcome: "done" },
    ]);
  });

  test("asks the app from the parent admission named, not from the id as the event spelled it", async () => {
    await setUp();
    const app = await openBridge();
    const generation = await start("parent");
    await bind("parent", generation);

    const delivering = harnexus(
      ["observer", "event", "dot"],
      event(" parent", generation),
    );
    await until(() => app.sent.length > 0);
    app.ack(0);
    await delivering;

    expect(app.sent[0]?.params.threadId).toBe("parent");
  });

  test("asks the app for a Claude parent without its link, which refuses a message to its own thread", async () => {
    await setUp();
    const app = await openBridge((threadId) => threadId === "parent");
    const generation = await start("parent");
    await bind("parent", generation);

    const delivering = harnexus(
      ["observer", "event", "dot"],
      event("parent", generation),
    );
    await until(() => app.sent.length > 0);
    app.ack(0);

    expect(await delivering).toMatchObject({
      code: 0,
      body: { outcome: "done" },
    });
    expect(app.sent[0]?.params).toMatchObject({
      threadId: "parent",
      tool: "send_message_to_thread",
    });
  });

  test.each([
    {
      name: "the inbox is off",
      prepare: async () => {
        await setUp();
        await harnexus(["observer", "disable"]);
        const generation = await start("parent");
        await bind("parent", generation);
        return generation;
      },
      outcome: "not_sent",
    },
    {
      name: "the observer is not registered",
      prepare: async () => {
        await harnexus(["observer", "enable"]);
        const generation = await start("parent");
        await bind("parent", generation);
        return generation;
      },
      outcome: "rejected",
    },
    {
      name: "the parent did not bind the observer",
      prepare: async () => {
        await setUp();
        return start("parent");
      },
      outcome: "rejected",
    },
    {
      name: "the parent stopped",
      prepare: async () => {
        await setUp();
        const generation = await start("parent");
        await bind("parent", generation);
        await stop("parent", generation);
        return generation;
      },
      outcome: "rejected",
    },
    {
      name: "the generation is stale",
      prepare: async () => {
        await setUp();
        const generation = await start("parent");
        await bind("parent", generation);
        await stop("parent", generation);
        await bind("parent", await start("parent", generation));
        return generation;
      },
      outcome: "rejected",
    },
  ])("wakes no parent when $name", async ({ prepare, outcome }) => {
    const generation = await prepare();
    const app = await openBridge();

    const delivered = await harnexus(
      ["observer", "event", "dot"],
      event("parent", generation),
    );

    expect(delivered.body.outcome).toBe(outcome);
    expect(app.sent).toHaveLength(0);
  });

  test("creates no thread and messages no thread but a parent that bound the observer", async () => {
    await setUp();
    const app = await openBridge();
    const generation = await start("parent");
    await bind("parent", generation);
    const ask = async (request: object) =>
      JSON.parse(
        (await requestObserver(dir, JSON.stringify(request), 2000, 5)).unwrap(),
      ).outcome;

    const outcomes = [
      await ask({
        version: 2,
        threadId: "run-1",
        tool: "create_thread",
        arguments: { prompt: "start work" },
      }),
      await ask({
        version: 2,
        threadId: "run-1",
        tool: "send_message_to_thread",
        arguments: { threadId: "elsewhere", prompt: "hello" },
      }),
      (
        await harnexus(
          ["observer", "event", "dot"],
          event("elsewhere", generation),
        )
      ).body.outcome,
      await ask({
        version: 2,
        observer: "dot",
        operation: "event",
        arguments: {
          ...event("elsewhere", generation),
          parentThreadId: "parent",
        },
      }),
    ];

    expect(outcomes).toEqual(["invalid", "invalid", "rejected", "invalid"]);
    expect(app.sent).toHaveLength(0);
  });
});
