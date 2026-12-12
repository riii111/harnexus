import type {
  Agent,
  AgentOptions,
  LocalAgentStore,
  ModelSelection,
  Run,
  SDKAgent,
  SDKMessage,
  SDKCustomTool,
} from "@cursor/sdk";
import { Result } from "better-result";

import {
  cursorCall,
  cursorFailure,
  type CursorFailure,
} from "./sdk.boundary.ts";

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
      "autoReview" | "onToolApproval"
    >;
  };
};

export const createCursorAgents = ({
  stateRoot,
  workspaceRef,
  load = loadBackend,
}: {
  stateRoot: string;
  workspaceRef: string;
  load?: Loader;
}) => {
  let backend: Promise<Result<Backend, CursorFailure>> | null = null;
  const getBackend = () => (backend ??= load(stateRoot, workspaceRef));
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

  return { open, dispose };
};

const loadBackend: Loader = async (stateRoot, workspaceRef) => {
  const modules = await cursorCall(async () => {
    const [sdk, sqlite] = await Promise.all([
      import("@cursor/sdk"),
      import("@cursor/sdk/sqlite"),
    ]);
    return { sdk, sqlite };
  });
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
