import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
let server: Server | null;

beforeEach(async () => {
  // The real path, since the command reports the directory it runs in as the system resolves it.
  dir = await realpath(await mkdtemp(join(tmpdir(), "harnexus-cli-")));
  server = null;
});

afterEach(async () => {
  server?.close();
  await rm(dir, { recursive: true, force: true });
});

test("open-app receives its options without the subcommand", async () => {
  const run = await harnexus(["open-app", "--invalid-option"]);
  expect(run.stderr).toBe("harnexus: unknown option --invalid-option\n");
  expect(run.code).toBe(1);
});

test("feedback validates the time window before collecting diagnostics", async () => {
  const run = await harnexus(["feedback", "--since", "1h", "--until", "2h"]);
  expect(run.stderr).toContain("--since must come before --until");
  expect(run.code).toBe(2);
});

test("feedback includes messages from both sides of log rotation", async () => {
  const logPath = join(dir, "bridge.log");
  const preload = join(dir, "fake-sdk.ts");
  await writeFile(preload, FAKE_SDK_PRELOAD);
  const now = Date.now();
  const logLine = (minutesAgo: number, method: string) =>
    `${JSON.stringify({
      time: new Date(now - minutesAgo * 60_000).toISOString(),
      pid: 141,
      event: "rpc_message",
      method,
    })}\n`;
  await writeFile(
    `${logPath}.1`,
    logLine(90, "initialize") + logLine(30, "thread/start"),
  );
  await writeFile(logPath, logLine(10, "turn/start"));

  const run = await harnexus(["feedback", "--since", "1h"], {
    preload,
    env: {
      CLAUDE_CONFIG_DIR: join(dir, "claude-settings"),
      HARNEXUS_APP_PATH: join(dir, "ChatGPT.app"),
      HARNEXUS_CLAUDE_CLI: join(dir, "missing-claude"),
      HARNEXUS_CODEX_PATH: join(dir, "missing-codex"),
      HARNEXUS_LOG_PATH: logPath,
      HARNEXUS_STATE_PATH: join(dir, "threads.json"),
    },
  });

  expect(run.code).toBe(0);
  expect(run.stdout).toContain("Claude login: fake-subscription");
  expect(run.stdout).toContain(
    "Relayed messages by method: thread/start 1, turn/start 1",
  );
});

