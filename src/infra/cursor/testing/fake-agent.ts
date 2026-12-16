import type {
  AgentOptions,
  LocalAgentRunDocument,
  LocalAgentStore,
  Run,
  SDKAgent,
  SDKMessage,
  SendOptions,
  SteerAckOutcome,
  TokenUsage,
} from "@cursor/sdk";
import { Result } from "better-result";

import type { createCursorAgents } from "../agent.boundary.ts";

type Loader = NonNullable<Parameters<typeof createCursorAgents>[0]["load"]>;

export const fakeCursorAgent = () => {
  const calls: {
    operation: string;
    id?: string;
    options?: Partial<AgentOptions>;
    text?: string;
  }[] = [];
  const state: {
    messages: SDKMessage[];
    deltas: string[];
    usage?: TokenUsage;
    wait?: () => Promise<void>;
    beforeSend?: () => Promise<void>;
    steer?: (text: string) => Promise<SteerAckOutcome>;
    sendFails: boolean;
    resumeBusy: boolean;
    missingRun: boolean;
    result?: string;
    runError?: { code?: string; message: string };
    notStarted: boolean;
    cancelled: boolean;
  } = {
    messages: [],
    deltas: [],
    sendFails: false,
    resumeBusy: false,
    missingRun: false,
    notStarted: false,
    cancelled: false,
  };
  const savedAgents = new Map<string, { agentId: string; cwd: string }>();
  const savedRuns = new Map<string, LocalAgentRunDocument>();
  let runNumber = 0;
  const store = {
    agents: {
      get: async ({ agentId }: { agentId: string }) => {
        const agent = savedAgents.get(agentId);
        return agent
          ? { ...agent, status: state.resumeBusy ? "running" : "idle" }
          : null;
      },
    },
    runs: {
      get: async ({ agentId, runId }: { agentId: string; runId: string }) => {
        const run = savedRuns.get(runId);
        return !state.missingRun && run?.agentId === agentId ? run : null;
      },
      list: async ({ filter }: { filter: { agentIds: string[] } }) => ({
        items: [...savedRuns.values()].filter((run) =>
          filter.agentIds.includes(run.agentId),
        ),
      }),
    },
    runEvents: { list: async () => ({ items: [] }) },
    dispose: async () => {
      calls.push({ operation: "dispose" });
    },
  } as unknown as LocalAgentStore & { dispose(): Promise<void> };
  let created = 0;
  const agent = (agentId: string) =>
    ({
      agentId,
      send: async (text: string, options?: SendOptions) => {
        calls.push({ operation: "send", text });
        await state.beforeSend?.();
        if (state.sendFails)
          // oxlint-disable-next-line harnexus/no-throw-try-catch -- the SDK reports send failure by throwing.
          throw new Error("synthetic send failure");
        const runId = `run-${++runNumber}`;
        savedRuns.set(runId, {
          runId,
          agentId,
          turnNumber: runNumber,
          // The SDK stamps a run's start as it leaves the queue.
          status: state.notStarted ? "queued" : "running",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          startedAt: state.notStarted ? null : Date.now(),
        });
        for (const delta of state.deltas)
          await options?.onDelta?.({
            update: { type: "text-delta", text: delta },
          });
        const run = {
          id: runId,
          agentId,
          get steer() {
            const steer = state.steer;
            if (steer === undefined) return undefined;
            return (text: string) => {
              calls.push({ operation: "steer", text });
              return steer(text);
            };
          },
          stream: async function* () {
            for (const message of state.messages) yield message;
          },
          wait: async () => {
            calls.push({ operation: "wait" });
            await state.wait?.();
            const saved = savedRuns.get(runId);
            if (saved)
              savedRuns.set(runId, {
                ...saved,
                status: state.cancelled
                  ? "cancelled"
                  : state.runError
                    ? "error"
                    : "finished",
                ...(state.result !== undefined && { result: state.result }),
                updatedAt: Date.now(),
              });
            return {
              id: runId,
              status: state.cancelled
                ? "cancelled"
                : state.runError
                  ? "error"
                  : "finished",
              ...(state.runError && { error: state.runError }),
              model: { id: "model" },
              ...(state.usage && { usage: state.usage }),
            };
          },
          cancel: async () => {
            calls.push({ operation: "cancel" });
            state.cancelled = true;
          },
        } as unknown as Run;
        return run;
      },
      close: () => {
        calls.push({ operation: "close" });
      },
    }) as unknown as SDKAgent;
  const load: Loader = async () =>
    Result.ok({
      store,
      Agent: {
        create: async (options) => {
          calls.push({ operation: "create", ...(options && { options }) });
          created++;
          const id = created === 1 ? "local-agent" : `local-agent-${created}`;
          savedAgents.set(id, { agentId: id, cwd: options?.local?.cwd ?? "" });
          return agent(id);
        },
        resume: async (id, options) => {
          calls.push({ operation: "resume", id, ...(options && { options }) });
          return agent(id);
        },
      },
    });
  return { calls, state, load };
};
