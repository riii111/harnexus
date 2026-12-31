import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  EffortLevel,
  SDKMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { type InferErr, Result } from "better-result";

import { createModelCatalog, effortRule } from "../../infra/claude/models.ts";
import { readClaudeSession } from "../../infra/claude/session.ts";
import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { unsavedSideChats } from "../../infra/side-chat-store.ts";
import { createMemoryCloudLinks } from "../../infra/testing/cloud-links.ts";
import { createCallGateway } from "../link/call-gateway.ts";
import { createDelegationWatch } from "../link/delegations.ts";
import type { LiveTurn } from "./history/history.view.ts";
import { createHistoryRequests } from "./history/request.ts";
import { createRouter, type RouteEvent } from "./route.ts";
import { createSideChats } from "./side-chat/side-chat.ts";
import { createSubagentRequests } from "./subagents/requests.ts";
import { createSubagents } from "./subagents/subagents.ts";
import { until } from "./testing/harness.ts";
import { LIVE, statusOf } from "./testing/live-history.ts";
import { conversation, prompt, reply, text } from "./testing/session-record.ts";
import {
  type AppRequest,
  type Mode,
  type Refusal,
  refusalMessage,
} from "./thread-request.ts";
import type { SideChatContext } from "./thread-values.ts";

describe("Cursor routing", () => {
  test("does not append a Cursor model that appeared on an earlier server page", async () => {
    const { router, calls } = setup([], {
      cursorModels: () => [
        {
          id: "cursor-model",
          displayName: "Model",
          selection: { id: "model" },
          efforts: [],
          unavailable: null,
        },
      ],
    });
    await router.fromApp(encode({ id: 180, method: "model/list", params: {} }));
    const first = parse(
      await router.fromServer(modelList(180, "next", ["cursor-model"])),
    );
    expect(first.result.data.map((model: { id: string }) => model.id)).toEqual([
      "cursor-model",
    ]);
    await router.fromApp(
      encode({ id: 181, method: "model/list", params: { cursor: "next" } }),
    );
    const last = parse(
      await router.fromServer(modelList(181, null, ["gpt-fixture"])),
    );
    expect(
      last.result.data.map((model: { id: string }) => model.id),
    ).not.toContain("cursor-model");
    const request = {
      id: 182,
      params: { threadId: "th-codex", model: "cursor-model" },
    };
    expect(
      await router.fromApp(encode({ ...request, method: "turn/start" })),
    ).toBeNull();
    expect(calls).toContainEqual([
      "reject",
      request,
      expect.stringContaining("more than one provider"),
    ]);
  });

  test("refuses moving an already started Codex conversation to Cursor", async () => {
    const { router, calls } = setup();
    await router.fromApp(
      encode({
        id: 190,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    await router.fromServer(threadResponse(190, "th-codex"));
    const first = encode({
      id: 191,
      method: "turn/start",
      params: { threadId: "th-codex", model: "gpt-fixture", input: [] },
    });
    expect(await router.fromApp(first)).toEqual(first);
    const requested = {
      id: 192,
      params: { threadId: "th-codex", model: "cursor-model", input: [] },
    };
    expect(
      await router.fromApp(encode({ ...requested, method: "turn/start" })),
    ).toBeNull();
    expect(calls).toContainEqual([
      "reject",
      requested,
      expect.stringContaining("cannot switch"),
    ]);
  });

  test("hides the selected Cursor model from the server and routes its turns to the bridge", async () => {
    const { router, calls } = setup();
    const start = encode({
      id: 200,
      method: "thread/start",
      params: {
        cwd: "/fixture/work",
        collaborationMode: {
          mode: "default",
          settings: { model: "cursor-model" },
        },
      },
    });
    const forwarded = await router.fromApp(start);
    expect(parse(forwarded).params).toEqual({ cwd: "/fixture/work" });
    const opened = parse(
      await router.fromServer(threadResponse(200, "th-cursor")),
    );
    expect(opened.result.model).toBe("cursor-model");
    expect(
      await router.fromApp(
        encode({
          id: 201,
          method: "turn/start",
          params: { threadId: "th-cursor", input: [] },
        }),
      ),
    ).toBeNull();
    expect(calls.some(([name]) => name === "startTurn")).toBe(true);
    expect(
      await router.fromApp(
        encode({
          id: 202,
          method: "thread/fork",
          params: { threadId: "th-cursor" },
        }),
      ),
    ).toBeNull();
    expect(calls).toContainEqual([
      "reject",
      { id: 202, params: { threadId: "th-cursor" } },
      expect.any(String),
    ]);
  });

  test("refuses a server model ID that collides with the Cursor namespace", async () => {
    const { router, calls } = setup();
    await router.fromApp(encode({ id: 210, method: "model/list", params: {} }));
    await router.fromServer(modelList(210, "next", ["cursor-model"]));
    const request = {
      id: 211,
      params: { threadId: "th-codex", model: "cursor-model" },
    };
    expect(
      await router.fromApp(encode({ ...request, method: "turn/start" })),
    ).toBeNull();
    expect(calls).toContainEqual([
      "reject",
      request,
      expect.stringContaining("more than one provider"),
    ]);
    expect(calls.some(([name]) => name === "startTurn")).toBe(false);
  });
});

describe("createRouter compatibility", () => {
  test("returns a definite incompatibility refusal through the gateway without leaving the creator busy", async () => {
    const watch = createDelegationWatch();
    const { router, calls } = setup([], { delegationWatch: watch });
    await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
    await router.fromServer(encode({ id: 1, result: { userAgent: null } }));
    let sequence = 0;
    const gateway = createCallGateway({
      cloudLinks: createMemoryCloudLinks(),
      isClaudeThread: () => false,
      openLink: () => expect.unreachable("a Codex creator has no Claude link"),
      delegations: watch,
      firstTurnWaitMs: 5,
      request: async () => {
        const threadId = `child-${++sequence}`;
        expect(
          await router.fromApp(
            delegatedTurn({
              threadId,
              model: "claude-sonnet-5",
              effort: "low",
            }),
          ),
        ).toBeNull();
        return Result.ok({ structuredContent: { threadId } });
      },
    });
    const call = JSON.stringify({
      threadId: "th-codex",
      tool: "create_thread",
      arguments: { model: "claude-sonnet-5", thinking: "low" },
    });
    expect(JSON.parse(await gateway.handle(call))).toEqual({
      outcome: "first_turn_refused",
      threadId: "child-1",
      reason: "codex_incompatible",
    });
    expect(JSON.parse(await gateway.handle(call))).toEqual({
      outcome: "first_turn_refused",
      threadId: "child-2",
      reason: "codex_incompatible",
    });
    expect(calls.some(([method]) => method === "startTurn")).toBe(false);
  });

  test.each([
    {
      name: "matching settings",
      actual: { model: "claude-sonnet-5", effort: "low" },
      expected: { refused: false, refusal: "codex_incompatible" },
    },
    {
      name: "a different Claude model",
      actual: { model: "claude-opus-5", effort: "low" },
      expected: { refused: true, refusal: null },
    },
    {
      name: "a different effort",
      actual: { model: "claude-sonnet-5", effort: "high" },
      expected: { refused: true, refusal: null },
    },
  ])(
    "completes the real delegation wait on incompatible first turns with $name",
    async ({ actual, expected }) => {
      const watch = createDelegationWatch();
      const { router, calls } = setup([], { delegationWatch: watch });
      await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
      await router.fromServer(encode({ id: 1, result: { userAgent: null } }));
      const pending = watch.expect("th-codex", {
        expected: { model: "claude-sonnet-5", effort: "low" },
      });
      if (pending === null)
        return expect.unreachable("first delegation is already waiting");

      expect(await router.fromApp(delegatedTurn(actual))).toBeNull();
      expect(await pending.wait(5)).toMatchObject({
        threadId: "th-worker",
        actual,
        ...expected,
      });
      expect(calls.some(([call]) => call === "startTurn")).toBe(false);
      const next = watch.expect("th-codex");
      expect(next).not.toBeNull();
      next?.cancel();
    },
  );

  test.each([
    {
      name: "initialize",
      method: "initialize",
      result: { userAgent: null },
      reason: "InitializeResponseChanged",
    },
    {
      name: "model list",
      method: "model/list",
      result: { data: {} },
      reason: "ModelListResponseChanged",
    },
  ])(
    "passes through a changed $name response and disables Claude once for the connection",
    async ({ method, result, reason }) => {
      const { router, events, calls } = setup(["th-claude"]);
      const response = encode({ id: 100, result });
      await router.fromApp(encode({ id: 100, method, params: {} }));
      expect(await router.fromServer(response)).toEqual(response);
      await router.fromApp(encode({ id: 101, method, params: {} }));
      await router.fromServer(encode({ id: 101, result }));
      expect(
        events.filter(({ event }) => event === "codex_incompatible"),
      ).toEqual([{ event: "codex_incompatible", reason, version: null }]);

      await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
      await router.fromServer(initializeAnswer(VERIFIED_AGENT));
      await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
      const models = modelList(2, null);
      expect(await router.fromServer(models)).toEqual(models);
      expect(
        await router.fromApp(
          encode({
            id: 3,
            method: "turn/start",
            params: { threadId: "th-claude" },
          }),
        ),
      ).toBeNull();
      expect(calls).toContainEqual([
        "reject",
        { id: 3, params: { threadId: "th-claude" } },
        expect.stringContaining("disabled"),
      ]);
      const codex = encode({
        id: 4,
        method: "turn/start",
        params: { threadId: "th-codex", model: "gpt-fixture" },
      });
      expect(await router.fromApp(codex)).toEqual(codex);
    },
  );

  test("retains the initialized CLI version in a later incompatibility event", async () => {
    const { router, events } = setup();
    await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
    await router.fromServer(initializeAnswer(VERIFIED_AGENT));
    await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
    await router.fromServer(encode({ id: 2, result: { data: null } }));
    expect(events).toContainEqual({
      event: "codex_incompatible",
      reason: "ModelListResponseChanged",
      version: "0.158.0-alpha.2.1",
    });
  });

  test("keeps Claude enabled after an RPC error and an unrelated malformed response", async () => {
    const { router, events } = setup();
    await router.fromApp(encode({ id: 100, method: "initialize", params: {} }));
    await router.fromServer(
      encode({ id: 100, error: { code: -32603, message: "not ready" } }),
    );
    await router.fromServer(encode({ id: 99, result: { data: null } }));
    await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
    expect(
      parse(await router.fromServer(modelList(2, null))).result.data.length,
    ).toBeGreaterThan(1);
    expect(
      events.filter(({ event }) => event === "codex_incompatible"),
    ).toEqual([]);
  });
});

describe("Claude conversation rewind routing", () => {
  test.each([{ method: "thread/revert" }, { method: "thread/rollback" }])(
    "hands $method of a Claude thread to the rewind instead of the server",
    ({ method }) => {
      const { router, calls } = setup(["th-claude"]);
      const params = {
        threadId: "th-claude",
        beforeTurnId: "harnexus-history-u1",
        numTurns: 1,
      };
      const codex = encode({
        id: 6,
        method,
        params: { threadId: "codex", numTurns: 1 },
      });

      const routed = router.fromApp(encode({ id: 5, method, params }));

      expect(routed).toBeNull();
      expect(calls).toEqual([["revert", method, { id: 5, params }]]);
      expect(router.fromApp(codex)).toEqual(codex);
    },
  );
});

describe("Codex threads", () => {
  // The lines of one session are replayed in order, so the loop inside is a scenario rather than a table.
  test.each<{ file: string; expected: number[] }>([
    { file: "handshake.jsonl", expected: [2] },
    { file: "turn-with-tools.jsonl", expected: [] },
    { file: "steer-and-interrupt.jsonl", expected: [] },
    { file: "turn-failed-with-edits.jsonl", expected: [] },
  ])(
    "pass $file unchanged except the ids $expected of model list responses",
    async ({ file, expected }) => {
      const { router } = setup();
      const changed: unknown[] = [];

      for (const { direction, line } of fixtureLines(file)) {
        const routed =
          direction === "app_to_server"
            ? await router.fromApp(line)
            : await router.fromServer(line);
        if (routed === null || !routed.equals(line)) {
          changed.push(JSON.parse(line.toString()).id);
        }
      }

      expect(changed).toEqual(expected);
    },
  );

  // The fixtures already carry turn/start, turn/interrupt and turn/steer.
  test.each([{ method: "review/start" }, { method: "thread/compact/start" }])(
    "leave $method of a Codex thread to the server",
    ({ method }) => {
      const { router, calls } = setup(["th-claude"]);
      const line = encode({ id: 5, method, params: { threadId: "codex" } });

      expect(router.fromApp(line)).toEqual(line);
      expect(calls).toEqual([]);
    },
  );
});

describe("turn/start of a thread created by create_thread", () => {
  test("a turn rejected as a match for an autonomous create cannot later answer an ordinary create", async () => {
    const watch = createDelegationWatch();
    const { router } = setup([], { delegationWatch: watch });
    const parent = "th-codex";
    const activeMarker =
      "[harnexus-delegation:22222222-2222-4222-8222-222222222222]";
    const staleMarker =
      "[harnexus-delegation:11111111-1111-4111-8111-111111111111]";
    const accepted: string[] = [];
    const turn = (id: number, threadId: string, message: string) =>
      encode({
        id,
        method: "turn/start",
        params: {
          threadId,
          model: "gpt-fixture",
          input: [],
          toolOutput: {
            name: "create_thread",
            namespace: "codex_app",
            output: `<codex_delegation><source_thread_id>${parent}</source_thread_id><prompt>${message}\nwork</prompt></codex_delegation>`,
          },
        },
      });
    const autonomous = watch.expect(parent, {
      correlation: {
        marker: activeMarker,
        accepted: (child) => accepted.push(child),
      },
    });

    const late = turn(1, "old-child", staleMarker);
    const right = turn(2, "autonomous-child", activeMarker);
    expect(await router.fromApp(late)).toBe(late);
    expect(await router.fromApp(right)).toBe(right);
    expect((await autonomous?.wait(0))?.threadId).toBe("autonomous-child");
    expect(accepted).toEqual(["autonomous-child"]);

    const ordinary = watch.expect(parent);
    const replay = turn(3, "old-child", staleMarker);
    const current = turn(4, "ordinary-child", "ordinary assignment");
    expect(await router.fromApp(replay)).toBe(replay);
    expect(await router.fromApp(current)).toBe(current);
    expect((await ordinary?.wait(0))?.threadId).toBe("ordinary-child");
  });

  test("reports the thread that asked for it and still passes the line to the server", () => {
    const { router, calls } = setup();
    const line = encode({
      id: 7,
      method: "turn/start",
      params: {
        threadId: "th-reviewer",
        input: [],
        toolOutput: {
          name: "create_thread",
          namespace: "codex_app",
          output:
            "<codex_delegation>\n  <source_thread_id>th-claude</source_thread_id>\n</codex_delegation>",
        },
      },
    });

    const routed = router.fromApp(line);

    expect(routed).toBe(line);
    expect(calls).toEqual([
      ["delegated", "th-claude", "th-reviewer", { model: null, effort: null }],
    ]);
  });

  test.each([
    {
      name: "the model and effort fields",
      asked: { model: "gpt-fixture", effort: "low" },
      expected: { model: "gpt-fixture", effort: "low" },
    },
    {
      name: "the collaboration mode settings",
      asked: {
        collaborationMode: {
          mode: "default",
          settings: { model: "gpt-fixture", reasoning_effort: "high" },
        },
      },
      expected: { model: "gpt-fixture", effort: "high" },
    },
  ])(
    "reports what the first turn asks for from $name",
    ({ asked, expected }) => {
      const { router, calls } = setup();

      void router.fromApp(delegatedTurn(asked));

      expect(calls).toEqual([["delegated", "th-codex", "th-worker", expected]]);
    },
  );

  test("refuses a first turn the creator did not expect without passing it to the server", () => {
    const { router, calls, events } = setup([], { delegatedRuns: false });

    const routed = router.fromApp(delegatedTurn({ model: "gpt-other" }));

    expect(routed).toBeNull();
    expect(calls.at(-1)).toEqual([
      "reject",
      { id: 9, params: expect.objectContaining({ threadId: "th-worker" }) },
      refusalMessage("model_mismatch"),
    ]);
    expect(events).toContainEqual({
      event: "claude_request_refused",
      method: "turn/start",
      reason: "model_mismatch",
    });
  });

  test.each([
    {
      name: "the turn controller's refusal",
      userAgent: VERIFIED_AGENT,
      expected: "directory_unknown",
    },
    {
      name: "an incompatible Codex",
      userAgent: null,
      expected: "codex_incompatible",
    },
  ])(
    "reports $name of a Claude first turn to the thread that created it",
    async ({ userAgent, expected }) => {
      const { router, starts } = setup([], {
        startRefusal: "directory_unknown",
      });
      await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
      await router.fromServer(encode({ id: 1, result: { userAgent } }));

      await router.fromApp(delegatedTurn({ model: CLAUDE }));

      expect(starts).toEqual([["th-worker", expected]]);
    },
  );

  test("reports no start of a Codex first turn, whose outcome only the server knows", () => {
    const { router, starts } = setup();

    void router.fromApp(delegatedTurn({ model: "gpt-fixture" }));

    expect(starts).toEqual([]);
  });

  test("reports nothing for a message sent by send_message_to_thread", () => {
    const { router, calls } = setup();

    void router.fromApp(
      encode({
        id: 7,
        method: "turn/start",
        params: {
          threadId: "th-other",
          input: [],
          toolOutput: {
            name: "send_message_to_thread",
            namespace: "codex_app",
            output:
              "<codex_delegation>\n  <source_thread_id>th-claude</source_thread_id>\n</codex_delegation>",
          },
        },
      }),
    );

    expect(calls).toEqual([]);
  });
});

describe("Codex CLI version", () => {
  test.each([
    {
      name: "a verified version",
      agent: "Codex Desktop/0.158.0-alpha.2.1 (Mac OS 26.5.1; arm64)",
      expected: { version: "0.158.0-alpha.2.1", verified: true },
    },
    {
      name: "another version",
      agent: "Codex Desktop/0.159.0 (Mac OS 26.5.1; arm64)",
      expected: { version: "0.159.0", verified: false },
    },
    {
      name: "the observed agent with a client suffix",
      agent:
        "probe/0.158.0-alpha.2.1 (Mac OS 26.5.1; arm64) unknown (probe; 0.0.0)",
      expected: { version: "0.158.0-alpha.2.1", verified: true },
    },
    {
      name: "a client name with a slash",
      agent: "Codex/Desktop/0.158.0-alpha.2.1 (Mac OS 26.5.1; arm64)",
      expected: { version: "0.158.0-alpha.2.1", verified: true },
    },
    {
      name: "an agent without a version",
      agent: "unknown",
      expected: { version: null, verified: false },
    },
  ])(
    "logs $name from the initialize answer and passes it on as the same bytes",
    async ({ agent, expected }) => {
      const { router, events } = setup();
      const answer = initializeAnswer(agent);

      await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
      const out = await router.fromServer(answer);

      expect(out).toEqual(answer);
      expect(events).toEqual([{ event: "codex_version", ...expected }]);
    },
  );

  test("appends the Claude models to model/list on an unverified version", async () => {
    const { router } = setup();
    await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
    await router.fromServer(initializeAnswer(UNVERIFIED_AGENT));
    await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));

    const out = await router.fromServer(modelList(2, null));

    expect(parse(out).result.data.length).toBe(4);
  });

  test.each([
    {
      name: "turn/start of a Claude thread",
      id: 6,
      method: "turn/start",
      params: { threadId: "th-claude" },
    },
    {
      name: "turn/steer of a Claude thread",
      id: 6,
      method: "turn/steer",
      params: { threadId: "th-claude" },
    },
    {
      name: "thread/compact/start of a Claude thread",
      id: 6,
      method: "thread/compact/start",
      params: { threadId: "th-claude" },
    },
    {
      name: "thread/start on a Claude model",
      id: 3,
      method: "thread/start",
      params: { cwd: "/fixture/work", model: CLAUDE },
    },
  ])(
    "refuses $name with the reason after an incompatible initialize answer",
    async ({ id, method, params }) => {
      const { router, calls, events } = setup(["th-claude"]);
      await router.fromApp(encode({ id: 1, method: "initialize", params: {} }));
      await router.fromServer(encode({ id: 1, result: { userAgent: null } }));

      const routed = router.fromApp(encode({ id, method, params }));

      expect(routed).toBeNull();
      expect(calls).toEqual([
        ["reject", { id, params }, expect.stringContaining("disabled")],
      ]);
      expect(events).toContainEqual({
        event: "claude_request_refused",
        method,
        reason: "codex_incompatible",
      });
    },
  );
});

describe("model/list", () => {
  test.each([
    { name: "a single page", pages: [["sol", "luna"]] },
    { name: "multiple pages", pages: [["sol"], ["luna"]] },
  ])(
    "keeps providers and Cursor model families together across $name and a refresh",
    async ({ pages }) => {
      const { router, catalog } = setup([], {
        cursorModels: () => [
          cursorModel("sonnet", "Claude Sonnet 5.5"),
          cursorModel("neon", "Gemini 4 Neon"),
          cursorModel("sol", "GPT-6 Sol"),
          cursorModel("grok", "Grok 4.7"),
          cursorModel("carbon", "Gemini 4 Carbon"),
          cursorModel("opus", "Claude Opus 5.5"),
          cursorModel("astra", "GPT-6.3 Astra"),
          cursorModel("composer", "Composer 2.5"),
          cursorModel("cost", "Auto (Cost)", "auto"),
          cursorModel("marked", "Marked (Cursor)"),
        ],
      });
      catalog.replace([
        {
          id: "claude-sonnet-5-5",
          displayName: "Claude Sonnet 5.5",
          description: "Sonnet",
          efforts: [],
        },
        {
          id: "claude-opus-5-5",
          displayName: "Claude Opus 5.5",
          description: "Opus",
          efforts: [],
        },
      ]);

      for (let refresh = 0; refresh < 2; refresh++) {
        const shown: [string, string][] = [];
        for (let i = 0; i < pages.length; i++) {
          const cursor = i === 0 ? undefined : `page-${i}`;
          const nextCursor = i + 1 < pages.length ? `page-${i + 1}` : null;
          const id = refresh * 10 + i;
          await router.fromApp(
            encode({
              id,
              method: "model/list",
              params: cursor ? { cursor } : {},
            }),
          );
          const out = parse(
            await router.fromServer(
              encode({
                id,
                result: {
                  data: pages[i]!.map((model) => ({
                    id: `gpt-${model}`,
                    displayName: `GPT-6 ${model === "sol" ? "Sol" : "Luna"}`,
                  })),
                  nextCursor,
                },
              }),
            ),
          );
          shown.push(
            ...out.result.data
              .filter((model: { hidden?: boolean }) => !model.hidden)
              .map((model: { id: string; displayName: string }) => [
                model.id,
                model.displayName,
              ]),
          );
        }

        expect(shown).toEqual([
          ["gpt-sol", "GPT-6 Sol"],
          ["gpt-luna", "GPT-6 Luna"],
          ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
          ["claude-opus-5-5", "Claude Opus 5.5"],
          ["cursor-sonnet", "Claude Sonnet 5.5 (Cursor)"],
          ["cursor-opus", "Claude Opus 5.5 (Cursor)"],
          ["cursor-neon", "Gemini 4 Neon (Cursor)"],
          ["cursor-carbon", "Gemini 4 Carbon (Cursor)"],
          ["cursor-sol", "GPT-6 Sol (Cursor)"],
          ["cursor-astra", "GPT-6.3 Astra (Cursor)"],
          ["cursor-grok", "Grok 4.7 (Cursor)"],
          ["cursor-composer", "Composer 2.5 (Cursor)"],
          ["cursor-cost", "Auto (Cost) (Cursor)"],
          ["cursor-marked", "Marked (Cursor)"],
        ]);
      }
    },
  );

  test("appends the Claude models to the last page and leaves the levels of the server's models alone", async () => {
    const { router } = setup();
    const levels = [{ reasoningEffort: "ultra", description: "fixture" }];

    await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
    const out = parse(
      await router.fromServer(
        encode({
          id: 2,
          result: {
            data: [{ id: "gpt-fixture", supportedReasoningEfforts: levels }],
            nextCursor: null,
          },
        }),
      ),
    );

    expect(out.result.data.map((model: { id: string }) => model.id)).toEqual([
      "gpt-fixture",
      "claude-opus-5-5",
      "claude-sonnet-5",
      "claude-haiku-4-5",
    ]);
    expect(out.result.data[1]).toMatchObject({
      model: "claude-opus-5-5",
      hidden: false,
      isDefault: false,
    });
    expect(out.result.data[0]).toEqual({
      id: "gpt-fixture",
      supportedReasoningEfforts: levels,
    });
    expect(
      out.result.data
        .slice(1)
        .map((model: { inputModalities: string[] }) => model.inputModalities),
    ).toEqual([
      ["text", "image"],
      ["text", "image"],
      ["text", "image"],
    ]);
  });

  test("lists the single medium level as the default of a Claude model without effort", async () => {
    const { router } = setup();

    await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
    const out = parse(await router.fromServer(modelList(2, null)));

    const entry = out.result.data.find(
      (listed: { id: string }) => listed.id === "claude-haiku-4-5",
    );
    expect({
      levels: entry.supportedReasoningEfforts.map(
        (level: { reasoningEffort: string }) => level.reasoningEffort,
      ),
      default: entry.defaultReasoningEffort,
    }).toEqual({ levels: ["medium"], default: "medium" });
  });

  test("lists the models Claude Code offers once read and a dropped built-in model as hidden", async () => {
    const { router, catalog } = setup();
    catalog.replace([
      {
        id: "claude-sonnet-5-5",
        displayName: "Claude Sonnet 5.5",
        description: "Sonnet 5.5 · Efficient for routine tasks",
        efforts: ["low", "high"],
      },
    ]);

    await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
    const out = parse(await router.fromServer(modelList(2, null)));

    expect(
      out.result.data.map((model: { id: string; hidden: boolean }) => [
        model.id,
        model.hidden,
      ]),
    ).toEqual([
      ["gpt-fixture", undefined],
      ["claude-sonnet-5-5", false],
      ["claude-opus-5-5", true],
      ["claude-sonnet-5", true],
      ["claude-haiku-4-5", true],
    ]);
    expect(out.result.data[1]).toMatchObject({
      displayName: "Claude Sonnet 5.5",
      description: "Sonnet 5.5 · Efficient for routine tasks",
      supportedReasoningEfforts: [
        { reasoningEffort: "low" },
        { reasoningEffort: "high" },
      ],
      defaultReasoningEffort: "high",
    });
  });

  test("leaves earlier pages alone", () => {
    const { router } = setup();

    void router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
    const line = modelList(2, "next");

    expect(router.fromServer(line)).toEqual(line);
  });

  test("logs a server model with a Claude id and adds an already listed one only once", async () => {
    const { router, events } = setup();

    await router.fromApp(encode({ id: 2, method: "model/list", params: {} }));
    const out = parse(
      await router.fromServer(
        modelList(2, null, ["gpt-fixture", "claude-sonnet-5", "claude-custom"]),
      ),
    );

    const ids = out.result.data.map((model: { id: string }) => model.id);
    expect(ids.filter((id: string) => id === "claude-sonnet-5")).toHaveLength(
      1,
    );
    expect(events).toEqual([
      { event: "model_id_collision", model: "claude-sonnet-5" },
      { event: "model_id_collision", model: "claude-custom" },
    ]);
  });

  test("does not read a server request that reuses the pending id", () => {
    const { router } = setup();

    void router.fromApp(encode({ id: 0, method: "model/list", params: {} }));
    const request = encode({ id: 0, method: "item/tool/call", params: {} });

    expect(router.fromServer(request)).toEqual(request);
  });
});

describe("threads with a Claude model", () => {
  test("creates the thread on the server's default model and reports the Claude one", async () => {
    const { router, calls } = setup();

    const forwarded = router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work", model: CLAUDE },
      }),
    );
    const out = parse(
      await router.fromServer(threadResponse(3, "th-new", "xhigh")),
    );

    expect(parse(forwarded).params).toEqual({ cwd: "/fixture/work" });
    expect(calls).toEqual([
      ["adopt", "th-new", { model: CLAUDE, cwd: "/fixture/work" }],
    ]);
    expect(out.result.model).toBe(CLAUDE);
    expect(out.result.thread.model).toBe(CLAUDE);
    expect(out.result.reasoningEffort).toBe("medium");
  });

  test.each([
    { method: "turn/start", expected: "startTurn" },
    { method: "turn/interrupt", expected: "interruptTurn" },
    { method: "turn/steer", expected: "steerTurn" },
    { method: "review/start", expected: "reject" },
    { method: "thread/compact/start", expected: "compactThread" },
  ])(
    "hands $method of a Claude thread to $expected instead of the server",
    ({ method, expected }) => {
      const { router, calls } = setup(["th-claude"]);
      const line = encode({ id: 6, method, params: { threadId: "th-claude" } });

      expect(router.fromApp(line)).toBeNull();
      expect(calls.map(([name]) => name)).toEqual([expected]);
    },
  );

  test("makes a fork of a Claude thread, such as a side chat, a Claude thread on the source's model", async () => {
    const { router, calls } = setup(["th-claude"]);
    const line = encode({
      id: 9,
      method: "thread/fork",
      params: { threadId: "th-claude", ephemeral: true, cwd: "/fixture/work/" },
    });

    expect(await router.fromApp(line)).toBe(line);
    const out = parse(await router.fromServer(threadResponse(9, "th-side")));

    expect(calls).toEqual([
      [
        "adoptFork",
        "th-side",
        { model: CLAUDE, cwd: "/fixture/work" },
        "th-claude",
      ],
    ]);
    expect(out.result.model).toBe(CLAUDE);
    expect(out.result.thread.model).toBe(CLAUDE);
  });

  test("holds the fork's response until where its source stood is fixed", async () => {
    const { router, pinFork } = setup(["th-claude"], { holdForks: true });
    await router.fromApp(
      encode({
        id: 9,
        method: "thread/fork",
        params: { threadId: "th-claude" },
      }),
    );
    let answered = false;
    const response = Promise.resolve(
      router.fromServer(threadResponse(9, "th-side")),
    ).then((line) => {
      answered = true;
      return line;
    });

    await Bun.sleep(0);
    const beforePinned = answered;
    pinFork();

    expect(beforePinned).toBe(false);
    expect(parse(await response).result.model).toBe(CLAUDE);
  });

  // The app reopens a thread in the first folder of the project it is assigned to, as observed with App 26.1013.
  test.each([
    { name: "a fork", method: "thread/fork" },
    { name: "a resume", method: "thread/resume" },
  ])(
    "keeps $name of a Claude thread asked into another directory in the directory the thread runs in",
    ({ method }) => {
      const { router, calls, events } = setup(["th-claude"]);

      const forwarded = router.fromApp(
        encode({
          id: 9,
          method,
          params: { threadId: "th-claude", cwd: "/elsewhere" },
        }),
      );

      expect(parse(forwarded).params).toEqual({
        threadId: "th-claude",
        cwd: "/fixture/work",
      });
      expect(calls).toEqual([]);
      expect(events).toEqual([]);
    },
  );

  test.each([{ field: "lastTurnId" }, { field: "beforeTurnId" }])(
    "refuses a fork of a Claude thread from an earlier turn named by $field",
    ({ field }) => {
      const { router, calls, events } = setup(["th-claude"]);
      const line = encode({
        id: 9,
        method: "thread/fork",
        params: { threadId: "th-claude", [field]: "turn-1" },
      });

      expect(router.fromApp(line)).toBeNull();
      expect(calls.map(([name]) => name)).toEqual(["reject"]);
      expect(events).toContainEqual({
        event: "claude_request_refused",
        method: "thread/fork",
        reason: "unsupported_request",
      });
    },
  );

  test.each([
    { name: "a fork", params: {} },
    { name: "a side chat", params: { ephemeral: true } },
  ])(
    "refuses $name of a Cloud thread before Claude runs it here",
    ({ params }) => {
      const { router, calls, events } = setup(["th-cloud"], {
        cloudThreads: ["th-cloud"],
      });
      const line = encode({
        id: 9,
        method: "thread/fork",
        params: { threadId: "th-cloud", ...params },
      });

      expect(router.fromApp(line)).toBeNull();
      expect(calls.map(([name]) => name)).toEqual(["reject"]);
      expect(events).toContainEqual({
        event: "claude_request_refused",
        method: "thread/fork",
        reason: "cloud_unsupported",
      });
    },
  );

  test("leaves the fork of a Codex thread as the same bytes", async () => {
    const { router, calls } = setup();
    const line = encode({
      id: 9,
      method: "thread/fork",
      params: { threadId: "th-codex" },
    });
    const response = threadResponse(9, "th-side");

    expect(router.fromApp(line)).toBe(line);
    expect(await router.fromServer(response)).toBe(response);
    expect(calls).toEqual([]);
  });

  test("moves a resumed Claude thread to the Claude model it names and hides it from the server", async () => {
    const { router, calls } = setup(["th-claude"]);

    const forwarded = router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: { threadId: "th-claude", model: OTHER_CLAUDE },
      }),
    );
    const out = parse(await router.fromServer(threadResponse(4, "th-claude")));

    expect(parse(forwarded).params).toEqual({ threadId: "th-claude" });
    expect(calls).toEqual([["changeModel", "th-claude", OTHER_CLAUDE]]);
    expect(out.result.model).toBe(OTHER_CLAUDE);
  });

  test("reports the Claude thread's effort in the resume response", async () => {
    const { router } = setup(["th-claude"]);
    await router.fromApp(settingsUpdate({ effort: "max" }));

    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: { threadId: "th-claude" },
      }),
    );
    const out = parse(
      await router.fromServer(threadResponse(4, "th-claude", "low")),
    );

    expect(out.result.reasoningEffort).toBe("max");
    expect(out.result.thread.reasoningEffort).toBe("max");
  });

  test("leaves the resume response of a Codex thread as the same bytes", async () => {
    const { router } = setup(["th-claude"]);
    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: { threadId: "th-codex" },
      }),
    );
    const response = threadResponse(4, "th-codex", "ultra");

    expect(await router.fromServer(response)).toEqual(response);
  });

  test("forwards a resume of a Claude thread in its own directory", () => {
    const { router, calls } = setup(["th-claude"]);
    const line = encode({
      id: 4,
      method: "thread/resume",
      params: { threadId: "th-claude", cwd: "/fixture/work/" },
    });

    expect(router.fromApp(line)).toEqual(line);
    expect(calls).toEqual([]);
  });

  test("reads the model of a turn from its collaboration mode when the request has no model", () => {
    const { router, calls } = setup();
    const line = encode({
      id: 7,
      method: "turn/start",
      params: {
        threadId: "th-codex",
        cwd: "/fixture/work",
        collaborationMode: { mode: "default", settings: { model: CLAUDE } },
      },
    });

    expect(router.fromApp(line)).toBeNull();
    expect(calls.map(([name]) => name)).toEqual(["startTurn"]);
  });

  test("switches a Codex thread by turn/start with the directory the server reported", () => {
    const { router, calls } = setup();

    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-codex"));
    const routed = router.fromApp(
      encode({
        id: 7,
        method: "turn/start",
        params: { threadId: "th-codex", model: CLAUDE, input: [] },
      }),
    );

    expect(routed).toBeNull();
    expect(calls).toEqual([
      [
        "startTurn",
        { id: 7, params: { threadId: "th-codex", model: CLAUDE, input: [] } },
        "/fixture/work",
      ],
    ]);
  });
});

