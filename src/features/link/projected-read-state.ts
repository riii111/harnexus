import { z } from "zod";

import {
  type ResultOrigin,
  type ResultTurn,
  enrollProjectedReadState,
  finishProjectedTurn,
  listProjectedStates,
  markProjectedResultRead,
  markProjectedState,
  readProjectedState,
  suspendProjectedReadState,
} from "../../infra/autonomy.boundary.ts";
import { codexVersion } from "../../infra/codex/protocol/versions.ts";
import { isObject } from "../../lib/object.ts";
import { readResultOrigin, unreadTurnLimit } from "./autonomous-results.ts";

const mark = z.object({
  threadId: z.string(),
  expectedRevision: z.string(),
  operation: z.object({ type: z.enum(["read", "unread"]) }),
});

type Turn = {
  id: string;
  status: string;
  items: Record<string, unknown>[];
  historyId?: string;
};

export type ProjectedReadState = ReturnType<typeof createProjectedReadState>;

// A projected thread's visible completion does not reach the native app
// server. Serve the same revisioned protocol for those threads only.
export const createProjectedReadState = ({
  path,
  send,
  isProjected,
  requireHistory,
}: {
  path: string;
  send: (message: object) => void;
  isProjected: (threadId: string) => boolean;
  requireHistory: (threadId: string) => boolean;
}) => {
  let requested = false;
  let enabled = false;
  const live = new Map<string, Turn[]>();
  const latest = (threadId: string) => live.get(threadId)?.[0];
  const starting = new Set<string>();
  const unavailable = new Set<string>();

  const enable = (params: Record<string, unknown>) => {
    enabled = false;
    const caps = params.capabilities;
    requested =
      isObject(caps) &&
      caps.experimentalApi === true &&
      !(
        Array.isArray(caps.optOutNotificationMethods) &&
        caps.optOutNotificationMethods.includes("thread/readState/changed")
      );
  };

  const initialized = (result: Record<string, unknown>) => {
    const version = codexVersion(result.userAgent);
    const match = version?.match(/^(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+))?/);
    if (!match) return;
    const [, major, minor, patch, alpha] = match;
    // Match the first backend version with the Desktop read-state protocol.
    enabled =
      requested &&
      (Number(major) > 0 ||
        Number(minor) > 163 ||
        (Number(minor) === 163 &&
          (Number(patch) > 0 || alpha === undefined || Number(alpha) >= 4)));
  };

  const state = (threadId: string) => {
    if (!enabled || !isProjected(threadId) || unavailable.has(threadId))
      return null;
    const result = readProjectedState(path, threadId);
    return "value" in result ? result.value : null;
  };

  const forApp = (readState: ReturnType<typeof state>) => {
    if (!readState) return null;
    const { firstUnread, revision } = readState;
    return {
      revision,
      firstUnread:
        firstUnread?.type === "turn"
          ? {
              type: "turn",
              turnId: firstUnread.historyId ?? firstUnread.turnId,
            }
          : firstUnread,
    };
  };

  const statesForApp = (
    threadIds: readonly string[],
    native: Record<string, unknown>,
  ) => {
    if (!enabled) return {};
    const scoped = threadIds.filter(
      (id) => isProjected(id) && !unavailable.has(id),
    );
    if (scoped.length === 0) return {};
    const result = listProjectedStates(path, scoped);
    return "value" in result
      ? Object.fromEntries(
          result.value.flatMap(({ threadId, receipt }) =>
            suspendIfNative(threadId, native[threadId])
              ? []
              : [[threadId, forApp(receipt)]],
          ),
        )
      : {};
  };

  const suspend = (threadId: string) => {
    unavailable.add(threadId);
    suspendProjectedReadState(path, threadId);
  };

  // The backing app-server remains at its fresh initial receipt while turns
  // are projected. A non-initial revision means another writer acted, even
  // when that action was explicitly marking a formerly native thread read.
  const initialNativeReceipt = (threadId: string, readState: unknown) =>
    isObject(readState) &&
    readState.revision === `initial:${threadId}` &&
    readState.firstUnread === null;
  const suspendIfNative = (threadId: string, readState: unknown) => {
    if (!isObject(readState) || initialNativeReceipt(threadId, readState))
      return false;
    suspend(threadId);
    return true;
  };

  const stateForApp = (threadId: string, native: unknown) => {
    const saved = state(threadId);
    if (!saved || suspendIfNative(threadId, native)) return null;
    return forApp(saved);
  };

  const isBackingRead = (threadId: string, result: unknown) => {
    if (!isObject(result) || !Object.hasOwn(result, "readState")) return false;
    return (
      !suspendIfNative(threadId, result.readState) &&
      initialNativeReceipt(threadId, result.readState)
    );
  };

  const publish = (
    threadId: string,
    readState: NonNullable<ReturnType<typeof state>>,
  ) => {
    send({
      method: "thread/readState/changed",
      params: { threadId, readState: forApp(readState) },
    });
  };

  const prepare = (params: Record<string, unknown>) => {
    if (!enabled || typeof params.threadId !== "string") return undefined;
    const { threadId } = params;
    const origin = readResultOrigin(params.toolOutput);
    if (origin?.kind !== "delegate") return undefined;

    // Buffer any starting notifications but wait for delegation binding before
    // making an authoritative receipt visible to the app.
    starting.add(threadId);
    return (accepted: boolean) => {
      starting.delete(threadId);
      if (accepted) enrollProjectedReadState(path, threadId, origin);
      if (!state(threadId)) live.delete(threadId);
    };
  };

  const observeTurn = (message: object, historyId?: string) => {
    if (!enabled || !isObject(message) || !isObject(message.params)) return;
    const { threadId, turn, item, turnId } = message.params;
    if (typeof threadId !== "string") return;
    if (message.method === "turn/started") {
      const current = state(threadId);
      if (
        !isObject(turn) ||
        typeof turn.id !== "string" ||
        !(starting.has(threadId) || current)
      )
        return;
      const history =
        current?.firstUnread?.type === "turn" ? live.get(threadId) : undefined;
      live.set(threadId, [
        { id: turn.id, status: "inProgress", items: [] },
        ...(history ?? []).slice(0, unreadTurnLimit - 1),
      ]);
      return;
    }

    const current = latest(threadId);
    if (!current || current.status !== "inProgress") return;
    if (
      message.method === "item/completed" &&
      turnId === current.id &&
      isObject(item) &&
      (item.type === "userMessage" || item.type === "functionCallOutput")
    ) {
      current.items.push(item);
      return;
    }

    if (
      message.method !== "turn/completed" ||
      !isObject(turn) ||
      turn.id !== current.id ||
      typeof turn.status !== "string" ||
      turn.status === "inProgress"
    )
      return;
    current.status = turn.status;
    if (historyId !== undefined) current.historyId = historyId;
    const visible =
      (Array.isArray(turn.items) &&
        turn.items.some(
          (entry) => isObject(entry) && entry.type === "agentMessage",
        )) ||
      (turn.status === "failed" && isObject(turn.error));
    if (!visible) return;

    // Report read state before the visible terminal result, just like Codex.
    const result = finishProjectedTurn(path, threadId, current.id, historyId);
    if ("value" in result && result.value) publish(threadId, result.value);
  };

  const query = (method: string, params: unknown) => {
    if (
      (method !== "thread/read" && method !== "thread/turns/list") ||
      !isObject(params) ||
      typeof params.threadId !== "string"
    )
      return undefined;
    const saved = state(params.threadId);
    if (!saved) return undefined;
    return method === "thread/read"
      ? { readState: saved }
      : {
          data: (live.get(params.threadId) ?? []).slice(
            0,
            Number(params.limit),
          ),
        };
  };

  const markDeliveredRead = (
    event: ResultOrigin,
    expected: ResultTurn,
    revision: string,
    firstUnreadTurnId: string,
  ) => {
    const source = event.sourceThreadId;
    if (!state(source)) return unavailable.has(source) ? false : undefined;
    const current = latest(source);
    const unread = live.get(source) ?? [];
    const first = unread.findIndex((turn) => turn.id === firstUnreadTurnId);
    if (
      current?.id !== expected.id ||
      current.status !== "completed" ||
      current.items.length !== 1 ||
      current.items[0]?.id !== expected.inputId ||
      (requireHistory(source) &&
        (first < 0 ||
          unread.slice(0, first + 1).some((turn) => !turn.historyId)))
    )
      return false;

    const result = markProjectedResultRead(
      path,
      event,
      revision,
      firstUnreadTurnId,
    );
    if (!("value" in result) || !result.value) return false;
    publish(source, result.value);
    return true;
  };

  const update = (id: number | string, params: Record<string, unknown>) => {
    if (typeof params.threadId !== "string" || !state(params.threadId))
      return false;
    const parsed = mark.safeParse(params);
    if (!parsed.success) {
      send({
        id,
        error: { code: -32602, message: "invalid read state update" },
      });
      return true;
    }

    const { threadId, expectedRevision, operation } = parsed.data;
    const result = markProjectedState(
      path,
      threadId,
      expectedRevision,
      operation.type === "unread",
    );
    if (!("value" in result) || !result.value.updated) {
      send({
        id,
        error: {
          code: -32600,
          message: "thread read state changed",
          data: {
            reason: "readStateConflict",
            readState: "value" in result ? forApp(result.value.state) : null,
          },
        },
      });
      return true;
    }

    send({ id, result: { readState: forApp(result.value.updated) } });
    publish(threadId, result.value.updated);
    return true;
  };

  // An upstream read-state change for a projected id signals a second
  // authority. Preserve that change and disable this bridge's cleanup for it.
  const seeNativeReadState = (params: unknown) => {
    if (
      isObject(params) &&
      typeof params.threadId === "string" &&
      state(params.threadId)
    )
      suspend(params.threadId);
  };

  return {
    enable,
    initialized,
    stateForApp,
    isBackingRead,
    statesForApp,
    prepare,
    observeTurn,
    query,
    markDeliveredRead,
    update,
    seeNativeReadState,
    owns: (id: string) => state(id) !== null,
  };
};
