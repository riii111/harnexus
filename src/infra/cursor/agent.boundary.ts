import type {
  Agent,
  AgentOptions,
  LocalAgentRunStatus,
  LocalAgentStore,
  ModelSelection,
  Run,
  SDKAgent,
  SDKMessage,
  SDKCustomTool,
} from "@cursor/sdk";
import { Result } from "better-result";

import { leadingErrorCode } from "../../lib/error-code.ts";
import {
  cursorCall,
  cursorFailure,
  type CursorFailure,
} from "./sdk.boundary.ts";

// How far a run got, read from the local store: whether it ever started and whether it left any event.
export type CursorRunState = {
  status: LocalAgentRunStatus;
  started: boolean;
  code: string | null;
};

type AgentApi = Pick<typeof Agent, "create" | "resume">;
type Backend = {
  Agent: AgentApi;
  store: LocalAgentStore & { dispose(): Promise<void> };
};
type Loader = (
  stateRoot: string,
  workspaceRef: string,
) => Promise<Result<Backend, CursorFailure>>;

type OpenOptions = {
  credentials: { apiKey: string; teamId?: number };
  model: ModelSelection;
  cwd: string;
  mode: "plan" | "agent";
  agentId: string | null;
  customTools?: Record<string, SDKCustomTool>;
  approval: {
    tools: NonNullable<AgentOptions["tools"]>;
    local: Pick<
      NonNullable<AgentOptions["local"]>,
      "autoReview" | "onToolApproval" | "sandboxOptions"
    >;
  };
};