describe("Claude subagent threads", () => {
  test("lists the agents a Claude thread started under it with the server's own", async () => {
    const { router, subagents } = setup(["th-claude"]);
    startAgent(subagents);

    const routed = router.fromApp(
      encode({
        id: 30,
        method: "thread/list",
        params: {
          ancestorThreadId: "th-claude",
          sourceKinds: ["subAgentThreadSpawn"],
        },
      }),
    );
    const out = parse(
      await router.fromServer(
        encode({ id: 30, result: { data: [], nextCursor: null } }),
      ),
    );

    expect(routed).not.toBeNull();
    const [child] = subagents.childrenOf("th-claude");
    expect(out.result.data).toEqual([
      expect.objectContaining({
        id: child?.id,
        parentThreadId: "th-claude",
        model: CLAUDE,
        cwd: "/fixture/work",
        threadSource: "subagent",
        agentNickname: "read the README",
        canAcceptDirectInput: false,
        status: { type: "active", activeFlags: [] },
        source: {
          subAgent: {
            thread_spawn: {
              parent_thread_id: "th-claude",
              depth: 1,
              agent_path: "/root/explore_1",
              agent_nickname: "read the README",
              agent_role: "Explore",
            },
          },
        },
      }),
    ]);
  });

  test.each([
    {
      name: "kinds other than subagents",
      params: { ancestorThreadId: "th-claude", sourceKinds: ["vscode"] },
    },
    { name: "no parent", params: {} },
    {
      name: "a later page",
      params: { ancestorThreadId: "th-claude", cursor: "page-2" },
    },
    {
      name: "archived threads",
      params: { ancestorThreadId: "th-claude", archived: true },
    },
  ])(
    "leaves a thread list of $name to the server without adding an agent",
    async ({ params }) => {
      const { router, subagents } = setup(["th-claude"]);
      startAgent(subagents);
      const response = encode({
        id: 31,
        result: { data: [], nextCursor: null },
      });

      await router.fromApp(encode({ id: 31, method: "thread/list", params }));

      expect(await router.fromServer(response)).toEqual(response);
    },
  );

  test("answers thread/read of an agent's thread from its parent's", async () => {
    const { router, subagents, sent, serverCalls } = setup(["th-claude"]);
    startAgent(subagents);
    const [child] = subagents.childrenOf("th-claude");

    const routed = router.fromApp(
      encode({
        id: 32,
        method: "thread/read",
        params: { threadId: child?.id, includeTurns: true },
      }),
    );
    await until(() => responseTo(sent, 32) !== null);

    expect(routed).toBeNull();
    expect(serverCalls).toEqual([
      ["thread/read", { threadId: "th-claude", includeTurns: false }],
    ]);
    expect(responseTo(sent, 32).result.thread).toMatchObject({
      id: child?.id,
      parentThreadId: "th-claude",
      model: CLAUDE,
      path: "/fixture/rollout.jsonl",
      turns: [{ status: "inProgress", items: [{ type: "userMessage" }] }],
    });
  });

  test("resumes an agent's thread through its parent with none of the app's settings when the parent was not opened", async () => {
    const { router, subagents, sent, serverCalls } = setup(["th-claude"]);
    startAgent(subagents);
    const [child] = subagents.childrenOf("th-claude");

    await router.fromApp(
      encode({
        id: 33,
        method: "thread/resume",
        params: {
          threadId: child?.id,
          path: "/fixture/rollout.jsonl",
          excludeTurns: true,
          approvalPolicy: "on-request",
        },
      }),
    );
    await until(() => responseTo(sent, 33) !== null);

    expect(serverCalls).toEqual([
      ["thread/resume", { threadId: "th-claude", excludeTurns: true }],
    ]);
    expect(responseTo(sent, 33).result).toMatchObject({
      model: CLAUDE,
      cwd: "/fixture/work",
      approvalPolicy: "on-request",
      thread: { id: child?.id, parentThreadId: "th-claude" },
      turnsBackwardsCursor: `at:${child?.id}-turn-1`,
    });
  });

  test("answers an agent's resume and list from the answer that opened its parent", async () => {
    const { router, subagents, sent, serverCalls } = setup(["th-claude"]);
    await router.fromApp(
      encode({
        id: 40,
        method: "thread/resume",
        params: { threadId: "th-claude", excludeTurns: true },
      }),
    );
    await router.fromServer(
      encode({
        id: 40,
        result: { ...PARENT_RESUMED, thread: parentThread("th-claude") },
      }),
    );
    startAgent(subagents);
    const [child] = subagents.childrenOf("th-claude");

    await router.fromApp(
      encode({
        id: 41,
        method: "thread/resume",
        params: { threadId: child?.id, excludeTurns: true },
      }),
    );
    await router.fromApp(
      encode({
        id: 42,
        method: "thread/list",
        params: { ancestorThreadId: "th-claude" },
      }),
    );
    const listed = parse(
      router.fromServer(encode({ id: 42, result: { data: [] } })) as Buffer,
    );
    await until(() => responseTo(sent, 41) !== null);

    expect(serverCalls).toEqual([]);
    expect(responseTo(sent, 41).result).toMatchObject({
      approvalPolicy: "on-request",
      thread: { id: child?.id, path: "/fixture/rollout.jsonl" },
    });
    expect(listed.result.data).toMatchObject([
      { id: child?.id, path: "/fixture/rollout.jsonl", model: CLAUDE },
    ]);
  });

  test("lists direct children or descendants according to the requested scope", async () => {
    const { router, subagents } = setup(["th-claude"]);
    startAgent(subagents);
    const [outer] = subagents.childrenOf("th-claude");
    subagents.message("th-claude", {
      type: "assistant",
      message: {
        id: "msg-1",
        content: [
          { type: "tool_use", id: "toolu-2", name: "Agent", input: {} },
        ],
        stop_reason: null,
      },
      parent_tool_use_id: "toolu-1",
    } as unknown as SDKMessage);
    subagents.start({
      threadId: "th-claude",
      turnId: null,
      toolUseId: "toolu-2",
      taskId: "task-2",
      description: "dig deeper",
      agentType: null,
      cwd: "/fixture/work",
      prompt: null,
      depth: 2,
    });

    await router.fromApp(
      encode({
        id: 44,
        method: "thread/list",
        params: { ancestorThreadId: outer?.id },
      }),
    );
    const listed = parse(
      router.fromServer(encode({ id: 44, result: { data: [] } })) as Buffer,
    );

    expect(listed.result.data).toMatchObject([
      {
        parentThreadId: outer?.id,
        agentNickname: "dig deeper",
        model: CLAUDE,
        source: { subAgent: { thread_spawn: { depth: 2 } } },
      },
    ]);

    await router.fromApp(
      encode({
        id: 45,
        method: "thread/list",
        params: { ancestorThreadId: "th-claude" },
      }),
    );
    const descendants = parse(
      await router.fromServer(encode({ id: 45, result: { data: [] } })),
    );
    await router.fromApp(
      encode({
        id: 46,
        method: "thread/list",
        params: { parentThreadId: "th-claude" },
      }),
    );
    const children = parse(
      await router.fromServer(encode({ id: 46, result: { data: [] } })),
    );

    expect(descendants.result.data).toMatchObject([
      { id: outer?.id, parentThreadId: "th-claude" },
      { parentThreadId: outer?.id, agentNickname: "dig deeper" },
    ]);
    expect(children.result.data).toMatchObject([
      { id: outer?.id, parentThreadId: "th-claude" },
    ]);
  });

  test("answers an agent's turn pages and goal itself", async () => {
    const { router, subagents, sent, serverCalls } = setup(["th-claude"]);
    startAgent(subagents);
    const [child] = subagents.childrenOf("th-claude");

    await router.fromApp(
      encode({
        id: 34,
        method: "thread/turns/list",
        params: { threadId: child?.id, limit: 5 },
      }),
    );
    await router.fromApp(
      encode({
        id: 35,
        method: "thread/goal/get",
        params: { threadId: child?.id },
      }),
    );
    await until(() => responseTo(sent, 34) !== null);

    expect(responseTo(sent, 34).result.data).toMatchObject([
      {
        id: `${child?.id}-turn-1`,
        status: "inProgress",
        itemsView: "notLoaded",
      },
    ]);
    expect(responseTo(sent, 35)).toEqual({ id: 35, result: { goal: null } });
    expect(serverCalls).toEqual([]);
  });

  test("adds a nested agent's completion to its parent agent's newest turn, so a timeline cursor the app holds still pages back over every entry once", async () => {
    const { router, subagents, sent } = setup(["th-claude"]);
    const start = (toolUseId: string, taskId: string, depth: number) =>
      subagents.start({
        threadId: "th-claude",
        turnId: "turn-1",
        toolUseId,
        taskId,
        description: "read the README",
        agentType: "Explore",
        cwd: "/fixture/work",
        prompt: "read the README",
        depth,
      });
    start("toolu-1", "task-outer", 1);
    const [outer] = subagents.childrenOf("th-claude");
    subagents.message("th-claude", {
      type: "assistant",
      message: {
        id: "msg-outer",
        content: [
          {
            type: "tool_use",
            id: "toolu-inner",
            name: "Agent",
            input: { prompt: "dig" },
          },
        ],
        stop_reason: null,
      },
      parent_tool_use_id: "toolu-1",
    } as unknown as SDKMessage);
    start("toolu-inner", "task-inner", 2);
    subagents.complete("th-claude", "task-outer", { status: "completed" });
    start("toolu-2", "task-outer", 1);
    let id = 40;
    const timeline = async (params: object) => {
      id += 1;
      await router.fromApp(
        encode({
          id,
          method: "thread/timeline/list",
          params: { threadId: outer?.id, ...params },
        }),
      );
      await until(() => responseTo(sent, id) !== null);
      return responseTo(sent, id).result;
    };

    const whole = (await timeline({})).data;
    const newest = await timeline({ limit: 3 });
    subagents.complete("th-claude", "task-inner", { status: "completed" });
    const older = await timeline({ cursor: newest.nextCursor });
    const after = (await timeline({})).data;

    expect([...older.data, ...newest.data]).toEqual(whole);
    const completion = {
      type: "item",
      turnId: `${outer?.id}-turn-2`,
      item: { type: "subAgentActivity", kind: "completed" },
    };
    expect(after).toMatchObject([...whole, completion]);
    expect(
      (sent as { method?: string; params?: { item?: { kind?: string } } }[])
        .filter(
          (m) =>
            m.method === "item/completed" &&
            m.params?.item?.kind === "completed",
        )
        .map((m) => m.params),
    ).toMatchObject([
      { threadId: "th-claude" },
      { threadId: outer?.id, turnId: `${outer?.id}-turn-2` },
    ]);
  });

  test("refuses a turn sent to an agent's thread", async () => {
    const { router, subagents, sent, calls } = setup(["th-claude"]);
    startAgent(subagents);
    const [child] = subagents.childrenOf("th-claude");

    const routed = router.fromApp(
      encode({
        id: 36,
        method: "turn/start",
        params: { threadId: child?.id, input: [] },
      }),
    );

    expect(routed).toBeNull();
    expect(responseTo(sent, 36).error.message).toContain("turn/start");
    expect(calls).toEqual([]);
  });
});