describe("harnexus autonomy", () => {
  test.each([
    {
      name: "updated bridge",
      protocol: 1,
      operations: ["autonomy_desk"],
      expected: 1,
    },
    {
      name: "older bridge",
      protocol: undefined,
      operations: ["autonomy_desk"],
      expected: 0,
    },
    { name: "missing operation", protocol: 1, operations: [], expected: 0 },
  ])(
    "queries Desk capabilities from $name",
    async ({ protocol, operations, expected }) => {
      await fakeBridge(() =>
        JSON.stringify({
          version: 1,
          outcome: "done",
          operations,
          ...(protocol === undefined ? {} : { deskProtocol: protocol }),
        }),
      );
      const run = await harnexus(["autonomy", "desk-capabilities"]);
      expect(JSON.parse(run.stdout)).toEqual({ deskProtocol: expected });
      expect(run.code).toBe(0);
    },
  );
  test.each([
    {
      name: "supported",
      response: {
        version: 1,
        outcome: "done",
        operations: ["autonomy_send"],
        reviewProtocol: 1,
      },
      protocol: 1,
      sendProtocol: 1,
    },
    {
      name: "older bridge",
      response: { version: 1, outcome: "done", operations: ["autonomy_event"] },
      protocol: 0,
      sendProtocol: 0,
    },
  ])(
    "detects review support from the $name",
    async ({ response, protocol, sendProtocol }) => {
      const received = await fakeBridge(() => JSON.stringify(response));
      const run = await harnexus(["autonomy", "review-capabilities"]);
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({
        reviewProtocol: protocol,
        sendProtocol,
      });
      expect(received).toEqual([{ version: 1, query: "capabilities" }]);
    },
  );

  test.each([
    { name: "unavailable socket", response: undefined },
    { name: "unrecognized response", response: "{}" },
    {
      name: "unknown protocol",
      response:
        '{"version":1,"outcome":"done","operations":[],"reviewProtocol":2}',
    },
  ])("does not report unsupported for $name", async ({ response }) => {
    if (response !== undefined) await fakeBridge(() => response);
    const run = await harnexus(["autonomy", "review-capabilities"]);
    expect(run.code).not.toBe(0);
    expect(JSON.parse(run.stdout).reviewProtocol).toBeUndefined();
  });

  test("forwards a private send request without loading state schemas", async () => {
    const preload = join(dir, "no-schemas.ts");
    await writeFile(
      preload,
      `Bun.plugin({name:"reject schema loading",setup(builder){builder.onLoad({filter:/node_modules[/]zod[/]/},()=>process.exit(77))}})`,
    );
    const received = await fakeBridge((line) =>
      JSON.stringify(
        isQuery(line)
          ? { version: 1, outcome: "done", operations: ["autonomy_send"] }
          : { version: 1, outcome: "done" },
      ),
    );
    const input = { threadId: "parent", prompt: "ready" };
    const request = join(dir, "request.json");
    await writeFile(request, JSON.stringify(input), { mode: 0o600 });
    const run = await harnexus(["autonomy", "send", "--request", request], {
      preload,
    });
    expect(run.code).toBe(0);
    expect(received).toEqual([
      { version: 1, query: "capabilities" },
      { version: 1, threadId: CALLER, tool: "autonomy_send", arguments: input },
    ]);
  });

  test("sends a Desk response only when the bridge advertises its operation", async () => {
    const received = await fakeBridge((line) =>
      JSON.stringify(
        isQuery(line)
          ? {
              version: 1,
              outcome: "done",
              operations: ["autonomy_desk"],
              deskProtocol: 1,
            }
          : { version: 1, outcome: "done" },
      ),
    );
    const input = {
      parentThreadId: "parent",
      generation: "g",
      taskId: "t",
      workerThreadId: "parent",
      revision: "v",
      eventId: "e",
      response: { kind: "consultation", text: "context" },
    };
    const run = await harnexus(["autonomy", "desk-send"], {
      stdin: JSON.stringify(input),
    });
    expect(run.code).toBe(0);
    expect(received).toEqual([
      { version: 1, query: "capabilities" },
      {
        version: 1,
        threadId: CALLER,
        tool: "autonomy_desk",
        arguments: { ...input, deskProtocol: 1 },
      },
    ]);
  });

  test.each([
    { name: "missing", protocol: undefined },
    { name: "older", protocol: 0 },
    { name: "invalid", protocol: "1" },
  ])(
    "does not send a Desk response with $name protocol",
    async ({ protocol }) => {
      const received = await fakeBridge(() =>
        JSON.stringify({
          version: 1,
          outcome: "done",
          operations: ["autonomy_desk"],
          ...(protocol === undefined ? {} : { deskProtocol: protocol }),
        }),
      );
      const run = await harnexus(["autonomy", "desk-send"], {
        stdin: JSON.stringify({ parentThreadId: "parent" }),
      });
      expect(run.code).not.toBe(0);
      expect(received).toEqual([{ version: 1, query: "capabilities" }]);
    },
  );

  test.each([{ op: "event" }, { op: "continue" }])(
    "rejects the retired $op entry point",
    async ({ op }) => {
      const received = await fakeBridge(() =>
        JSON.stringify({
          version: 1,
          outcome: "done",
          operations: ["autonomy_send", "autonomy_desk"],
        }),
      );
      const run = await harnexus(["autonomy", op], {
        stdin: JSON.stringify({ threadId: "parent", prompt: "message" }),
      });
      expect(run.code).toBe(5);
      expect(received).toEqual([]);
    },
  );

  test("rejects management fields and unsafe request files before contacting the bridge", async () => {
    const request = join(dir, "request.json");
    await writeFile(
      request,
      JSON.stringify({ threadId: "parent", prompt: "x", generation: "g" }),
      { mode: 0o600 },
    );
    expect(
      (await harnexus(["autonomy", "send", "--request", request])).code,
    ).toBe(5);
    const unsafe = join(dir, "unsafe.json");
    await writeFile(
      unsafe,
      JSON.stringify({ threadId: "parent", prompt: "x" }),
      { mode: 0o644 },
    );
    const refused = await harnexus(["autonomy", "send", "--request", unsafe]);
    expect(refused.code).toBe(5);
    expect(JSON.parse(refused.stdout).message).toContain(
      "keep its contents private",
    );
    expect(
      (await harnexus(["autonomy", "send", "--request", "relative.json"])).code,
    ).toBe(5);
  });
});

