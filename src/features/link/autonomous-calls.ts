import { AsyncLocalStorage } from "node:async_hooks";

import {
  admit,
  beginOrdinaryWrite,
  beginWrite,
  type Dispatch,
  recordFirstTurn,
  resolveSend,
  settle,
} from "../../infra/autonomy.boundary.ts";
import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { isObject } from "../../lib/object.ts";
import { toolResultTexts } from "./results.ts";

type Admitted = Extract<ReturnType<typeof admit>, { value: unknown }>["value"];
const pending = new AsyncLocalStorage<{ path: string; admitted: Admitted }>();
const ordinary = new AsyncLocalStorage<{ path: string; target: string }>();

export const ordinarySend = <T>(path: string, target: string, run: () => T) =>
  ordinary.run({ path, target }, run);

export const autonomousCreateCheck = () => {
  const work = pending.getStore();
  if (work?.admitted.marker === undefined) return undefined;
  return {
    marker: work.admitted.marker,
    accepted: (childThreadId: string) => {
      recordFirstTurn(work.path, work.admitted, childThreadId);
    },
  };
};

// Recheck after all capability checks, queued writes and unloaded-caller
// recovery. Manual calls run outside this async context and remain unchanged.
export const fencedTransport =
  (send: ServerRequest): ServerRequest =>
  (method, params, options) => {
    const work = pending.getStore();
    const ordinaryWork = ordinary.getStore();
    if (
      ordinaryWork &&
      method === "mcpServer/tool/call" &&
      isObject(params) &&
      params.tool === "send_message_to_thread"
    ) {
      return send(method, params, {
        ...options,
        guardWrite: (write) => {
          if (
            !isObject(params.arguments) ||
            params.arguments.threadId !== ordinaryWork.target
          )
            return false;
          let forwarded = false;
          beginOrdinaryWrite(ordinaryWork.path, ordinaryWork.target, () => {
            forwarded = true;
            write();
          });
          return forwarded;
        },
      });
    }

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
  callerThreadId: string,
  data: Record<string, unknown>,
  run: (
    tool: "create_thread" | "send_message_to_thread",
    args: Record<string, unknown>,
  ) => Promise<CallResult>,
): Promise<CallResult> => {
  const admitted = admit(path, op, callerThreadId, data);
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

  // A tool ACK needs valid text, but only the gateway's checked create outcome
  // can confirm a first turn. A raw create tool response can name a provisional child.
  const childThreadId =
    op === "delegate" &&
    typeof answer.threadId === "string" &&
    answer.threadId !== "" &&
    answer.threadId !== work.parentThreadId &&
    answer.threadId !== callerThreadId
      ? answer.threadId
      : undefined;
  const confirmed =
    op === "delegate"
      ? childThreadId !== undefined
      : isObject(answer.result) &&
        (answer.result.isError === undefined ||
          answer.result.isError === false) &&
        toolResultTexts(answer.result).some((text) => text.trim().length > 0);
  const result =
    answer.outcome === "done" && !confirmed
      ? {
          outcome: "unknown",
          message:
            "autonomous call did not return a valid acknowledgement; do not retry",
        }
      : answer;

  const written = settle(path, work, result.outcome, childThreadId);
  return "value" in written
    ? { ...result, ...written.value }
    : {
        outcome: "unknown",
        message: "could not record delivery outcome; do not retry",
      };
};

export const autonomousSend = async (
  path: string,
  callerThreadId: string,
  data: Record<string, unknown>,
  run: (
    tool: "create_thread" | "send_message_to_thread",
    args: Record<string, unknown>,
  ) => Promise<CallResult>,
): Promise<CallResult> => {
  const resolved = resolveSend(path, callerThreadId, data);
  if (!("value" in resolved)) return resolved;
  return autonomousCall(
    path,
    resolved.value.kind,
    callerThreadId,
    resolved.value.data,
    run,
  );
};