describe("app responses", () => {
  test("hands an answer to the bridge's own request to the turns instead of the server", () => {
    const { router, calls } = setup(["th-claude"]);
    const answer = { id: BRIDGE_REQUEST, result: { decision: "accept" } };

    const routed = router.fromApp(encode(answer));

    expect(routed).toBeNull();
    expect(calls).toEqual([["answerRequest", answer]]);
  });
});

describe("thread/archive and thread/delete of a Claude thread", () => {
  const request = (method: string, threadId: string) =>
    encode({ id: 7, method, params: { threadId } });

  test.each([
    { name: "archive", method: "thread/archive", ended: "archived" },
    { name: "delete", method: "thread/delete", ended: "deleted" },
  ])(
    "passes the $name request as the same bytes and releases the thread once the server answers with success",
    async ({ method, ended }) => {
      const { router, calls } = setup(["th-claude"]);
      const line = request(method, "th-claude");
      const answer = encode({ id: 7, result: {} });

      const forwarded = router.fromApp(line);
      expect(calls).toEqual([]);
      const out = await router.fromServer(answer);

      expect(forwarded).toBe(line);
      expect(out).toBe(answer);
      expect(calls).toEqual([["releaseThread", "th-claude", ended]]);
    },
  );

  test.each([
    { name: "archive", method: "thread/archive" },
    { name: "delete", method: "thread/delete" },
  ])(
    "keeps the thread when the server refuses the $name",
    async ({ method }) => {
      const { router, calls } = setup(["th-claude"]);
      await router.fromApp(request(method, "th-claude"));
      const refusal = encode({
        id: 7,
        error: {
          code: -32600,
          message: "no rollout found for thread id th-claude",
        },
      });

      const out = await router.fromServer(refusal);

      expect(out).toBe(refusal);
      expect(calls).toEqual([]);
    },
  );

  test.each([
    { name: "archive", method: "thread/archive" },
    { name: "delete", method: "thread/delete" },
  ])(
    "leaves the $name of a thread that is not Claude's to the server alone",
    async ({ method }) => {
      const { router, calls } = setup(["th-claude"]);
      const line = request(method, "th-codex");

      const forwarded = router.fromApp(line);
      await router.fromServer(encode({ id: 7, result: {} }));

      expect(forwarded).toBe(line);
      expect(calls).toEqual([]);
    },
  );
});

