import type {
  AgentOptions,
  LocalAgentStore,
  Run,
  SDKAgent,
  SDKMessage,
  SendOptions,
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
    cancelled: boolean;
  } = { messages: [], deltas: [], cancelled: false };
  const store = {
    dispose: async () => {
      calls.push({ operation: "dispose" });
    },
  } as unknown as LocalAgentStore & { dispose(): Promise<void> };
  const agent = {
    agentId: "local-agent",
    send: async (text: string, options?: SendOptions) => {
      calls.push({ operation: "send", text });
      await state.beforeSend?.();
      for (const delta of state.deltas)
        await options?.onDelta?.({
          update: { type: "text-delta", text: delta },
        });
      const run = {
        stream: async function* () {
          for (const message of state.messages) yield message;
        },
        wait: async () => {
          calls.push({ operation: "wait" });
          await state.wait?.();
          return {
            id: "run",
            status: state.cancelled ? "cancelled" : "finished",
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
  } as unknown as SDKAgent;
  const load: Loader = async () =>
    Result.ok({
      store,
      Agent: {
        create: async (options) => {
          calls.push({ operation: "create", ...(options && { options }) });
          return agent;
        },
        resume: async (id, options) => {
          calls.push({ operation: "resume", id, ...(options && { options }) });
          return agent;
        },
      },
    });
  return { calls, state, load };
};