describe("harnexus call", () => {
  test("asks for protocol 1 first, then sends the call with the caller's thread", async () => {
    const received = await fakeBridge((line) =>
      isQuery(line)
        ? CAPABILITIES
        : JSON.stringify({ version: 1, outcome: "done", result: {} }),
    );

    const run = await harnexus(["call"], {
      stdin: JSON.stringify({
        tool: "read_thread",
        arguments: { threadId: "t" },
      }),
    });

    expect(received).toEqual([
      { version: 1, query: "capabilities" },
      {
        version: 1,
        threadId: CALLER,
        tool: "read_thread",
        arguments: { threadId: "t" },
      },
    ]);
    expect(JSON.parse(run.stdout)).toEqual({
      version: 1,
      outcome: "done",
      result: {},
    });
    expect(run.code).toBe(0);
  });

  test("stops before sending when an older bridge answers the query as invalid", async () => {
    const received = await fakeBridge(() =>
      JSON.stringify({
        outcome: "invalid",
        message: "expected {threadId,tool,arguments}",
      }),
    );

    const run = await harnexus(["call"], {
      stdin: JSON.stringify({ tool: "send_message_to_thread", arguments: {} }),
    });

    expect(received).toEqual([{ version: 1, query: "capabilities" }]);
    expect(JSON.parse(run.stdout).outcome).toBe("unsupported");
    expect(run.code).toBe(8);
  });

  test("reports unsupported without sending a tool that protocol 1 does not offer", async () => {
    const received = await fakeBridge((line) =>
      isQuery(line)
        ? JSON.stringify({
            version: 1,
            outcome: "done",
            operations: ["cloud_open"],
          })
        : JSON.stringify({ version: 1, outcome: "invalid" }),
    );

    const run = await harnexus(["call"], {
      stdin: JSON.stringify({ tool: "read_thread" }),
    });

    expect(received).toEqual([{ version: 1, query: "capabilities" }]);
    expect(JSON.parse(run.stdout).outcome).toBe("unsupported");
    expect(run.code).toBe(8);
  });

  test("reports not_sent when the bridge cannot guard an ordinary send", async () => {
    const received = await fakeBridge(() =>
      JSON.stringify({
        version: 1,
        outcome: "done",
        operations: ["send_message_to_thread"],
      }),
    );
    const run = await harnexus(["call"], {
      stdin: JSON.stringify({
        tool: "send_to_ordinary_thread",
        arguments: { threadId: "child", prompt: "hello" },
      }),
    });

    expect(received).toEqual([{ version: 1, query: "capabilities" }]);
    expect(JSON.parse(run.stdout).outcome).toBe("not_sent");
    expect(run.code).toBe(2);
  });

  test("names a call the bridge never received as not sent", async () => {
    const run = await harnexus(["call"], {
      stdin: JSON.stringify({ tool: "read_thread" }),
    });

    expect(JSON.parse(run.stdout).outcome).toBe("not_sent");
    expect(run.code).toBe(2);
  });

  test("reaches a bridge opened with on from a shell without the variable", async () => {
    const received = await fakeBridge((line) =>
      isQuery(line)
        ? CAPABILITIES
        : JSON.stringify({ version: 1, outcome: "done", result: {} }),
    );

    const run = await harnexus(["call"], {
      stdin: JSON.stringify({ tool: "read_thread", arguments: {} }),
      env: unsetBesideState(),
    });

    expect(received).toHaveLength(2);
    expect(run.code).toBe(0);
  });

  test("tells a shell without the variable how to open a closed socket", async () => {
    const run = await harnexus(["cloud", "--link", SESSION], {
      env: unsetBesideState(),
    });

    expect(run.stderr).toContain("call socket is closed");
    expect(run.stderr).toContain("HARNEXUS_CALL_SOCKET=on bun run open-app");
    expect(run.code).toBe(2);
  });

  test("names a call whose answer was lost after it was sent as unknown", async () => {
    const received = await fakeBridge((line) =>
      isQuery(line) ? CAPABILITIES : null,
    );

    const run = await harnexus(["call"], {
      stdin: JSON.stringify({ tool: "send_message_to_thread", arguments: {} }),
    });

    expect(received).toHaveLength(2);
    expect(JSON.parse(run.stdout).outcome).toBe("unknown");
    expect(run.code).toBe(3);
  });

  test("names the call socket being off as not sent, without connecting", async () => {
    const run = await harnexus(["call"], {
      stdin: JSON.stringify({ tool: "read_thread" }),
      env: { HARNEXUS_CALL_SOCKET: "off" },
    });

    expect(run.stderr).toContain("HARNEXUS_CALL_SOCKET=off");
    expect(run.code).toBe(2);
  });
});