describe("thread/unarchive of a Claude thread", () => {
  const request = (threadId: string) =>
    encode({ id: 7, method: "thread/unarchive", params: { threadId } });

  test("passes the request as the same bytes and restores the thread once the server answers with success", async () => {
    const { router, calls } = setup(["th-claude"]);
    const line = request("th-claude");
    const answer = encode({ id: 7, result: { thread: { id: "th-claude" } } });

    const forwarded = router.fromApp(line);
    expect(calls).toEqual([]);
    const out = await router.fromServer(answer);

    expect(forwarded).toBe(line);
    expect(out).toBe(answer);
    expect(calls).toEqual([["restoreThread", "th-claude"]]);
  });

  test("keeps the thread archived when the server refuses", async () => {
    const { router, calls } = setup(["th-claude"]);
    await router.fromApp(request("th-claude"));
    const refusal = encode({
      id: 7,
      error: { code: -32600, message: "no archived rollout found" },
    });

    const out = await router.fromServer(refusal);

    expect(out).toBe(refusal);
    expect(calls).toEqual([]);
  });

  test("leaves a thread that is not Claude's to the server alone", async () => {
    const { router, calls } = setup(["th-claude"]);
    const line = request("th-codex");

    const forwarded = router.fromApp(line);
    await router.fromServer(encode({ id: 7, result: {} }));

    expect(forwarded).toBe(line);
    expect(calls).toEqual([]);
  });
});

describe("thread/settings/update", () => {
  // The app sends its previous collaboration mode along with the model just picked, as observed with App 26.924.
  test("keeps the thread's model picked again over a stale collaboration mode", () => {
    const { router, calls } = setup(["th-claude"]);

    const forwarded = router.fromApp(
      settingsUpdate({
        model: CLAUDE,
        collaborationMode: {
          mode: "default",
          settings: { model: OTHER_CLAUDE },
        },
      }),
    );

    expect(parse(forwarded).params).toEqual({ threadId: "th-claude" });
    expect(calls).toEqual([["selectMode", "th-claude", "default"]]);
  });

  test("moves a Claude thread to another Claude model picked without telling the server", () => {
    const { router, calls } = setup(["th-claude"]);

    const forwarded = router.fromApp(settingsUpdate({ model: OTHER_CLAUDE }));

    expect(parse(forwarded).params).toEqual({ threadId: "th-claude" });
    expect(calls).toEqual([["changeModel", "th-claude", OTHER_CLAUDE]]);
  });

  test("refuses a Codex model in the collaboration mode alone on a Claude thread", () => {
    const { router, calls } = setup(["th-claude"]);
    const change = {
      collaborationMode: { mode: "default", settings: { model: "gpt-x" } },
    };

    expect(router.fromApp(settingsUpdate(change))).toBeNull();
    expect(calls.map(([name]) => name)).toEqual(["reject"]);
  });

  test("switches a Codex thread to Claude without telling the server", () => {
    const { router, calls } = setup();

    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    const forwarded = router.fromApp(settingsUpdate({ model: CLAUDE }));

    expect(parse(forwarded).params).toEqual({ threadId: "th-claude" });
    expect(calls).toEqual([
      ["adopt", "th-claude", { model: CLAUDE, cwd: "/fixture/work" }],
    ]);
  });

  test("returns a provisional Claude selection to Codex and forwards its next turn", () => {
    const { router, calls } = setup();
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    void router.fromApp(settingsUpdate({ model: CLAUDE, effort: "max" }));

    const update = settingsUpdate({
      model: "gpt-fixture",
      collaborationMode: { mode: "plan", settings: { model: CLAUDE } },
    });
    const forwarded = router.fromApp(update);
    const turn = encode({
      id: 9,
      method: "turn/start",
      params: {
        threadId: "th-claude",
        model: "gpt-fixture",
        input: [{ type: "text", text: "hello" }],
      },
    });

    expect(parse(forwarded).params).toEqual({
      threadId: "th-claude",
      model: "gpt-fixture",
    });
    expect(router.fromApp(turn)).toBe(turn);
    expect(calls).toContainEqual(["forgetSelection", "th-claude"]);
  });

  test.each([
    { name: "omitted", model: {} },
    { name: "explicit", model: { model: "gpt-fixture" } },
  ])(
    "forwards a $name Codex turn without stale Claude settings after undoing the selection",
    ({ model }) => {
      const { router, calls } = setup();
      void router.fromApp(
        encode({
          id: 3,
          method: "thread/start",
          params: { cwd: "/fixture/work" },
        }),
      );
      void router.fromServer(threadResponse(3, "th-claude"));
      void router.fromApp(settingsUpdate({ model: CLAUDE }));
      void router.fromApp(settingsUpdate({ model: "gpt-fixture" }));
      const turn = encode({
        id: 9,
        method: "turn/start",
        params: {
          threadId: "th-claude",
          ...model,
          effort: "max",
          collaborationMode: {
            mode: "plan",
            settings: { model: CLAUDE, reasoning_effort: "max" },
          },
          input: [{ type: "text", text: "hello" }],
        },
      });

      const forwarded = router.fromApp(turn);

      expect(parse(forwarded).params).toEqual({
        threadId: "th-claude",
        ...model,
        input: [{ type: "text", text: "hello" }],
      });
      expect(calls.map(([name]) => name)).not.toContain("startTurn");
    },
  );

  test("allows an explicit Claude selection again after undoing it", () => {
    const { router, calls } = setup();
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    void router.fromApp(settingsUpdate({ model: CLAUDE }));
    void router.fromApp(settingsUpdate({ model: "gpt-fixture" }));
    void router.fromApp(settingsUpdate({ model: CLAUDE }));
    const turn = encode({
      id: 9,
      method: "turn/start",
      params: {
        threadId: "th-claude",
        input: [{ type: "text", text: "hello" }],
      },
    });

    expect(router.fromApp(turn)).toBeNull();
    expect(calls.map(([name]) => name)).toContain("startTurn");
  });

  test("keeps the Codex choice after a rejected Cursor turn", async () => {
    const { router, calls } = setup();
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/resume",
        params: { threadId: "th-claude" },
      }),
    );
    await router.fromServer(threadResponse(3, "th-claude"));
    void router.fromApp(settingsUpdate({ model: CLAUDE }));
    void router.fromApp(settingsUpdate({ model: "gpt-fixture" }));
    const cursor = encode({
      id: 9,
      method: "turn/start",
      params: {
        threadId: "th-claude",
        model: "cursor-model",
        input: [{ type: "text", text: "hello" }],
      },
    });
    const stale = encode({
      id: 10,
      method: "turn/start",
      params: {
        threadId: "th-claude",
        collaborationMode: {
          mode: "default",
          settings: { model: CLAUDE, reasoning_effort: "max" },
        },
        input: [{ type: "text", text: "hello" }],
      },
    });

    expect(router.fromApp(cursor)).toBeNull();
    const forwarded = router.fromApp(stale);

    expect(parse(forwarded).params).toEqual({
      threadId: "th-claude",
      input: [{ type: "text", text: "hello" }],
    });
    expect(calls.map(([name]) => name)).not.toContain("startTurn");
  });

  test("refuses Codex settings while a direct Claude turn starts before the selection", async () => {
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { router, calls } = setup([], {
      turnChanged: (method) => (method === "turn/start" ? waiting : undefined),
    });
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    const turn = router.fromApp(
      encode({
        id: 9,
        method: "turn/start",
        params: {
          threadId: "th-claude",
          model: CLAUDE,
          input: [{ type: "text", text: "hello" }],
        },
      }),
    );
    void router.fromApp(settingsUpdate({ model: CLAUDE }));

    expect(router.fromApp(settingsUpdate({ model: "gpt-fixture" }))).toBeNull();
    release();
    expect(await turn).toBeNull();
    expect(router.fromApp(settingsUpdate({ model: "gpt-fixture" }))).toBeNull();
    expect(calls.map(([name]) => name)).not.toContain("forgetSelection");
  });

  test("allows undoing a selection after a direct Claude turn is rejected", async () => {
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { router } = setup([], {
      startRefusal: "unsupported_input",
      turnChanged: (method) => (method === "turn/start" ? waiting : undefined),
    });
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    const turn = router.fromApp(
      encode({
        id: 9,
        method: "turn/start",
        params: {
          threadId: "th-claude",
          model: CLAUDE,
          input: [{ type: "text", text: "hello" }],
        },
      }),
    );
    void router.fromApp(settingsUpdate({ model: CLAUDE }));
    release();
    await turn;

    expect(
      router.fromApp(settingsUpdate({ model: "gpt-fixture" })),
    ).not.toBeNull();
  });

  test("keeps a provisional Claude selection when a model is omitted from the first turn", () => {
    const { router, calls } = setup();
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    void router.fromApp(settingsUpdate({ model: CLAUDE }));

    const turn = encode({
      id: 9,
      method: "turn/start",
      params: {
        threadId: "th-claude",
        input: [{ type: "text", text: "hello" }],
      },
    });
    expect(router.fromApp(turn)).toBeNull();
    expect(calls.map(([name]) => name)).toContain("startTurn");
    expect(router.fromApp(settingsUpdate({ model: "gpt-fixture" }))).toBeNull();
    expect(calls.map(([name]) => name)).toContain("reject");
  });

  test("reopens a provisional selection without replacing the Codex history or accepting stale settings", async () => {
    const { router, calls } = setup();
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    void router.fromApp(settingsUpdate({ model: CLAUDE }));
    const resume = encode({
      id: 4,
      method: "thread/resume",
      params: { threadId: "th-claude", model: "gpt-fixture" },
    });
    const forwarded = await router.fromApp(resume);
    const response = parse(threadResponse(4, "th-claude"));
    response.result.thread.turns = [{ id: "codex-turn", items: [] }];

    const reopened = parse(await router.fromServer(encode(response)));

    expect(parse(forwarded).params).toEqual({ threadId: "th-claude" });
    expect(reopened.result.model).toBe(CLAUDE);
    expect(reopened.result.thread.turns).toEqual([
      { id: "codex-turn", items: [] },
    ]);
    expect(calls.map(([name]) => name)).not.toContain("reject");
    expect(
      router.fromApp(settingsUpdate({ model: "gpt-fixture" })),
    ).not.toBeNull();
  });

  test("leaves reads and ordinary forks of a provisionally selected thread to Codex", () => {
    const { router } = setup();
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    void router.fromApp(settingsUpdate({ model: CLAUDE }));
    const read = encode({
      id: 4,
      method: "thread/read",
      params: { threadId: "th-claude", includeTurns: true },
    });
    const fork = encode({
      id: 5,
      method: "thread/fork",
      params: { threadId: "th-claude" },
    });

    expect(router.fromApp(read)).toBe(read);
    expect(router.fromApp(fork)).toBe(fork);
  });

  test("refuses a Codex selection while a Claude turn is starting", async () => {
    let release = () => {};
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { router, calls } = setup([], {
      turnChanged: (method) => (method === "turn/start" ? waiting : undefined),
    });
    void router.fromApp(
      encode({
        id: 3,
        method: "thread/start",
        params: { cwd: "/fixture/work" },
      }),
    );
    void router.fromServer(threadResponse(3, "th-claude"));
    void router.fromApp(settingsUpdate({ model: CLAUDE }));
    const turn = router.fromApp(
      encode({
        id: 9,
        method: "turn/start",
        params: {
          threadId: "th-claude",
          input: [{ type: "text", text: "hello" }],
        },
      }),
    );

    expect(router.fromApp(settingsUpdate({ model: "gpt-fixture" }))).toBeNull();
    release();
    expect(await turn).toBeNull();
    expect(calls.map(([name]) => name)).toContain("startTurn");
    expect(calls.map(([name]) => name)).not.toContain("forgetSelection");
  });

  test.each([
    { name: "a model", change: { model: "gpt-fixture" } },
    { name: "an effort", change: { effort: "high" } },
  ])(
    "leaves $name picked on a Codex thread to the server as the same bytes",
    ({ change }) => {
      const { router } = setup();
      const line = settingsUpdate(change);

      expect(router.fromApp(line)).toEqual(line);
    },
  );

  test("keeps a Claude thread's effort from the server", () => {
    const { router, calls } = setup(["th-claude"]);

    const forwarded = router.fromApp(
      settingsUpdate({ effort: "max", approvalPolicy: "never" }),
    );

    expect(parse(forwarded).params).toEqual({
      threadId: "th-claude",
      approvalPolicy: "never",
    });
    expect(calls).toEqual([["selectEffort", "th-claude", "max"]]);
  });

  test("reads a Claude thread's effort from the collaboration mode when the update has none", () => {
    const { router, calls } = setup(["th-claude"]);

    void router.fromApp(
      settingsUpdate({
        collaborationMode: {
          mode: "default",
          settings: { model: CLAUDE, reasoning_effort: "xhigh" },
        },
      }),
    );

    expect(calls).toContainEqual(["selectEffort", "th-claude", "xhigh"]);
  });

  test("reports the Claude model on resume even when the history mentions the settings notice", async () => {
    const { router } = setup(["th-claude"]);

    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: { threadId: "th-claude" },
      }),
    );
    const response = parse(threadResponse(4, "th-claude"));
    response.result.thread.preview = "about thread/settings/updated";
    const out = parse(await router.fromServer(encode(response)));

    expect(out.result.model).toBe(CLAUDE);
  });

  test("keeps plan mode picked for a Claude thread from the server", async () => {
    const { router, calls } = setup(["th-claude"]);

    const forwarded = router.fromApp(
      settingsUpdate({
        collaborationMode: { mode: "plan", settings: { model: CLAUDE } },
      }),
    );
    const out = parse(await router.fromServer(settingsNotice()));

    expect(parse(forwarded).params).toEqual({ threadId: "th-claude" });
    expect(calls).toEqual([["selectMode", "th-claude", "plan"]]);
    expect(out.params.threadSettings.collaborationMode.mode).toBe("plan");
  });

  test.each([
    {
      name: "an effort picked",
      change: { effort: "max" },
      model: CLAUDE,
      expected: "max",
    },
    {
      name: "a model without effort",
      change: { model: "claude-haiku-4-5" },
      model: "claude-haiku-4-5",
      expected: "medium",
    },
  ])(
    "reports the model and the level a Claude thread with $name runs at in the settings notice",
    async ({ change, model, expected }) => {
      const { router } = setup(["th-claude"]);
      await router.fromApp(settingsUpdate(change));

      const out = parse(await router.fromServer(settingsNotice()));

      const settings = out.params.threadSettings;
      expect({
        model: settings.model,
        effort: settings.effort,
        collaborationModel: settings.collaborationMode.settings.model,
        collaborationEffort:
          settings.collaborationMode.settings.reasoning_effort,
      }).toEqual({
        model,
        effort: expected,
        collaborationModel: model,
        collaborationEffort: expected,
      });
    },
  );

  test("leaves the settings notice of a Codex thread as the same bytes", async () => {
    const { router } = setup(["th-claude"]);
    const notice = encode({
      method: "thread/settings/updated",
      params: {
        threadId: "th-codex",
        threadSettings: { model: "gpt-fixture", effort: "ultra" },
      },
    });

    expect(await router.fromServer(notice)).toEqual(notice);
  });
});

