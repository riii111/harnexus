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
    sendFails: boolean;
    runError?: { code?: string; message: string };
    cancelled: boolean;
  } = { messages: [], deltas: [], sendFails: false, cancelled: false };
  const store = {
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
          return agent(
            created === 1 ? "local-agent" : `local-agent-${created}`,
          );
        },
        resume: async (id, options) => {
          calls.push({ operation: "resume", id, ...(options && { options }) });
          return agent(id);
        },
      },
    });
  return { calls, state, load };
};
