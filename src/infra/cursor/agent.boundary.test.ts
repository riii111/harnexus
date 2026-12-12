import { describe, expect, test } from "bun:test";

import type { LocalAgentStore, SDKAgent } from "@cursor/sdk";
import { Result } from "better-result";

import { createCursorAgents } from "./agent.boundary.ts";

describe("createCursorAgents", () => {
  test("passes the same local credentials and restrictions on create and resume", async () => {
    const calls: unknown[] = [];
    const agent = { agentId: "local-id" } as SDKAgent;
    const store = { dispose: async () => {} } as unknown as LocalAgentStore & {
      dispose(): Promise<void>;
    };
    const agents = createCursorAgents({
      stateRoot: "/state/cursor",
      workspaceRef: "/state",
      load: async () =>
        Result.ok({
          Agent: {
            create: async (options) => {
              calls.push({ kind: "create", options });
              return agent;
            },
            resume: async (id, options) => {
              calls.push({ kind: "resume", id, options });
              return agent;
            },
          },
          store,
        }),
    });
    const options = {
      credentials: { apiKey: "synthetic", teamId: 7 },
      model: { id: "model" },
      cwd: "/work",
      mode: "plan" as const,
      approval: {
        tools: ["read"],
        local: {
          autoReview: true,
          onToolApproval: async () => ({
            kind: "rejected" as const,
            reason: "denied",
          }),
        },
      },
    };
    expect((await agents.open({ ...options, agentId: null })).isOk()).toBe(
      true,
    );
    expect(
      (await agents.open({ ...options, agentId: "local-id" })).isOk(),
    ).toBe(true);
    const expected = {
      apiKey: "synthetic",
      teamId: 7,
      model: { id: "model" },
      mode: "plan",
      tools: options.approval.tools,
      local: {
        ...options.approval.local,
        cwd: "/work",
        store,
        settingSources: ["team", "mdm"],
      },
    };
    expect(calls).toEqual([
      { kind: "create", options: expected },
      { kind: "resume", id: "local-id", options: expected },
    ]);
  });

  test("refuses cloud IDs before loading the SDK", async () => {
    let loaded = false;
    const agents = createCursorAgents({
      stateRoot: "/state",
      workspaceRef: "/state",
      load: async () => {
        loaded = true;
        return Result.err({ _tag: "CursorFailure", kind: "sdk" } as never);
      },
    });
    const result = await agents.open({
      credentials: { apiKey: "synthetic" },
      model: { id: "model" },
      cwd: "/work",
      mode: "agent",
      agentId: "bc-cloud",
      approval: { tools: [], local: {} },
    });
    expect(result.isErr() && result.error.kind).toBe("configuration");
    expect(loaded).toBe(false);
  });
});