describe("Claude thread history", () => {
  test("resumes a Claude thread with an initial page and cursors the app can page back through without the server", async () => {
    const { router, reads, sent } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });

    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: {
          threadId: "th-claude",
          excludeTurns: true,
          initialTurnsPage: {
            limit: 1,
            itemsView: "full",
            sortDirection: "desc",
          },
        },
      }),
    );
    const out = parse(await router.fromServer(threadResponse(4, "th-claude")));
    const askTurns = async (id: number, cursor: string | null) => {
      const forwarded = router.fromApp(
        encode({
          id,
          method: "thread/turns/list",
          params: {
            threadId: "th-claude",
            cursor,
            limit: 1,
            itemsView: "notLoaded",
          },
        }),
      );
      await Bun.sleep(0);
      return { forwarded, page: responseTo(sent, id).result };
    };

    const opening = out.result.turnsBackwardsCursor;
    const newest = await askTurns(10, opening);
    const older = await askTurns(11, newest.page.nextCursor);
    await router.fromApp(
      encode({
        id: 20,
        method: "thread/turns/list",
        params: {
          threadId: "th-claude",
          cursor: out.result.initialTurnsPage.nextCursor,
        },
      }),
    );
    await Bun.sleep(0);

    expect(reads[0]).toBe("session-th-claude");
    expect(out.result.model).toBe(CLAUDE);
    expect(out.result.thread).not.toHaveProperty("turns");
    expect(typeof opening).toBe("string");
    expect(
      out.result.initialTurnsPage.data.map((turn: { id: string }) => turn.id),
    ).toEqual(["harnexus-history-u2"]);
    expect([newest.page.data, older.page.data]).toEqual([
      [
        expect.objectContaining({
          id: "harnexus-history-u2",
          itemsView: "notLoaded",
          items: [],
        }),
      ],
      [
        expect.objectContaining({
          id: "harnexus-history-u1",
          itemsView: "notLoaded",
          items: [],
        }),
      ],
    ]);
    expect(older.page.nextCursor).toBeNull();
    expect([newest.forwarded, older.forwarded]).toEqual([null, null]);
    expect(
      responseTo(sent, 20).result.data.map((turn: { id: string }) => turn.id),
    ).toEqual(["harnexus-history-u1"]);
  });

  test("resumes a Claude thread with an item cursor that starts from the thread's newest item", async () => {
    const { router, sent } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });

    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: { threadId: "th-claude", excludeTurns: true },
      }),
    );
    const out = parse(await router.fromServer(threadResponse(4, "th-claude")));
    await router.fromApp(
      encode({
        id: 5,
        method: "thread/items/list",
        params: {
          threadId: "th-claude",
          cursor: out.result.itemsBackwardsCursor,
          sortDirection: "desc",
        },
      }),
    );
    await Bun.sleep(0);

    const items = responseTo(sent, 5).result.data;
    expect(items[0]).toMatchObject({ item: { text: "welcome" } });
    expect(items.map((entry: { turnId: string }) => entry.turnId)).toEqual([
      "harnexus-history-u2",
      "harnexus-history-u2",
      "harnexus-history-u1",
      "harnexus-history-u1",
      "harnexus-history-u1",
      "harnexus-history-u1",
    ]);
  });

  test("fills the thread's turns when the resume asks for the whole history", async () => {
    const { router } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });

    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: { threadId: "th-claude" },
      }),
    );
    const out = parse(await router.fromServer(threadResponse(4, "th-claude")));

    expect(
      out.result.thread.turns.map((turn: { id: string; itemsView: string }) => [
        turn.id,
        turn.itemsView,
      ]),
    ).toEqual([
      ["harnexus-history-u1", "full"],
      ["harnexus-history-u2", "full"],
    ]);
    expect(out.result).not.toHaveProperty("initialTurnsPage");
  });

  test("keeps the pick for the next resume when the server fails one", async () => {
    const { router, picked } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });
    picked.add("th-claude");
    const resume = (id: number) =>
      router.fromApp(
        encode({
          id,
          method: "thread/resume",
          params: { threadId: "th-claude", excludeTurns: true },
        }),
      );

    await resume(4);
    await router.fromServer(
      encode({ id: 4, error: { code: -32600, message: "not loaded" } }),
    );
    await resume(5);
    const out = parse(await router.fromServer(threadResponse(5, "th-claude")));

    expect(out.result.thread.turns).toHaveLength(2);
  });

  test("fills the turns of the first resume after a conversation was picked, though the app excludes them", async () => {
    const { router, picked } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });
    picked.add("th-claude");
    const resume = async (id: number) => {
      await router.fromApp(
        encode({
          id,
          method: "thread/resume",
          params: { threadId: "th-claude", excludeTurns: true },
        }),
      );
      return router.fromServer(threadResponse(id, "th-claude"));
    };

    const first = parse(await resume(4));
    const second = parse(await resume(5));

    expect(first.result.thread.turns).toHaveLength(2);
    expect(typeof first.result.turnsBackwardsCursor).toBe("string");
    expect(second.result.thread).not.toHaveProperty("turns");
  });

  test("logs the shape of the resume request and how many turns answered it, without the conversation", async () => {
    const { router, events } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });

    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: { threadId: "th-claude", excludeTurns: true },
      }),
    );
    await router.fromServer(threadResponse(4, "th-claude"));
    await router.fromApp(
      encode({
        id: 5,
        method: "thread/read",
        params: { threadId: "th-claude", includeTurns: true },
      }),
    );
    await router.fromServer(threadResponse(5, "th-claude"));

    expect(events).toEqual([
      {
        event: "claude_history_served",
        method: "thread/resume",
        thread: "th-claud",
        excludeTurns: true,
        initialPage: false,
        picked: false,
        turns: 2,
        newest: "harnexus-history-u2",
      },
      {
        event: "claude_history_served",
        method: "thread/read",
        thread: "th-claud",
        excludeTurns: false,
        initialPage: false,
        picked: false,
        turns: 2,
        newest: "harnexus-history-u2",
      },
    ]);
  });

  test("passes the resume response with the Claude model alone when the record cannot be read", async () => {
    const { router, events } = setup(["th-claude"], {
      records: {
        "th-claude": "unreadable",
      },
    });

    await router.fromApp(
      encode({
        id: 4,
        method: "thread/resume",
        params: {
          threadId: "th-claude",
          excludeTurns: true,
          initialTurnsPage: {},
        },
      }),
    );
    const out = parse(await router.fromServer(threadResponse(4, "th-claude")));

    expect(out.result.model).toBe(CLAUDE);
    expect(out.result).not.toHaveProperty("turnsBackwardsCursor");
    expect(events).toEqual([
      { event: "claude_history_unreadable", error: "ClaudeRecordUnreadable" },
    ]);
  });

  test.each([
    { name: "thread/turns/list", params: { threadId: "codex" } },
    { name: "thread/read", params: { threadId: "codex", includeTurns: true } },
  ])(
    "leaves $name of a Codex thread to the server",
    async ({ name, params }) => {
      const { router, sent, reads } = setup(["th-claude"], {
        records: {
          "th-claude": conversation(),
        },
      });
      const request = encode({ id: 7, method: name, params });
      const response = threadResponse(7, "codex");

      const routed = router.fromApp(request);
      const answered = await router.fromServer(response);

      expect(routed).toEqual(request);
      expect(answered).toEqual(response);
      expect({ sent, reads }).toEqual({ sent: [], reads: [] });
    },
  );

  test.each([
    { method: "thread/turns/list" },
    { method: "thread/items/list" },
    { method: "thread/timeline/list" },
  ])(
    "answers $method of a Claude thread itself instead of forwarding it",
    async ({ method }) => {
      const { router, sent } = setup(["th-claude"], {
        records: { "th-claude": conversation() },
      });

      const routed = router.fromApp(
        encode({ id: 7, method, params: { threadId: "th-claude" } }),
      );
      await until(() => responseTo(sent, 7) !== null);

      expect(routed).toBeNull();
      expect(responseTo(sent, 7)).toMatchObject({
        id: 7,
        result: { data: expect.any(Array) },
      });
    },
  );
});