export const createCursorAgents = ({
  stateRoot,
  workspaceRef,
  load,
}: {
  stateRoot: string;
  workspaceRef: string;
  load?: Loader;
}) => {
  let backend: Promise<Result<Backend, CursorFailure>> | null = null;
  let modules: ReturnType<typeof loadModules> | undefined;
  const preloadModules = () => {
    if (load === undefined && backend === null) modules ??= loadModules();
  };

  const getBackend = () =>
    (backend ??= load
      ? load(stateRoot, workspaceRef)
      : loadBackend(stateRoot, workspaceRef, modules ?? loadModules()));
  const open = async ({
    credentials,
    model,
    cwd,
    mode,
    agentId,
    approval,
    customTools,
  }: OpenOptions) => {
    if (agentId !== null && (agentId === "" || agentId.startsWith("bc-")))
      return Result.err(cursorFailure("configuration"));
    const loaded = await getBackend();
    if (loaded.isErr()) return loaded;
    const options: AgentOptions = {
      ...credentials,
      model,
      mode,
      tools:
        customTools === undefined
          ? approval.tools
          : [...approval.tools, "get_mcp_tools_tool_call", "mcp_tool_call"],
      local: {
        ...approval.local,
        ...(customTools !== undefined && { customTools }),
        cwd,
        store: loaded.value.store,
        settingSources: ["team", "mdm"],
      },
    };
    return cursorCall(() =>
      agentId === null
        ? loaded.value.Agent.create(options)
        : loaded.value.Agent.resume(agentId, options),
    );
  };

  const dispose = async () => {
    if (backend === null) return Result.ok();
    const loaded = await backend;
    return loaded.isErr()
      ? loaded
      : cursorCall(() => loaded.value.store.dispose());
  };

  const hasRun = async (agentId: string, cwd: string, runId: string) => {
    if (!agentId || agentId.startsWith("bc-") || !runId)
      return Result.err(cursorFailure("configuration"));
    const loaded = await getBackend();
    if (loaded.isErr()) return loaded;
    return cursorCall(async () => {
      const agent = await loaded.value.store.agents.get({ agentId });
      if (agent === null || agent.agentId !== agentId || agent.cwd !== cwd)
        return false;
      const run = await loaded.value.store.runs.get({ agentId, runId });
      return run !== null && run.agentId === agentId && run.runId === runId;
    });
  };

  const runState = async (agentId: string, cwd: string, runId: string) => {
    if (!agentId || agentId.startsWith("bc-") || !runId)
      return Result.err(cursorFailure("configuration"));
    const loaded = await getBackend();
    if (loaded.isErr()) return loaded;
    return cursorCall(async (): Promise<CursorRunState | null> => {
      const { store } = loaded.value;
      const agent = await store.agents.get({ agentId });
      if (agent === null || agent.agentId !== agentId || agent.cwd !== cwd)
        return null;
      const run = await store.runs.get({ agentId, runId });
      if (run === null || run.agentId !== agentId || run.runId !== runId)
        return null;
      const events = await store.runEvents.list({ runId, limit: 1 });
      return {
        status: run.status,
        started: run.startedAt != null || events.items.length > 0,
        // The local store keeps a run's error as "[code] message", and only the code is read.
        code: leadingErrorCode(run.error),
      };
    });
  };

  const ownsAgent = async (agentId: string, cwd: string) => {
    if (!agentId || agentId.startsWith("bc-"))
      return Result.err(cursorFailure("configuration"));
    const loaded = await getBackend();
    if (loaded.isErr()) return loaded;
    return cursorCall(async () => {
      const agent = await loaded.value.store.agents.get({ agentId });
      return agent !== null && agent.agentId === agentId && agent.cwd === cwd;
    });
  };

  const canResume = async (agentId: string, cwd: string) => {
    if (!agentId || agentId.startsWith("bc-"))
      return Result.err(cursorFailure("configuration"));
    const loaded = await getBackend();
    if (loaded.isErr()) return loaded;
    return cursorCall(async () => {
      const { store } = loaded.value;
      const agent = await store.agents.get({ agentId });
      if (
        agent === null ||
        agent.agentId !== agentId ||
        agent.cwd !== cwd ||
        agent.status !== "idle"
      )
        return false;
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await store.runs.list({
          filter: { agentIds: [agentId], ...(cursor && { cursor }) },
        });
        if (
          page.items.some(
            (run) =>
              run.agentId !== agentId ||
              !["finished", "cancelled", "error", "expired"].includes(
                run.status,
              ),
          )
        )
          return false;
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) return false;
        if (cursor) cursors.add(cursor);
      } while (cursor);

      return true;
    });
  };

  const history = async (
    agentId: string,
    cwd: string,
    detail: "runs" | "events" = "events",
  ) => {
    if (!agentId || agentId.startsWith("bc-"))
      return Result.err(cursorFailure("configuration"));
    const loaded = await getBackend();
    if (loaded.isErr()) return loaded;
    return cursorCall(async () => {
      const { store } = loaded.value;
      const agent = await store.agents.get({ agentId });
      if (agent === null || agent.agentId !== agentId || agent.cwd !== cwd)
        throw new Error("Cursor conversation ownership does not match");
      const runs = [];
      const seen = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await store.runs.list({
          filter: { agentIds: [agentId], ...(cursor && { cursor }) },
        });
        for (const run of page.items) {
          if (run.agentId !== agentId || !run.runId || seen.has(run.runId))
            throw new Error("Cursor run ownership does not match");
          seen.add(run.runId);
          if (detail === "runs") {
            runs.push({ run, events: [] });
            continue;
          }

          const events = [];
          const offsets = new Set<string>();
          let afterOffset: string | undefined;
          do {
            const eventPage = await store.runEvents.list({
              runId: run.runId,
              ...(afterOffset && { afterOffset }),
            });
            if (eventPage.items.some((event) => event.runId !== run.runId))
              throw new Error("Cursor event ownership does not match");
            events.push(...eventPage.items);
            afterOffset = eventPage.nextOffset;
            if (afterOffset && offsets.has(afterOffset))
              throw new Error("Cursor event pagination did not advance");
            if (afterOffset) offsets.add(afterOffset);
          } while (afterOffset);

          runs.push({ run, events });
        }

        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor))
          throw new Error("Cursor run pagination did not advance");
        if (cursor) cursors.add(cursor);
      } while (cursor);

      return runs;
    });
  };

  return {
    preloadModules,
    open,
    ownsAgent,
    canResume,
    hasRun,
    runState,
    history,
    dispose,
  };
};

const loadModules = () =>
  cursorCall(async () => {
    const [sdk, sqlite] = await Promise.all([
      import("@cursor/sdk"),
      import("@cursor/sdk/sqlite"),
    ]);
    return { sdk, sqlite };
  });
const loadBackend = async (
  stateRoot: string,
  workspaceRef: string,
  loading: ReturnType<typeof loadModules>,
) => {
  const modules = await loading;
  if (modules.isErr()) return modules;
  const store = await cursorCall(() =>
    modules.value.sqlite.SqliteLocalAgentStore.open({
      stateRoot,
      workspaceRef,
    }),
  );
  return store.isErr()
    ? store
    : Result.ok({ Agent: modules.value.sdk.Agent, store: store.value });
};

export const sendCursor = (
  agent: SDKAgent,
  text: string,
  model: ModelSelection,
  mode: "plan" | "agent",
) => cursorCall(() => agent.send(text, { model, mode }));
export const waitCursor = (run: Run) => cursorCall(() => run.wait());
export const cancelCursor = (run: Run) => cursorCall(() => run.cancel());
export const closeCursor = (agent: SDKAgent) =>
  cursorCall(async () => agent.close());
export const nextCursorMessage = (stream: AsyncGenerator<SDKMessage, void>) =>
  cursorCall(() => stream.next());
export const streamCursor = (run: Run) => cursorCall(async () => run.stream());
