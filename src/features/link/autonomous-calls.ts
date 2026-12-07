import { AsyncLocalStorage } from "node:async_hooks";

import {
  admit,
  beginWrite,
  type Dispatch,
  recordFirstTurn,
  settle,
} from "../../infra/autonomy.boundary.ts";
import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { isObject } from "../../lib/object.ts";

type Admitted = Extract<ReturnType<typeof admit>, { value: unknown }>["value"];
const pending = new AsyncLocalStorage<{ path: string; admitted: Admitted }>();

export const autonomousCreateCheck = () => {
  const work = pending.getStore();
  if (work?.admitted.marker === undefined) return undefined;
  return {
    marker: work.admitted.marker,
    accepted: (threadId: string) => {
      recordFirstTurn(work.path, work.admitted, threadId);
    },
  };
};

// Recheck after all capability checks, queued writes and unloaded-caller
// recovery. Manual calls run outside this async context and remain unchanged.
export const fencedTransport =
  (send: ServerRequest): ServerRequest =>
  (method, params, options) => {
    const work = pending.getStore();
    if (
      !work ||
      method !== "mcpServer/tool/call" ||
      !isObject(params) ||
      (params.tool !== "send_message_to_thread" &&
        params.tool !== "create_thread")
    )
      return send(method, params, options);

    return send(method, params, {
      ...options,
      guardWrite: (write) => {
        let forwarded = false;
        beginWrite(work.path, work.admitted, () => {
          forwarded = true;
          write();
        });
        return forwarded;
      },
    });
  };

type CallResult = { outcome: string; [key: string]: unknown };

export const autonomousCall = async (
  path: string,
  op: Dispatch,
  caller: string,
  data: Record<string, unknown>,
  run: (
    tool: "create_thread" | "send_message_to_thread",
    args: Record<string, unknown>,
  ) => Promise<CallResult>,
): Promise<CallResult> => {
  const admitted = admit(path, op, caller, data);
  if (!("value" in admitted)) return admitted;

  const work = admitted.value;
  const answer: CallResult = await pending
    .run({ path, admitted: work }, () =>
      run(
        op === "delegate" ? "create_thread" : "send_message_to_thread",
        work.args,
      ),
    )
    .catch(() => ({
      outcome: "unknown",
      message: "transport failed without an acknowledgement; do not retry",
    }));

  // A well-formed tool ACK is not proof that the target turn started. Create
  // carries stronger evidence: the existing first-turn checker supplied its ID.
  const confirmed =
    op === "delegate"
      ? typeof answer.threadId === "string" &&
        answer.threadId.length > 0 &&
        answer.threadId !== work.threadId
      : isObject(answer.result) &&
        (answer.result.isError === undefined ||
          answer.result.isError === false) &&
        Array.isArray(answer.result.content) &&
        answer.result.content.some(
          (item: unknown) =>
            isObject(item) &&
            item.type === "text" &&
            typeof item.text === "string" &&
            item.text.trim().length > 0,
        );
  const result =
    answer.outcome === "done" && !confirmed
      ? {
          outcome: "unknown",
          message:
            "autonomous call did not return a valid acknowledgement; do not retry",
        }
      : answer;

  const written = settle(
    path,
    work,
    result.outcome,
    typeof answer.threadId === "string" ? answer.threadId : undefined,
  );
  return "value" in written
    ? result.outcome === "done"
      ? {
          ...result,
          acknowledgement: op === "delegate" ? "first_turn" : "tool_only",
          ...written.value,
        }
      : result
    : {
        outcome: "unknown",
        message: "could not record delivery outcome; do not retry",
      };
};