describe("a Claude thread with a running turn", () => {
  test("reads the running turn in progress under its live id, then completed once it ends", async () => {
    const { router, live } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });
    const read = async (id: number) => {
      await router.fromApp(
        encode({
          id,
          method: "thread/read",
          params: { threadId: "th-claude", includeTurns: true },
        }),
      );
      return parse(await router.fromServer(idleThread(id)));
    };

    live.set("th-claude", LIVE);
    const running = await read(6);
    live.delete("th-claude");
    const ended = await read(7);

    expect(running.result.thread.status).toEqual({
      type: "active",
      activeFlags: [],
    });
    expect(running.result.thread.turns.map(statusOf)).toEqual([
      ["harnexus-history-u1", "completed", false],
      ["harnexus-turn-live", "inProgress", true],
    ]);
    expect(running.result.thread.turns[1].items).toMatchObject([
      { type: "userMessage" },
      { type: "agentMessage", text: "welcome" },
    ]);
    expect(ended.result.thread.status).toEqual({ type: "idle" });
    expect(ended.result.thread.turns.map(statusOf)).toEqual([
      ["harnexus-history-u1", "completed", false],
      ["harnexus-history-u2", "completed", false],
    ]);
  });

  test.each([
    {
      name: "a read without turns",
      method: "thread/read",
      params: { includeTurns: false },
    },
    { name: "a resume", method: "thread/resume", params: {} },
  ])("reports the thread active on $name", async ({ method, params }) => {
    const { router, live } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });
    live.set("th-claude", LIVE);

    await router.fromApp(
      encode({ id: 9, method, params: { threadId: "th-claude", ...params } }),
    );
    const out = parse(await router.fromServer(idleThread(9)));

    expect(out.result.thread.status).toEqual({
      type: "active",
      activeFlags: [],
    });
  });

  test("folds the turns a steer opened into the running turn", async () => {
    const { router, live } = setup(["th-claude"], {
      records: {
        "th-claude": [
          ...conversation(),
          prompt("u3", "also this", "2026-09-27T00:01:05.000Z"),
          reply(
            "a5",
            "m4",
            text("on it"),
            "tool_use",
            "2026-09-27T00:01:06.000Z",
          ),
        ],
      },
    });
    live.set("th-claude", LIVE);

    await router.fromApp(
      encode({
        id: 6,
        method: "thread/read",
        params: { threadId: "th-claude", includeTurns: true },
      }),
    );
    const out = parse(await router.fromServer(idleThread(6)));
    const turns = out.result.thread.turns;

    expect(turns.map(statusOf)).toEqual([
      ["harnexus-history-u1", "completed", false],
      ["harnexus-turn-live", "inProgress", true],
    ]);
    expect(turns[1].startedAt).toBe(
      Date.parse("2026-09-27T00:01:00.000Z") / 1000,
    );
    expect(turns[1].items).toMatchObject([
      { type: "userMessage" },
      { type: "agentMessage", text: "welcome" },
      { type: "userMessage" },
      { type: "agentMessage", text: "on it" },
    ]);
  });

  test("reads a turn that ended while the server answered as completed", async () => {
    const { router, live } = setup(["th-claude"], {
      records: {
        "th-claude": conversation(),
      },
    });
    live.set("th-claude", LIVE);

    await router.fromApp(
      encode({
        id: 6,
        method: "thread/read",
        params: { threadId: "th-claude", includeTurns: true },
      }),
    );
    await Bun.sleep(0);
    live.delete("th-claude");
    const out = parse(await router.fromServer(idleThread(6)));

    expect(out.result.thread.status).toEqual({ type: "idle" });
    expect(out.result.thread.turns.map(statusOf).at(-1)).toEqual([
      "harnexus-history-u2",
      "completed",
      false,
    ]);
  });

  test("passes a read without turns unchanged while no turn runs", async () => {
    const { router } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    const answer = idleThread(9);

    await router.fromApp(
      encode({
        id: 9,
        method: "thread/read",
        params: { threadId: "th-claude", includeTurns: false },
      }),
    );

    expect(await router.fromServer(answer)).toBe(answer);
  });
});

describe("turn changes from the server", () => {
  test("marks an overlapping resume only until the earlier native starts answer", async () => {
    const starts: Record<string, unknown>[] = [];
    const { router } = setup([], {
      observeProgress: (method, params) => {
        if (method === "turn/start")
          starts.push(params as Record<string, unknown>);
      },
    });
    const request = (id: number) =>
      encode({
        id,
        method: "turn/start",
        params: {
          threadId: "th-codex",
          turnTrigger: "resume_interrupted_task",
          input: [],
        },
      });
    await router.fromApp(request(1));
    await router.fromApp(request(2));
    await router.fromServer(
      encode({ id: 1, error: { code: -1, message: "rejected" } }),
    );
    await router.fromServer(
      encode({ id: 2, error: { code: -1, message: "rejected" } }),
    );
    await router.fromApp(request(3));
    expect(starts.map((start) => start.overlapping)).toEqual([
      false,
      true,
      false,
    ]);
  });

  test("passes a resume request, actual turn start and matching response to the observer", async () => {
    const seen: [string, unknown][] = [];
    const { router } = setup([], {
      observeProgress: (method, params) => seen.push([method, params]),
    });
    const start = encode({
      id: 1,
      method: "turn/start",
      params: {
        threadId: "th-codex",
        turnTrigger: "resume_interrupted_task",
        input: [],
      },
    });
    const notification = encode({
      method: "turn/started",
      params: { threadId: "th-codex", turn: { id: "turn" } },
    });
    const response = encode({ id: 1, result: { turn: { id: "turn" } } });
    expect(await router.fromApp(start)).toEqual(start);
    expect(await router.fromServer(notification)).toEqual(notification);
    expect(await router.fromServer(response)).toEqual(response);
    expect(seen).toEqual([
      [
        "turn/start",
        {
          threadId: "th-codex",
          turnTrigger: "resume_interrupted_task",
          input: [],
          requestId: 1,
          bridge: false,
          overlapping: false,
        },
      ],
      ["turn/started", { threadId: "th-codex", turn: { id: "turn" } }],
      ["turn/accepted", { threadId: "th-codex", requestId: 1, turnId: "turn" }],
    ]);
  });

  test("correlates native turn responses and forwards late receipts without changing wire messages", async () => {
    const seen: [string, unknown][] = [];
    const { router } = setup([], {
      turnChanged: (method, params) => seen.push([method, params]),
    });
    const threadId = "th-codex";
    for (const id of [1, 2]) {
      const start = encode({
        id,
        method: "turn/start",
        params: { threadId, turnTrigger: "app_tool_send_message", input: [] },
      });
      expect(await router.fromApp(start)).toEqual(start);
      const answer = encode(
        id === 1
          ? { id, result: { turn: { id: "turn" } } }
          : { id, error: { code: -1, message: "failed" } },
      );
      expect(await router.fromServer(answer)).toEqual(answer);
    }

    const receipt = encode({
      method: "thread/readState/changed",
      params: { threadId },
    });
    expect(await router.fromServer(receipt)).toEqual(receipt);
    expect(seen.filter(([method]) => method !== "turn/start")).toEqual([
      ["turn/accepted", { threadId, requestId: 1, turnId: "turn" }],
      ["turn/rejected", { threadId, requestId: 2 }],
      ["thread/readState/changed", { threadId }],
    ]);
  });

  test("hands a Codex thread's turn start and completion to the autonomy gateway unchanged", async () => {
    const seen: [string, unknown][] = [];
    const { router } = setup([], {
      turnChanged: (method, params) => seen.push([method, params]),
    });
    const started = encode({
      method: "turn/started",
      params: {
        threadId: "th-codex",
        turn: { id: "t1", status: "inProgress" },
      },
    });
    const completed = encode({
      method: "turn/completed",
      params: { threadId: "th-codex", turn: { id: "t1", status: "completed" } },
    });

    expect(await router.fromServer(started)).toEqual(started);
    expect(await router.fromServer(completed)).toEqual(completed);
    expect(seen.map(([method]) => method)).toEqual([
      "turn/started",
      "turn/completed",
    ]);
    expect(seen[1]?.[1]).toEqual({
      threadId: "th-codex",
      turn: { id: "t1", status: "completed" },
    });
  });
});

const idleThread = (id: number) =>
  encode({
    id,
    result: {
      thread: {
        id: "th-claude",
        model: "gpt-fixture",
        cwd: "/fixture/work",
        status: { type: "idle" },
      },
      model: "gpt-fixture",
      cwd: "/fixture/work",
    },
  });

const CLAUDE = "claude-sonnet-5";

const delegatedTurn = (asked: object) =>
  encode({
    id: 9,
    method: "turn/start",
    params: {
      threadId: "th-worker",
      input: [],
      ...asked,
      toolOutput: {
        name: "create_thread",
        namespace: "codex_app",
        output: "<source_thread_id>th-codex</source_thread_id>",
      },
    },
  });
const VERIFIED_AGENT = "Codex Desktop/0.158.0-alpha.2.1 (Mac OS 26.5.1; arm64)";
const UNVERIFIED_AGENT = "Codex Desktop/0.159.0 (Mac OS 26.5.1; arm64)";

const initializeAnswer = (userAgent: string) =>
  encode({ id: 1, result: { userAgent, codexHome: "/fixture/.codex" } });
const BRIDGE_REQUEST = "harnexus-1";

const settingsNotice = () =>
  encode({
    method: "thread/settings/updated",
    params: {
      threadId: "th-claude",
      threadSettings: {
        model: "gpt-fixture",
        effort: "low",
        collaborationMode: {
          mode: "default",
          settings: { model: "gpt-fixture", reasoning_effort: "low" },
        },
      },
    },
  });
const OTHER_CLAUDE = "claude-opus-5-5";

describe("side chats of a Cursor thread moved to Codex", () => {
  test("waits for a Codex choice when the inherited model is Cursor", async () => {
    const { router, injects } = setup([], {
      cursorThreads: ["th-main"],
      cursorHistory: fixtureCursorHistory(),
    });
    const fork = encode({
      id: 9,
      method: "thread/fork",
      params: { threadId: "th-main", ephemeral: true },
    });
    expect(await router.fromApp(fork)).not.toBeNull();
    expect(
      parse(await router.fromServer(threadResponse(9, "th-side"))).result.model,
    ).toBe("cursor-model");
    const beforeChoice = encode({
      id: 10,
      method: "turn/start",
      params: { threadId: "th-side", input: [] },
    });
    expect(await router.fromApp(beforeChoice)).toBeNull();
    expect(injects).toEqual([]);
    const update = encode({
      id: 11,
      method: "thread/settings/update",
      params: { threadId: "th-side", model: "gpt-fixture" },
    });
    expect(await router.fromApp(update)).toEqual(update);
    expect(await router.fromApp(beforeChoice)).toEqual(beforeChoice);
    expect(injects.map(([id]) => id)).toEqual(["th-side"]);
  });

  test.each([
    { name: "normal", params: {} },
    { name: "historical", params: { ephemeral: true, beforeTurnId: "old" } },
  ])("refuses a $name fork of a Cursor thread", async ({ params }) => {
    const { router } = setup([], {
      cursorThreads: ["th-main"],
      cursorHistory: fixtureCursorHistory(),
    });
    expect(
      await router.fromApp(
        encode({
          id: 20,
          method: "thread/fork",
          params: { threadId: "th-main", ...params },
        }),
      ),
    ).toBeNull();
  });

  test("allows a side chat with an explicitly selected Codex model", async () => {
    const { router } = setup([], {
      cursorThreads: ["th-main"],
      cursorHistory: fixtureCursorHistory(),
    });
    const fork = encode({
      id: 9,
      method: "thread/fork",
      params: {
        threadId: "th-main",
        ephemeral: true,
        model: "gpt-fixture",
        collaborationMode: { settings: { model: "cursor-model" } },
      },
    });
    expect(parse(await router.fromApp(fork)).params).toEqual({
      threadId: "th-main",
      ephemeral: true,
      model: "gpt-fixture",
    });
    await router.fromServer(threadResponse(9, "th-side"));
    const first = encode({
      id: 10,
      method: "turn/start",
      params: { threadId: "th-side", model: "gpt-fixture", input: [] },
    });
    expect(await router.fromApp(first)).toEqual(first);
  });
});

const fixtureCursorHistory = (): NonNullable<
  Parameters<typeof createSideChats>[0]["cursorHistory"]
> => ({
  capture: async () =>
    Result.ok({
      threadId: "th-main",
      cwd: "/fixture/work",
      model: "cursor-model",
      identity: { loginId: "login", userId: 1, teamId: 2 },
      agentId: "agent",
      runIds: ["run"],
    }),
  answers: async () => Result.ok(["answer"]),
  hasRuns: async () => Result.ok(true),
});