describe("harnexus cloud", () => {
  test("opens a chat for a session and prints its result alone", async () => {
    const opened = {
      threadId: "th-cloud",
      cloudSessionId: SESSION,
      url: `https://claude.ai/code/${SESSION}`,
    };
    const received = await fakeBridge((line) =>
      isQuery(line)
        ? CAPABILITIES
        : JSON.stringify({ version: 1, outcome: "done", result: opened }),
    );

    const run = await harnexus([
      "cloud",
      "--link",
      SESSION,
      "--title",
      "README",
    ]);

    expect(received[1]).toEqual({
      version: 1,
      threadId: CALLER,
      tool: "cloud_open",
      arguments: { cwd: dir, link: SESSION, title: "README" },
    });
    expect(JSON.parse(run.stdout)).toEqual(opened);
    expect(run.code).toBe(0);
  });

  test("sends a prompt file's text to start a session", async () => {
    const received = await fakeBridge((line) =>
      isQuery(line)
        ? CAPABILITIES
        : JSON.stringify({ version: 1, outcome: "unknown", message: "lost" }),
    );
    const prompt = join(dir, "prompt.md");
    await writeFile(prompt, "fix the typo\n");

    const run = await harnexus(["cloud", "--prompt-file", prompt]);

    expect((received[1] as { arguments: unknown }).arguments).toEqual({
      cwd: dir,
      prompt: "fix the typo\n",
    });
    expect(run.stderr).toBe("harnexus cloud: unknown: lost\n");
    expect(run.code).toBe(3);
  });

  test("sends the explicit project when starting a Cloud session", async () => {
    const received = await fakeBridge((line) =>
      isQuery(line)
        ? CAPABILITIES
        : JSON.stringify({ version: 1, outcome: "done", result: {} }),
    );
    const prompt = join(dir, "prompt.md");
    await writeFile(prompt, "fix the typo\n");

    const run = await harnexus([
      "cloud",
      "--prompt-file",
      prompt,
      "--project",
      "other",
    ]);

    expect(run.code).toBe(0);
    expect(received[1]).toMatchObject({ arguments: { projectId: "other" } });
  });

  test("gives an already started session a distinct exit status", async () => {
    const answer = {
      version: 1,
      outcome: "chat_not_opened",
      chatOutcome: "not_sent",
      cloudSessionId: SESSION,
      url: `https://claude.ai/code/${SESSION}`,
      message: `Open it with link ${SESSION}`,
    };
    await fakeBridge((line) =>
      isQuery(line) ? CAPABILITIES : JSON.stringify(answer),
    );
    const prompt = join(dir, "prompt.md");
    await writeFile(prompt, "fix the typo\n");

    const run = await harnexus(["cloud", "--prompt-file", prompt]);

    expect(run.code).toBe(9);
    expect(JSON.parse(run.stdout)).toEqual(answer);
  });

  test("refuses both a link and a prompt file before connecting", async () => {
    const run = await harnexus([
      "cloud",
      "--link",
      SESSION,
      "--prompt-file",
      "p",
    ]);

    expect(run.stderr).toContain("exactly one of --link and --prompt-file");
    expect(run.code).toBe(5);
  });
});

const CALLER = "th-caller";
const SESSION = "session_01NfjPqrX1AK5RmKyV182VYD";
const CAPABILITIES = JSON.stringify({
  version: 1,
  outcome: "done",
  operations: ["read_thread", "send_message_to_thread", "cloud_open"],
});

const isQuery = (line: string) => line.includes('"query"');

// A bridge that answers each line with the given text, or drops the connection unanswered when it gives null.
const fakeBridge = async (answer: (line: string) => string | null) => {
  const received: unknown[] = [];
  server = createServer((socket: Socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      const line = buffer.slice(0, end);
      received.push(JSON.parse(line));
      const text = answer(line);
      if (text === null) socket.destroy();
      else socket.end(`${text}\n`);
    });
  });
  await new Promise<void>((resolve) => server?.listen(socketPath(), resolve));
  return received;
};

const socketPath = () => join(dir, "call.sock");

const unsetBesideState = () => ({
  HARNEXUS_CALL_SOCKET: "",
  HARNEXUS_STATE_PATH: join(dir, "threads.json"),
});

const harnexus = async (
  argv: readonly string[],
  {
    stdin = "",
    env = {},
    preload,
  }: { stdin?: string; env?: Record<string, string>; preload?: string } = {},
) => {
  const bunArgs = preload === undefined ? [] : ["--preload", preload];
  const child = Bun.spawn([process.execPath, ...bunArgs, ENTRY, ...argv], {
    cwd: dir,
    env: {
      ...process.env,
      CODEX_THREAD_ID: CALLER,
      HARNEXUS_CALL_SOCKET: socketPath(),
      ...env,
    },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

const ENTRY = join(import.meta.dir, "harnexus.ts");

const FAKE_SDK_PRELOAD = `
Bun.plugin({
  name: "fake Claude SDK",
  setup(builder) {
    builder.onLoad({
      filter: /claude-agent-sdk\\/sdk\\.mjs$/,
      namespace: "file",
    }, () => ({
      loader: "object",
      exports: {
        query: () => ({
          accountInfo: async () => ({
            apiProvider: "firstParty",
            subscriptionType: "fake-subscription",
          }),
          close() {},
        }),
        resolveSettings: async () => ({ effective: {} }),
      },
    }));
  },
});
`;
