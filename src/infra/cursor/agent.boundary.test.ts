import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LocalAgentStore, SDKAgent } from "@cursor/sdk";
import { SqliteLocalAgentStore } from "@cursor/sdk/sqlite";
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

  test("does not force a resume while another owner holds the saved agent", async () => {
    let received: unknown;
    const store = {} as LocalAgentStore & { dispose(): Promise<void> };
    const agents = createCursorAgents({
      stateRoot: "/state",
      workspaceRef: "/state",
      load: async () =>
        Result.ok({
          store,
          Agent: {
            create: async () => ({}) as SDKAgent,
            resume: async (_id, options) => {
              received = options?.local;
              // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK rejects a resume while another process owns the agent.
              throw new Error("agent busy");
            },
          },
        }),
    });
    const result = await agents.open({
      credentials: { apiKey: "synthetic" },
      model: { id: "model" },
      cwd: "/work",
      mode: "agent",
      agentId: "local-id",
      approval: { tools: [], local: {} },
    });
    expect(result.isErr()).toBe(true);
    expect(received).toEqual({
      cwd: "/work",
      store,
      settingSources: ["team", "mdm"],
    });
  });

  test("reads run events across pages only for the saved agent and workspace", async () => {
    const calls: unknown[] = [];
    const store = {
      agents: { get: async () => ({ agentId: "local-id", cwd: "/work" }) },
      runs: {
        list: async ({ filter }: { filter: { cursor?: string } }) => {
          calls.push(filter);
          return filter.cursor
            ? { items: [{ runId: "run-2", agentId: "local-id" }] }
            : {
                items: [{ runId: "run-1", agentId: "local-id" }],
                nextCursor: "next",
              };
        },
      },
      runEvents: {
        list: async ({
          runId,
          afterOffset,
        }: {
          runId: string;
          afterOffset?: string;
        }) => {
          calls.push({ runId, afterOffset });
          return afterOffset
            ? { items: [{ runId, offset: "b" }] }
            : { items: [{ runId, offset: "a" }], nextOffset: "a" };
        },
      },
    } as unknown as LocalAgentStore & { dispose(): Promise<void> };
    const agents = createCursorAgents({
      stateRoot: "/state",
      workspaceRef: "/state",
      load: async () => Result.ok({ store, Agent: {} as never }),
    });
    const read = await agents.history("local-id", "/work");
    expect(
      read.isOk() &&
        read.value.map(({ run, events }) => [run.runId, events.length]),
    ).toEqual([
      ["run-1", 2],
      ["run-2", 2],
    ]);
    expect(calls).toHaveLength(6);
    const wrongWorkspace = await agents.history("local-id", "/elsewhere");
    expect(wrongWorkspace.isErr()).toBe(true);
    expect(calls).toHaveLength(6);
  });

  test("checks ownership across run pages without reading side chat events", async () => {
    let foreign = false;
    let events = 0;
    const store = {
      agents: { get: async () => ({ agentId: "agent", cwd: "/work" }) },
      runs: {
        list: async ({ filter }: { filter: { cursor?: string } }) =>
          filter.cursor
            ? {
                items: [
                  { agentId: foreign ? "other" : "agent", runId: "second" },
                ],
              }
            : {
                items: [{ agentId: "agent", runId: "first" }],
                nextCursor: "next",
              },
      },
      runEvents: {
        list: async () => {
          events++;
          return { items: [] };
        },
      },
    } as unknown as LocalAgentStore & { dispose(): Promise<void> };
    const agents = createCursorAgents({
      stateRoot: "/state",
      workspaceRef: "/state",
      load: async () => Result.ok({ store, Agent: {} as never }),
    });
    const read = await agents.history("agent", "/work", "runs");
    expect(read.isOk() && read.value.map(({ run }) => run.runId)).toEqual([
      "first",
      "second",
    ]);
    expect(events).toBe(0);
    foreign = true;
    expect((await agents.history("agent", "/work", "runs")).isErr()).toBe(true);
  });

  test("reads stable run and event IDs from the official local SQLite store without authentication", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-history-store-"));
    const store = await SqliteLocalAgentStore.open({
      stateRoot: dir,
      workspaceRef: dir,
    });
    try {
      await store.agents.create({
        agent: {
          agentId: "agent",
          cwd: dir,
          status: "idle",
          createdAt: 1,
          updatedAt: 2,
        },
      });
      await store.runs.create({
        run: {
          runId: "run",
          agentId: "agent",
          turnNumber: 1,
          status: "finished",
          createdAt: 1,
          updatedAt: 2,
        },
      });
      await store.runEvents.append({
        runId: "run",
        eventType: "run_stream_event",
        payload: {
          schemaVersion: 1,
          type: "done",
          agentId: "agent",
          runId: "run",
        },
      });
      const agents = createCursorAgents({
        stateRoot: dir,
        workspaceRef: dir,
        load: async () => Result.ok({ store, Agent: {} as never }),
      });
      const read = await agents.history("agent", dir);
      expect(
        read.isOk() &&
          read.value.map(({ run, events }) => [
            run.runId,
            events.map((event) => event.runId),
          ]),
      ).toEqual([["run", ["run"]]]);
      const found = await agents.hasRun("agent", dir, "run");
      const ready = await agents.canResume("agent", dir);
      expect(found.isOk() && found.value).toBe(true);
      expect(ready.isOk() && ready.value).toBe(true);
      await store.runs.create({
        run: {
          runId: "active",
          agentId: "agent",
          turnNumber: 2,
          status: "running",
          createdAt: 3,
          updatedAt: 3,
        },
      });
      const busy = await agents.canResume("agent", dir);
      expect(busy.isOk() && busy.value).toBe(false);
    } finally {
      await store.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("tells from the local store whether a run ever started", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-run-state-"));
    const store = await SqliteLocalAgentStore.open({
      stateRoot: dir,
      workspaceRef: dir,
    });
    try {
      await store.agents.create({
        agent: {
          agentId: "agent",
          cwd: dir,
          status: "idle",
          createdAt: 1,
          updatedAt: 2,
        },
      });
      let turnNumber = 0;
      const run = (runId: string, extra: object) =>
        store.runs.create({
          run: {
            runId,
            agentId: "agent",
            turnNumber: ++turnNumber,
            status: "queued",
            createdAt: 1,
            updatedAt: 2,
            ...extra,
          },
        });
      await run("queued", {});
      await run("failed", {
        status: "error",
        error: "[model_unavailable] text",
      });
      await run("evented", { status: "error" });
      await store.runEvents.append({
        runId: "evented",
        eventType: "run_stream_event",
        payload: { schemaVersion: 1, type: "done" },
      });
      const agents = createCursorAgents({
        stateRoot: dir,
        workspaceRef: dir,
        load: async () => Result.ok({ store, Agent: {} as never }),
      });
      const state = async (runId: string, cwd = dir) => {
        const read = await agents.runState("agent", cwd, runId);
        return read.isOk() ? read.value : "failed to read";
      };

      expect(await state("queued")).toEqual({
        status: "queued",
        started: false,
        code: null,
      });
      expect(await state("failed")).toEqual({
        status: "error",
        started: false,
        code: "model_unavailable",
      });
      expect(await state("evented")).toMatchObject({ started: true });
      expect(await state("missing")).toBeNull();
      expect(await state("queued", "/elsewhere")).toBeNull();
    } finally {
      await store.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("allows the SDK to clear an orphaned run before checking availability", async () => {
    const rig = await recoveryStore(false);
    try {
      const owned = await rig.agents.ownsAgent("agent", rig.dir);
      expect(owned.isOk() && owned.value).toBe(true);
      const opened = await rig.open();
      expect(opened.isOk()).toBe(true);
      const ready = await rig.agents.canResume("agent", rig.dir);
      expect(ready.isOk() && ready.value).toBe(true);
    } finally {
      await rig.close();
    }
  });

  test("does not take over an agent held by another owner in the shared store", async () => {
    const rig = await recoveryStore(true);
    try {
      const owned = await rig.agents.ownsAgent("agent", rig.dir);
      expect(owned.isOk() && owned.value).toBe(true);
      const opened = await rig.open();
      expect(opened.isErr()).toBe(true);
      const ready = await rig.agents.canResume("agent", rig.dir);
      expect(ready.isOk() && ready.value).toBe(false);
    } finally {
      await rig.close();
    }
  });
});

const recoveryStore = async (ownerAlive: boolean) => {
  const dir = await mkdtemp(join(tmpdir(), "cursor-recovery-store-"));
  const store = await SqliteLocalAgentStore.open({
    stateRoot: dir,
    workspaceRef: dir,
  });
  const savedAgent = {
    agentId: "agent",
    cwd: dir,
    status: "running" as const,
    createdAt: 1,
    updatedAt: 2,
  };
  const savedRun = {
    runId: "run",
    agentId: "agent",
    turnNumber: 1,
    status: "running" as const,
    createdAt: 1,
    updatedAt: 2,
  };
  await store.agents.create({ agent: savedAgent });
  await store.runs.create({ run: savedRun });
  const agents = createCursorAgents({
    stateRoot: dir,
    workspaceRef: dir,
    load: async () =>
      Result.ok({
        store,
        Agent: {
          create: async () => ({}) as SDKAgent,
          resume: async () => {
            if (ownerAlive)
              // oxlint-disable-next-line harnexus/no-throw-try-catch -- the fake SDK rejects a resume held by a live owner.
              throw new Error("agent busy");
            await store.runs.update({
              run: { ...savedRun, status: "cancelled" },
            });
            await store.agents.update({
              agent: { ...savedAgent, status: "idle" },
            });
            return { agentId: "agent" } as SDKAgent;
          },
        },
      }),
  });
  return {
    dir,
    agents,
    open: () =>
      agents.open({
        credentials: { apiKey: "synthetic" },
        model: { id: "model" },
        cwd: dir,
        mode: "agent",
        agentId: "agent",
        approval: { tools: [], local: {} },
      }),
    close: async () => {
      await store.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
};