describe("side chats of a Claude thread moved to Codex", () => {
  test("opens a side chat picked on Codex as a Codex thread and hands it the conversation with its first message", async () => {
    const { router, calls, injects } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    const fork = sideChatFork({ model: "gpt-fixture" });
    const response = threadResponse(9, "th-side");

    const forwarded = await router.fromApp(fork);
    const opened = await router.fromServer(response);
    const first = sideChatTurn({ model: "gpt-fixture" });
    const started = await router.fromApp(first);

    expect(forwarded).toBe(fork);
    expect(opened).toBe(response);
    expect(started).toBe(first);
    expect(calls.map(([name]) => name)).toEqual(["dropFork"]);
    expect(injects.map(([threadId]) => threadId)).toEqual(["th-side"]);
    expect(JSON.stringify(injects[0]?.[1])).toContain("list the files");
  });

  test("still refuses a fork on a Codex model that is no side chat", async () => {
    const { router, events } = setup(["th-claude"]);

    const forwarded = await router.fromApp(
      encode({
        id: 9,
        method: "thread/fork",
        params: { threadId: "th-claude", model: "gpt-fixture" },
      }),
    );

    expect(forwarded).toBeNull();
    expect(events).toContainEqual({
      event: "claude_request_refused",
      method: "thread/fork",
      reason: "codex_model",
    });
  });

  test("moves a Claude side chat to Codex when its first message picks a Codex model", async () => {
    const { router, calls, injects } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    await router.fromApp(sideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    const first = sideChatTurn({ model: "gpt-fixture" });
    const next = sideChatTurn({});

    const started = await router.fromApp(first);
    const continued = router.fromApp(next);

    expect(started).toBe(first);
    expect(continued).toBe(next);
    expect(calls.map(([name]) => name)).toEqual(["adoptFork", "dropFork"]);
    expect(injects).toHaveLength(1);
  });

  test("forwards nothing for a first message whose hand-over the server rejected", async () => {
    const { router, calls, events } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
      injected: [Result.err(REJECTED)],
    });
    await router.fromApp(sideChatFork({ model: "gpt-fixture" }));
    await router.fromServer(threadResponse(9, "th-side"));

    const started = await router.fromApp(sideChatTurn({}));

    expect(started).toBeNull();
    expect(calls.map(([name, , message]) => [name, message])).toEqual([
      ["reject", refusalMessage("side_chat_not_briefed")],
    ]);
    expect(events).toContainEqual({
      event: "claude_request_refused",
      method: "turn/start",
      reason: "side_chat_not_briefed",
    });
  });

  test("refuses steering a side chat whose hand-over has an unknown outcome", async () => {
    const { router, calls } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
      injected: [Result.err(UNANSWERED)],
    });
    await router.fromApp(sideChatFork({ model: "gpt-fixture" }));
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(sideChatTurn({}));

    const steered = router.fromApp(
      encode({
        id: 11,
        method: "turn/steer",
        params: { threadId: "th-side", expectedTurnId: "turn-1" },
      }),
    );

    expect(steered).toBeNull();
    expect(calls.map(([, , message]) => message)).toEqual([
      refusalMessage("side_chat_stopped"),
      refusalMessage("side_chat_stopped"),
    ]);
  });

  test("lets the server take and report a Codex model picked in a Claude side chat before its first message", async () => {
    const { router, calls } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    await router.fromApp(sideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    const update = encode({
      id: 12,
      method: "thread/settings/update",
      params: { threadId: "th-side", model: "gpt-fixture" },
    });
    const updated = encode({
      method: "thread/settings/updated",
      params: { threadId: "th-side", threadSettings: { model: "gpt-fixture" } },
    });

    expect(router.fromApp(update)).toBe(update);
    expect(router.fromServer(updated)).toBe(updated);
    expect(calls.map(([name]) => name)).toEqual(["adoptFork"]);
  });
});

describe("saved side chats of a Claude thread moved to Codex", () => {
  test("lets the server take and report a Codex model picked before the first message instead of refusing it as on a Claude thread", async () => {
    const { router, calls, events } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    await router.fromApp(savedSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    const update = encode({
      id: 12,
      method: "thread/settings/update",
      params: { threadId: "th-side", model: "gpt-fixture" },
    });
    const updated = encode({
      method: "thread/settings/updated",
      params: { threadId: "th-side", threadSettings: { model: "gpt-fixture" } },
    });

    expect(router.fromApp(update)).toBe(update);
    expect(router.fromServer(updated)).toBe(updated);
    expect(calls.map(([name]) => name)).toEqual(["adoptFork"]);
    expect(events).toEqual([]);
  });

  test("runs the first message on the Claude model it requests after Codex was previously picked", async () => {
    const { router, calls, injects } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    await router.fromApp(savedSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    const pickCodex = encode({
      id: 12,
      method: "thread/settings/update",
      params: { threadId: "th-side", model: "gpt-fixture" },
    });
    expect(router.fromApp(pickCodex)).toBe(pickCodex);
    const first = sideChatTurn({ model: CLAUDE });

    const started = await router.fromApp(first);

    expect(started).toBeNull();
    expect(calls.map(([name]) => name)).toEqual(["adoptFork", "startTurn"]);
    expect(injects).toEqual([]);
  });

  test("hands the conversation up to the fork to the side chat with its first message and then leaves it to Codex", async () => {
    const { router, calls, injects } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    await router.fromApp(savedSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(
      encode({
        id: 12,
        method: "thread/settings/update",
        params: { threadId: "th-side", model: "gpt-fixture" },
      }),
    );
    const first = sideChatTurn({ model: "gpt-fixture" });
    const next = sideChatTurn({});

    const started = await router.fromApp(first);
    const continued = router.fromApp(next);

    expect(started).toBe(first);
    expect(continued).toBe(next);
    expect(calls.map(([name]) => name)).toEqual(["adoptFork", "dropFork"]);
    expect(injects.map(([threadId]) => threadId)).toEqual(["th-side"]);
    expect(JSON.stringify(injects[0]?.[1])).toContain("list the files");
  });

  test("reopens a side chat picked on Codex on that model, which a Claude thread would refuse, and shows it in place of Claude's", async () => {
    const { router, events } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    await router.fromApp(savedSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(
      encode({
        id: 12,
        method: "thread/settings/update",
        params: { threadId: "th-side", model: "gpt-fixture" },
      }),
    );
    const resume = encode({
      id: 13,
      method: "thread/resume",
      params: { threadId: "th-side", model: "gpt-fixture" },
    });

    const forwarded = await router.fromApp(resume);
    const reopened = parse(
      await router.fromServer(
        encode({
          id: 13,
          result: {
            thread: { id: "th-side", model: CLAUDE, cwd: "/fixture/work" },
            model: CLAUDE,
            cwd: "/fixture/work",
          },
        }),
      ),
    );

    expect(forwarded).toBe(resume);
    expect(reopened.result.model).toBe("gpt-fixture");
    expect(reopened.result.thread.model).toBe("gpt-fixture");
    expect(events).toEqual([]);
  });

  test("saves the side chat with where the main conversation stood and drops it once it moved to Codex", async () => {
    const { router, sideChatStore } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });

    await router.fromApp(
      savedSideChatFork({ developerInstructions: SIDE_CHAT_INSTRUCTIONS }),
    );
    await router.fromServer(threadResponse(9, "th-side"));
    await until(() => sideChatStore.all().length === 1);

    expect(sideChatStore.all()).toEqual([
      {
        threadId: "th-side",
        claude: { model: CLAUDE, cwd: "/fixture/work" },
        point: expect.objectContaining({ sessionId: "session-th-claude" }),
        instructions: SIDE_CHAT_INSTRUCTIONS,
        choice: null,
        stopped: false,
      },
    ]);

    await router.fromApp(sideChatTurn({ model: "gpt-fixture" }));
    await until(() => sideChatStore.all().length === 0);

    expect(sideChatStore.all()).toEqual([]);
  });

  test("saves a side chat opened on Codex without a Claude thread and hands it the conversation with its first message", async () => {
    const { router, calls, injects, sideChatStore } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });

    await router.fromApp(savedSideChatFork({ model: "gpt-fixture" }));
    await router.fromServer(threadResponse(9, "th-side"));
    await until(() => sideChatStore.all().length === 1);
    const savedSideChat = sideChatStore.all()[0];
    const savedClaude =
      savedSideChat && "claude" in savedSideChat
        ? savedSideChat.claude
        : undefined;
    const first = sideChatTurn({ model: "gpt-fixture" });
    const started = await router.fromApp(first);

    expect(savedClaude).toBeNull();
    expect(started).toBe(first);
    expect(calls.map(([name]) => name)).toEqual(["dropFork"]);
    expect(injects).toHaveLength(1);
  });

  test("still refuses a Codex model picked in a branch of a Claude thread that is no side chat", async () => {
    const { router, events, sideChatStore } = setup(["th-claude"], {
      records: { "th-claude": conversation() },
    });
    await router.fromApp(
      encode({
        id: 9,
        method: "thread/fork",
        params: { threadId: "th-claude" },
      }),
    );
    await router.fromServer(threadResponse(9, "th-side"));

    const update = await router.fromApp(
      encode({
        id: 12,
        method: "thread/settings/update",
        params: { threadId: "th-side", model: "gpt-fixture" },
      }),
    );

    expect(update).toBeNull();
    expect(events).toContainEqual({
      event: "claude_request_refused",
      method: "thread/settings/update",
      reason: "codex_model",
    });
    expect(sideChatStore.all()).toEqual([]);
  });

  test("captures a saved side chat of a Codex thread before forwarding it", async () => {
    const { router, mainReads } = setup();
    const fork = encode({
      id: 9,
      method: "thread/fork",
      params: { threadId: "th-codex", attachToSource: true },
    });

    expect(await router.fromApp(fork)).toBe(fork);
    expect(mainReads).toEqual(["th-codex"]);
  });
});

describe("side chats of a Codex thread moved to Claude", () => {
  test.each([{ model: "cursor-model" }, { model: CLAUDE }])(
    "shows $model on a saved fork and routes an omitted first-turn model",
    async ({ model }) => {
      const { router, calls } = setup();
      await router.fromApp(
        codexSideChatFork({ ephemeral: false, attachToSource: true, model }),
      );
      const response = threadResponse(9, "th-side");
      const parsed = parse(response);
      parsed.result.thread.attachedToThreadId = "th-codex";
      parsed.result.thread.forkedFromId = "th-codex";
      const opened = parse(await router.fromServer(encode(parsed)));
      expect(opened.result.model).toBe(model);
      expect(opened.result.thread.model).toBe(model);
      await router.fromApp(sideChatTurn({}));
      expect(calls.map(([name]) => name)).toContain("startTurn");
    },
  );
  test.each([{ model: "gpt-fixture" }, { model: CLAUDE }])(
    "removes a stale Cursor mode from a fork selecting $model",
    async ({ model }) => {
      const { router } = setup();
      const forwarded = parse(
        await router.fromApp(
          codexSideChatFork({
            model,
            collaborationMode: {
              mode: "default",
              settings: { model: "cursor-model", reasoning_effort: "high" },
            },
          }),
        ),
      );
      expect(forwarded.params.collaborationMode).toBeUndefined();
      expect(forwarded.params.model).toBe(model === CLAUDE ? undefined : model);
    },
  );
  test("rechecks an inherited Cursor choice when the model becomes unavailable", async () => {
    let available = true;
    const { router, events } = setup([], {
      cursorModels: () =>
        available
          ? [
              {
                id: "cursor-model",
                displayName: "Model",
                selection: { id: "model" },
                efforts: [],
                unavailable: null,
              },
            ]
          : [],
    });
    await router.fromApp(encode({ id: 70, method: "model/list", params: {} }));
    await router.fromServer(modelList(70, null, ["gpt-fixture"]));
    await router.fromApp(codexSideChatFork({ model: "cursor-model" }));
    await router.fromServer(threadResponse(9, "th-side"));
    available = false;
    await router.fromApp(sideChatTurn({}));
    expect(events).toContainEqual({
      event: "claude_request_refused",
      method: "turn/start",
      reason: "cursor_model_unavailable",
    });
  });
  test("routes a Cursor model selected when the side chat opens", async () => {
    const { router, calls, notes } = setup();
    const forwarded = parse(
      await router.fromApp(
        codexSideChatFork({ model: "cursor-model", effort: "high" }),
      ),
    );
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(sideChatTurn({}));

    expect(forwarded.params.model).toBeUndefined();
    expect(forwarded.params.effort).toBeUndefined();
    expect(notes.get("th-side")?.reference).toContain("codex question");
    expect(calls.map(([name]) => name)).toContain("startTurn");
    expect(calls.find(([name]) => name === "startTurn")?.[1]).toMatchObject({
      params: { model: "cursor-model", effort: "high" },
    });
  });

  test("routes a Cursor model selected on the first message", async () => {
    const { router, calls } = setup();
    await router.fromApp(codexSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(sideChatTurn({ model: "cursor-model" }));
    expect(calls.map(([name]) => name)).toContain("startTurn");
  });

  test("allows a Cursor selection in settings to be cancelled before the first message", async () => {
    const { router, calls } = setup();
    await router.fromApp(codexSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(
      settingsUpdate({ threadId: "th-side", model: "cursor-model" }),
    );
    await router.fromApp(
      settingsUpdate({ threadId: "th-side", model: "gpt-fixture" }),
    );
    const first = sideChatTurn({});
    expect(await router.fromApp(first)).toBe(first);
    expect(calls.map(([name]) => name)).not.toContain("startTurn");
  });

  test("keeps the Cursor effort selected in settings for an omitted first-turn effort", async () => {
    const { router, calls } = setup();
    await router.fromApp(codexSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(
      settingsUpdate({
        threadId: "th-side",
        model: "cursor-model",
        effort: "high",
      }),
    );
    await router.fromApp(sideChatTurn({}));
    expect(calls.find(([name]) => name === "startTurn")?.[1]).toMatchObject({
      params: { model: "cursor-model", effort: "high" },
    });
  });

  test("refuses moving to Cursor when the Codex parent cannot be read", async () => {
    const { router, events } = setup([], { mainThread: "unreadable" });
    await router.fromApp(codexSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    await router.fromApp(sideChatTurn({ model: "cursor-model" }));
    expect(events).toContainEqual({
      event: "claude_request_refused",
      method: "turn/start",
      reason: "side_chat_main_unread",
    });
  });
  test("reads the main thread while the side chat is asked for and hands it to the side chat Claude runs", async () => {
    const { router, calls, notes, mainReads } = setup();
    const fork = codexSideChatFork();
    const response = threadResponse(9, "th-side");

    const forwarded = await router.fromApp(fork);
    const opened = await router.fromServer(response);
    await router.fromApp(sideChatTurn({ model: CLAUDE }));

    expect(forwarded).toBe(fork);
    expect(opened).toBe(response);
    expect(mainReads).toEqual(["th-codex"]);
    expect(notes.get("th-side")?.instructions).toBe(SIDE_CHAT_INSTRUCTIONS);
    expect(notes.get("th-side")?.reference).toContain("codex question");
    expect(calls.map(([name]) => name)).toEqual(["startTurn"]);
  });

  test("opens a side chat picked on Claude as a Claude thread the server never sees the model of", async () => {
    const { router, calls } = setup();

    const forwarded = parse(
      await router.fromApp(codexSideChatFork({ model: CLAUDE })),
    );
    const opened = parse(await router.fromServer(threadResponse(9, "th-side")));

    expect(forwarded.params.model).toBeUndefined();
    expect(calls).toEqual([
      ["adopt", "th-side", { model: CLAUDE, cwd: "/fixture/work" }],
    ]);
    expect(opened.result.model).toBe(CLAUDE);
  });

  test("keeps a side chat whose main thread cannot be read on Codex rather than open it on Claude without the conversation", async () => {
    const { router, events } = setup([], { mainThread: "unreadable" });
    const fork = codexSideChatFork();

    const explicit = await router.fromApp(codexSideChatFork({ model: CLAUDE }));
    const opened = await router.fromApp(fork);
    await router.fromServer(threadResponse(9, "th-side"));
    const switched = await router.fromApp(sideChatTurn({ model: CLAUDE }));

    expect(explicit).toBeNull();
    expect(opened).toBe(fork);
    expect(switched).toBeNull();
    expect(events).toEqual([
      {
        event: "claude_request_refused",
        method: "thread/fork",
        reason: "side_chat_unreadable",
      },
      {
        event: "claude_request_refused",
        method: "turn/start",
        reason: "side_chat_main_unread",
      },
    ]);
  });

  test("refuses moving a side chat that sent a message to Codex to Claude", async () => {
    const { router, calls, events } = setup();
    await router.fromApp(codexSideChatFork());
    await router.fromServer(threadResponse(9, "th-side"));
    const first = sideChatTurn({});

    const answered = await router.fromApp(first);
    const switched = await router.fromApp(sideChatTurn({ model: CLAUDE }));

    expect(answered).toBe(first);
    expect(switched).toBeNull();
    expect(calls.map(([name]) => name)).toEqual(["reject"]);
    expect(events).toContainEqual({
      event: "claude_request_refused",
      method: "turn/start",
      reason: "side_chat_model_fixed",
    });
  });

  test("leaves a fork of a Codex thread that is no side chat unread", async () => {
    const { router, mainReads } = setup();
    const fork = encode({
      id: 9,
      method: "thread/fork",
      params: { threadId: "th-codex", model: "gpt-fixture" },
    });

    expect(router.fromApp(fork)).toBe(fork);
    expect(mainReads).toEqual([]);
  });
});

const codexSideChatFork = (change: object = {}) =>
  encode({
    id: 9,
    method: "thread/fork",
    params: {
      threadId: "th-codex",
      ephemeral: true,
      excludeTurns: true,
      developerInstructions: SIDE_CHAT_INSTRUCTIONS,
      ...change,
    },
  });

const SIDE_CHAT_INSTRUCTIONS =
  "You are in a side conversation, not the main thread.";

const CODEX_MAIN_TURNS = [
  {
    id: "turn-1",
    status: "completed",
    items: [
      {
        type: "userMessage",
        content: [{ type: "text", text: "codex question" }],
      },
      { type: "agentMessage", text: "codex answer", phase: "final_answer" },
    ],
  },
];

const sideChatFork = (change: object = {}) =>
  encode({
    id: 9,
    method: "thread/fork",
    params: { threadId: "th-claude", ephemeral: true, ...change },
  });

const savedSideChatFork = (change: object = {}) =>
  encode({
    id: 9,
    method: "thread/fork",
    params: { threadId: "th-claude", attachToSource: true, ...change },
  });

const sideChatTurn = (change: object) =>
  encode({
    id: 10,
    method: "turn/start",
    params: {
      threadId: "th-side",
      input: [{ type: "text", text: "what did I ask first?" }],
      ...change,
    },
  });

const REJECTED = {
  _tag: "ServerRequestRejected",
  method: "thread/inject_items",
  code: -32600,
  message: "rejected",
} as InferErr<Awaited<ReturnType<ServerRequest>>>;

const UNANSWERED = {
  _tag: "ServerRequestUnanswered",
  method: "thread/inject_items",
  message: "the server did not answer thread/inject_items within 30000ms",
} as InferErr<Awaited<ReturnType<ServerRequest>>>;

const settingsUpdate = (change: object) =>
  encode({
    id: 8,
    method: "thread/settings/update",
    params: { threadId: "th-claude", ...change },
  });

// A thread named in records has a session whose record holds those messages; "unreadable" makes reading it fail.
const setup = (
  claudeThreads: string[] = [],
  {
    records = {},
    holdForks = false,
    delegatedRuns = true,
    delegationWatch,
    startRefusal = null,
    injected = [],
    mainThread = CODEX_MAIN_TURNS,
    cloudThreads = [],
    turnChanged,
    observeProgress,
    cursorModels,
    cursorThreads = [],
    cursorHistory,
  }: {
    cloudThreads?: string[];
    turnChanged?: (method: string, params: unknown) => unknown;
    observeProgress?: (method: string, params: unknown) => void;
    cursorModels?: Parameters<typeof createRouter>[0]["cursorModels"];
    cursorThreads?: string[];
    cursorHistory?: Parameters<typeof createSideChats>[0]["cursorHistory"];
    records?: Record<string, SessionMessage[] | "unreadable">;
    injected?: Injected[];
    mainThread?: object[] | "unreadable";
    holdForks?: boolean;
    delegatedRuns?: boolean;
    delegationWatch?: Parameters<typeof createRouter>[0]["delegations"];
    startRefusal?: Refusal | null;
  } = {},
) => {
  const injects: [string, object[]][] = [];
  const mainReads: string[] = [];
  const sideChatStore = unsavedSideChats();
  const notes = new Map<string, SideChatContext>();
  const readSession = (sessionId: string) =>
    readClaudeSession(sessionId, {
      read: async () => {
        const record = records[sessionId.replace("session-", "")];
        if (record !== undefined && record !== "unreadable") return record;
        // oxlint-disable-next-line harnexus/no-throw-try-catch -- getSessionMessages rejects when the record cannot be read.
        throw new Error("unreadable");
      },
    });
  const calls: unknown[][] = [];
  const starts: [string, string | null][] = [];
  const events: RouteEvent[] = [];
  let pinFork = () => {};
  const forkPinned = new Promise<void>((resolve) => {
    pinFork = resolve;
  });
  if (!holdForks) pinFork();
  const sent: object[] = [];
  const reads: string[] = [];
  const picked = new Set<string>();
  const live = new Map<string, LiveTurn>();
  const turnRecords = new Map<string, string>();
  const threads = new Map(
    claudeThreads.map((id) => [id, { model: CLAUDE, cwd: "/fixture/work" }]),
  );
  for (const id of cursorThreads)
    threads.set(id, { model: "cursor-model", cwd: "/fixture/work" });
  const subagents = createSubagents({
    send: (message) => sent.push(message),
    now: () => SUBAGENT_STARTED_MS,
  });
  const history = createHistoryRequests({
    subagentHistory: subagents.historyOf,
    subagents: { restore: async () => {}, agentRefOf: () => () => undefined },
    threads: {
      threadOf: (threadId) => threads.get(threadId),
      sessionIdOf: (threadId) =>
        threadId in records ? `session-${threadId}` : null,
      rewindOf: () => undefined,
    },
    liveTurnOf: (threadId) => live.get(threadId) ?? null,
    recordOf: (_threadId, turnId) => turnRecords.get(turnId) ?? null,
    readSession: (sessionId) => {
      reads.push(sessionId);
      return readSession(sessionId);
    },
    send: (message) => sent.push(message),
    log: (event) => events.push(event),
  });
  const modes = new Map<string, Mode>();
  const efforts = new Map<string, EffortLevel>();
  const catalog = createModelCatalog();
  const rule = effortRule({}, catalog.effortsOf);
  const effortOf = (threadId: string) => efforts.get(threadId) ?? null;
  const serverCalls: [string, unknown][] = [];
  const subagentRequests = createSubagentRequests({
    subagents,
    threads: { threadOf: (threadId) => threads.get(threadId), effortOf },
    call: async (method, params) => {
      serverCalls.push([method, params]);
      const threadId = String((params as { threadId: unknown }).threadId);
      return Result.ok(
        method === "thread/resume"
          ? { ...PARENT_RESUMED, thread: parentThread(threadId) }
          : { thread: parentThread(threadId) },
      );
    },
    history: history.load,
    send: (message) => sent.push(message),
  });
  const router = createRouter({
    ...(turnChanged !== undefined && { turnChanged }),
    ...(observeProgress !== undefined && { observeProgress }),
    turns: {
      adoptFork: (threadId, thread, sourceId) => {
        calls.push(["adoptFork", threadId, thread, sourceId]);
        threads.set(threadId, thread);
        return forkPinned;
      },
      startTurn: (request: AppRequest, cwd) => {
        calls.push(["startTurn", request, cwd]);
        return startRefusal;
      },
      compactThread: (request) => calls.push(["compactThread", request]),
      steerTurn: (request) => calls.push(["steerTurn", request]),
      interruptTurn: (request) => calls.push(["interruptTurn", request]),
      reject: (request, message) => calls.push(["reject", request, message]),
      answerRequest: (response) => {
        calls.push(["answerRequest", response]);
        return response.id === BRIDGE_REQUEST;
      },
      liveTurnOf: (threadId) => live.get(threadId) ?? null,
      releaseThread: (threadId, ended) => {
        calls.push(["releaseThread", threadId, ended]);
      },
      restoreThread: (threadId) => {
        calls.push(["restoreThread", threadId]);
      },
    },
    threads: {
      isClaudeThread: (threadId) =>
        typeof threadId === "string" &&
        threads.has(threadId) &&
        !threads.get(threadId)?.model.startsWith("cursor-"),
      isCursorThread: (threadId) =>
        typeof threadId === "string" &&
        (threads.get(threadId)?.model.startsWith("cursor-") ?? false),
      isBridgeThread: (threadId) =>
        typeof threadId === "string" && threads.has(threadId),
      cloudOf: (threadId) =>
        cloudThreads.includes(threadId)
          ? { sessionId: `cloud-${threadId}`, shown: null }
          : null,
      threadOf: (threadId) => threads.get(threadId),
      adopt: (threadId, thread) => {
        calls.push(["adopt", threadId, thread]);
        threads.set(threadId, thread);
      },
      forgetSelection: (threadId) => {
        calls.push(["forgetSelection", threadId]);
        threads.delete(threadId);
        modes.delete(threadId);
        efforts.delete(threadId);
      },
      changeModel: (threadId, model) => {
        calls.push(["changeModel", threadId, model]);
        const thread = threads.get(threadId);
        if (thread !== undefined) threads.set(threadId, { ...thread, model });
      },
      selectMode: (threadId, mode) => {
        calls.push(["selectMode", threadId, mode]);
        modes.set(threadId, mode);
        return mode;
      },
      modeOf: (threadId) => modes.get(threadId),
      selectEffort: (threadId, effort) => {
        calls.push(["selectEffort", threadId, effort]);
        efforts.set(threadId, effort as EffortLevel);
      },
      effortOf,
      consumePick: (threadId) => picked.delete(threadId),
    },
    effortRule: rule,
    log: (event) => events.push(event),
    delegations: delegationWatch ?? {
      observe: (source, threadId, asked) => {
        calls.push(["delegated", source, threadId, asked]);
        return delegatedRuns;
      },
      started: (threadId, refusal) => starts.push([threadId, refusal]),
    },
    history,
    claudeModels: catalog.models,
    ...(cursorModels !== undefined && { cursorModels }),
    subagents: subagentRequests,
    revert: async (method, request) => {
      calls.push(["revert", method, request]);
    },
    sideChats: createSideChats({
      sessionIdOf: (threadId) =>
        threadId in records ? `session-${threadId}` : null,
      rewindOf: () => undefined,
      lastRecordOf: async (sessionId) => {
        const record = records[sessionId.replace("session-", "")];
        return Result.ok(
          Array.isArray(record) ? (record.at(-1)?.uuid ?? null) : null,
        );
      },
      readSession,
      listTurns: async (threadId) => {
        mainReads.push(threadId);
        return mainThread === "unreadable"
          ? Result.err(REJECTED)
          : Result.ok({ data: mainThread, nextCursor: null });
      },
      inject: async (threadId, items) => {
        injects.push([threadId, items]);
        return injected.shift() ?? Result.ok({});
      },
      isClaudeThread: (threadId) => threads.has(threadId),
      claudeBegun: () => false,
      noteSideChat: (threadId, context) => notes.set(threadId, context),
      dropFork: (threadId) => {
        calls.push(["dropFork", threadId]);
        threads.delete(threadId);
      },
      restoreFork: async () => {},
      saved: sideChatStore,
      ...(cursorHistory !== undefined && { cursorHistory }),
      log: (event) => events.push(event),
    }),
  });
  return {
    router,
    calls,
    starts,
    events,
    sent,
    reads,
    picked,
    live,
    turnRecords,
    catalog,
    pinFork,
    subagents,
    serverCalls,
    injects,
    mainReads,
    notes,
    sideChatStore,
  };
};

type Injected = Awaited<ReturnType<ServerRequest>>;

const fixtureLines = (file: string) =>
  readFileSync(join(FIXTURE_DIR, file), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const record = JSON.parse(line);
      return {
        direction: record.direction as string,
        line: encode(record.message),
      };
    });

const cursorModel = (id: string, displayName: string, selection = id) => ({
  id: `cursor-${id}`,
  displayName,
  selection: { id: selection },
  efforts: [],
  unavailable: null,
});

const modelList = (
  id: number,
  nextCursor: string | null,
  ids = ["gpt-fixture"],
) =>
  encode({
    id,
    result: { data: ids.map((model) => ({ id: model, model })), nextCursor },
  });

const threadResponse = (
  id: number,
  threadId: string,
  reasoningEffort?: string,
) =>
  encode({
    id,
    result: {
      thread: {
        id: threadId,
        model: "gpt-fixture",
        cwd: "/fixture/work",
        ...(reasoningEffort !== undefined && { reasoningEffort }),
      },
      model: "gpt-fixture",
      cwd: "/fixture/work",
      ...(reasoningEffort !== undefined && { reasoningEffort }),
    },
  });

const encode = (message: object) => Buffer.from(`${JSON.stringify(message)}\n`);

// The bridge answers history requests itself, so their responses are among what it sent to the app.
const responseTo = (sent: object[], id: number) =>
  JSON.parse(
    JSON.stringify(
      sent.find((message) => "id" in message && message.id === id) ?? null,
    ),
  );

// A line the router still holds is a Promise, which reads as no line.
const parse = (line: Buffer | Promise<Buffer | null> | null) =>
  JSON.parse(line instanceof Buffer ? line.toString() : "null");

const FIXTURE_DIR = join(import.meta.dir, "../../../test/fixtures/app-server");

const SUBAGENT_STARTED_MS = 1_700_000_000_000;

// The parent's thread as the server reports it; the server keeps its own Codex model for a Claude thread.
const parentThread = (threadId: string) => ({
  id: threadId,
  model: "gpt-fixture",
  cwd: "/fixture/work",
  path: "/fixture/rollout.jsonl",
  historyMode: "paginated",
  status: { type: "idle" },
  turns: [],
});

const PARENT_RESUMED = {
  model: "gpt-fixture",
  reasoningEffort: "low",
  cwd: "/fixture/work",
  approvalPolicy: "on-request",
};

const startAgent = (subagents: ReturnType<typeof setup>["subagents"]) =>
  subagents.start({
    threadId: "th-claude",
    turnId: "turn-1",
    toolUseId: "toolu-1",
    taskId: "task-1",
    description: "read the README",
    agentType: "Explore",
    cwd: "/fixture/work",
    prompt: "read the README",
    depth: 1,
  });
