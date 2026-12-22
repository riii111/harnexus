import { Result } from "better-result";

import {
  forgetAutoRead,
  pendingAutoReads,
  saveAutoRead,
  type PendingAutoRead,
} from "../../infra/autonomy.boundary.ts";
import { isAutomaticTurn } from "../../infra/codex/protocol/turn-trigger.ts";
import type {
  ServerRequest,
  ServerRequestError,
} from "../../infra/codex/server-requests.ts";
import { parseJson } from "../../lib/json.boundary.ts";
import { isObject } from "../../lib/object.ts";
import { delegatedMessage } from "./delegations.ts";
import type { ProjectedReadState } from "./projected-read-state.ts";
import { toolResultTexts } from "./results.ts";

const rpcTimeout = { timeoutMs: 1_000 };
const desktopTimeout = { timeoutMs: 5_000 };

export type AutoReadEvent = {
  event: "turn_auto_read";
  stage: "baseline" | "state" | "history" | "backing" | "sidebar" | "update";
  reason:
    | ServerRequestError["_tag"]
    | "marked"
    | "timeout"
    | "unavailable"
    | "invalid_state"
    | "not_published"
    | "revision_changed"
    | "different_unread"
    | "empty_history"
    | "different_turn"
    | "in_progress"
    | "unverified_origin"
    | "backing_unread"
    | "not_unread"
    | "tool_error"
    | "projection_refused"
    | "superseded";
  attempt: number;
  outcome: "retry" | "stopped" | "recovered" | "marked" | "deferred";
};

type Candidate = {
  turnId?: string;
  baseline: "clean" | "unread" | "unknown";
  fresh: boolean;
  automatic: boolean;
  bridge: boolean;

  turns: string[];
  initialRevision?: string;
  finishing?: boolean;
  completed?: boolean;
  generation?: number;
};

export const createTurnAutoRead = ({
  request,
  statePath,
  projectedReadState,
  log,
}: {
  request: ServerRequest;
  statePath?: string | undefined;
  log?: ((event: AutoReadEvent) => void) | undefined;
  projectedReadState?: ProjectedReadState | undefined;
}) => {
  const candidates = new Map<string, Candidate>();
  const pending = new Map<string, Map<string | number, Candidate>>();

  const chains = new Map<string, PendingAutoRead>();
  const activeIds = new Map<string, string>();
  const storageFailure = () =>
    log?.({
      event: "turn_auto_read",
      stage: "state",
      reason: "unavailable",
      attempt: 1,
      outcome: "stopped",
    });
  const forget = (threadId: string, latest?: string) => {
    if (latest && chains.get(threadId)?.latest !== latest) return;
    chains.delete(threadId);
    if (
      statePath &&
      !("value" in forgetAutoRead(statePath, threadId, latest ?? null))
    )
      storageFailure();
  };

  const bind = (threadId: string, candidate: Candidate, turnId: string) => {
    candidate.turnId = turnId;
    activeIds.set(threadId, turnId);
    candidates.set(threadId, candidate);
    if (
      !candidate.automatic ||
      candidate.baseline === "unread" ||
      (candidate.bridge && candidate.baseline === "unknown" && !candidate.fresh)
    ) {
      forget(threadId);
      return;
    }

    candidate.turns = [...(chains.get(threadId)?.turns ?? []), turnId];
    const row = {
      threadId,
      latest: turnId,
      turns: candidate.turns,
      initialRevision: candidate.initialRevision ?? null,
    };
    chains.set(threadId, row);
    if (
      statePath &&
      candidate.baseline === "clean" &&
      candidate.initialRevision !== undefined &&
      !("value" in saveAutoRead(statePath, row))
    )
      storageFailure();
  };

  const complete = (
    threadId: string,
    candidate: Candidate,
  ): Promise<boolean | undefined> | undefined => {
    if (
      !candidate.completed ||
      candidate.finishing ||
      (pending.get(threadId)?.size ?? 0) > 0
    )
      return;
    if (candidate.turns.length === 0 || candidate.turnId === undefined) {
      candidates.delete(threadId);
      return;
    }

    candidate.finishing = true;
    const generation = candidate.generation ?? 0;
    const current = () =>
      candidates.get(threadId) === candidate &&
      (candidate.generation ?? 0) === generation &&
      (pending.get(threadId)?.size ?? 0) === 0;
    return finish(
      threadId,
      candidate.turnId,
      current,
      candidate.baseline === "unknown" && candidate.fresh,
      candidate,
    ).then((marked) => {
      if (candidates.get(threadId) !== candidate) return marked;
      if (!marked && (candidate.generation ?? 0) !== generation) {
        candidate.finishing = false;
        return complete(threadId, candidate);
      }

      candidates.delete(threadId);
      return marked;
    });
  };

  const resume = (row: PendingAutoRead) => {
    if (candidates.has(row.threadId) || pending.has(row.threadId)) return;
    const candidate: Candidate = {
      automatic: true,
      bridge: false,
      baseline: "clean",
      fresh: false,
      turns: row.turns,
      turnId: row.latest,
      completed: true,
      ...(row.initialRevision !== null && {
        initialRevision: row.initialRevision,
      }),
    };
    candidates.set(row.threadId, candidate);
    return complete(row.threadId, candidate);
  };

  const restore = async (path: string) => {
    const rows = pendingAutoReads(path);
    if (!("value" in rows)) return storageFailure();
    for (const row of rows.value)
      if (!candidates.has(row.threadId) && !pending.has(row.threadId))
        chains.set(row.threadId, row);
    for (const row of rows.value)
      if (chains.get(row.threadId) === row) await resume(row);
  };

  const observe = (
    method: string,
    params: unknown,
  ): Promise<unknown> | undefined => {
    if (method === "initialized" && statePath) return restore(statePath);
    if (!isObject(params) || typeof params.threadId !== "string") return;
    const threadId = params.threadId;
    if (
      method === "thread/readState/update" &&
      isObject(params.operation) &&
      params.operation.type === "unread"
    ) {
      candidates.delete(threadId);
      pending.delete(threadId);
      forget(threadId);
      return;
    }

    if (method === "thread/readState/changed") {
      const row = chains.get(threadId);
      if (row && isObject(params.readState)) {
        if (params.readState.firstUnread) return resume(row);
        if (
          !candidates.has(threadId) &&
          params.readState.firstUnread === null &&
          params.readState.revision !== row.initialRevision
        )
          forget(threadId, row.latest);
      }

      return;
    }

    const requestId = params.requestId;
    if (method === "turn/start") {
      const message = delegatedMessage(params);
      const automatic = isAutomaticTurn(params);
      const candidate: Candidate = {
        baseline: "unread",
        bridge: params.bridge === true,
        automatic,
        turns: [],
        fresh:
          message?.tool === "create_thread" && message.sourceThreadId !== null,
      };
      if (
        typeof params.bridge === "boolean" &&
        (typeof requestId === "string" || typeof requestId === "number")
      ) {
        const active = candidates.get(threadId);
        if (active) active.generation = (active.generation ?? 0) + 1;
        const requests =
          pending.get(threadId) ?? new Map<string | number, Candidate>();
        requests.set(requestId, candidate);
        pending.set(threadId, requests);
      } else {
        candidates.delete(threadId);
        if (automatic) candidates.set(threadId, candidate);
        else forget(threadId);
      }

      if (!automatic) return;
      return startedRead(
        threadId,
        message?.sourceThreadId ?? threadId,
        candidate,
      ).then((baseline) => {
        candidate.baseline = baseline;
      });
    }

    if (
      method === "turn/accepted" ||
      method === "turn/steered" ||
      method === "turn/rejected"
    ) {
      const requests = pending.get(threadId);
      const candidate =
        typeof requestId === "string" || typeof requestId === "number"
          ? requests?.get(requestId)
          : undefined;
      if (typeof requestId === "string" || typeof requestId === "number")
        requests?.delete(requestId);
      if (requests?.size === 0) pending.delete(threadId);
      if (
        method === "turn/accepted" &&
        candidate &&
        typeof params.turnId === "string" &&
        activeIds.get(threadId) !== params.turnId
      ) {
        bind(threadId, candidate, params.turnId);
        return;
      }

      const active = candidates.get(threadId);
      return active && complete(threadId, active);
    }

    const turn = params.turn;
    if (!isObject(turn) || typeof turn.id !== "string") return;
    const candidate = candidates.get(threadId);
    if (method === "turn/started") {
      if (candidate && candidate.turnId === undefined)
        bind(threadId, candidate, turn.id);
      else if (candidate?.turnId !== turn.id && !pending.has(threadId)) {
        candidates.delete(threadId);
        activeIds.set(threadId, turn.id);
        if (chains.get(threadId)?.latest !== turn.id) forget(threadId);
      }

      return;
    }

    if (method === "turn/completed" && activeIds.get(threadId) === turn.id)
      activeIds.delete(threadId);
    if (method === "turn/completed" && !candidate) {
      const row = chains.get(threadId);
      if (row?.latest === turn.id) return resume(row);
    }

    if (
      method !== "turn/completed" ||
      !candidate ||
      candidate.turnId !== turn.id
    )
      return;
    candidate.completed = true;
    return complete(threadId, candidate);
  };

  const read = async (threadId: string) => {
    const projected = projectedReadState?.query("thread/read", { threadId });
    if (projected !== undefined) return Result.ok(projected);
    return request("thread/read", { threadId }, rpcTimeout);
  };

  const startedRead = async (
    threadId: string,
    caller: string,
    candidate: Candidate,
  ): Promise<Candidate["baseline"]> => {
    const snapshot = await read(threadId);
    const result = snapshot.isOk() ? snapshot.value : undefined;
    if (isObject(result) && isObject(result.readState)) {
      if (typeof result.readState.revision === "string")
        candidate.initialRevision = result.readState.revision;
      const first = result.readState.firstUnread;
      return first === null ||
        (isObject(first) &&
          first.type === "turn" &&
          typeof first.turnId === "string" &&
          chains.get(threadId)?.turns.includes(first.turnId))
        ? "clean"
        : "unread";
    }

    const sidebar = await sidebarUnread(threadId, caller);
    if (typeof sidebar !== "boolean" && !candidate.fresh)
      log?.({
        event: "turn_auto_read",
        stage: "baseline",
        reason: sidebar,
        outcome: candidate.bridge ? "stopped" : "deferred",
        attempt: 1,
      });
    return sidebar === true
      ? "unread"
      : sidebar === false
        ? "clean"
        : "unknown";
  };

  const sidebarUnread = async (
    threadId: string,
    caller: string,
  ): Promise<boolean | AutoReadEvent["reason"]> => {
    const visited = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const result = await request(
        "mcpServer/tool/call",
        {
          threadId: caller,
          server: "codex_app",
          tool: "list_threads",
          arguments: {
            mode: "history",
            source: "codex",
            limit: 50,
            ...(cursor && { cursor }),
          },
        },
        desktopTimeout,
      );
      if (result.isErr()) return failureReason(result.error);
      if (!isObject(result.value)) return "invalid_state";
      if (result.value.isError) return "tool_error";
      const body = parseJson(toolResultTexts(result.value)[0] ?? "").unwrapOr(
        null,
      );
      if (!isObject(body) || !Array.isArray(body.threads))
        return "invalid_state";
      const entry: unknown = body.threads.find(
        (item) =>
          isObject(item) &&
          item.id === threadId &&
          item.kind === "codex" &&
          item.hostId === "local",
      );
      if (
        entry === undefined &&
        typeof body.nextCursor === "string" &&
        body.nextCursor &&
        !visited.has(body.nextCursor)
      ) {
        cursor = body.nextCursor;
        visited.add(cursor);
        continue;
      }

      if (!isObject(entry) || typeof entry.isUnread !== "boolean")
        return "unavailable";
      return entry.isUnread || entry.status === "idle"
        ? entry.isUnread
        : "unavailable";
    }
  };

  const finish = async (
    threadId: string,
    turnId: string,
    current: () => boolean,
    fresh: boolean,
    candidate: Candidate,
  ) => {
    const { initialRevision, turns } = candidate;
    let attempt = 1;
    let lastRetry: Pick<AutoReadEvent, "stage" | "reason"> | undefined;
    const stop = (
      stage: AutoReadEvent["stage"],
      reason: AutoReadEvent["reason"],
    ) => {
      if (
        current() &&
        [
          "revision_changed",
          "not_unread",
          "different_unread",
          "different_turn",
          "unverified_origin",
          "backing_unread",
        ].includes(reason)
      )
        forget(threadId, turnId);
      log?.({
        event: "turn_auto_read",
        stage,
        reason,
        outcome: "stopped",
        attempt,
      });
      return false;
    };

    const retry = async (
      stage: AutoReadEvent["stage"],
      reason: AutoReadEvent["reason"],
    ) => {
      if (
        attempt >=
        (reason === "not_published" || reason === "in_progress" ? 6 : 3)
      )
        return stop(stage, reason);
      lastRetry = { stage, reason };
      log?.({
        event: "turn_auto_read",
        stage,
        reason,
        outcome: "retry",
        attempt,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, attempt * 250));
      attempt++;
      return current() || stop(stage, "superseded");
    };

    const success = () => {
      forget(threadId, turnId);
      if (!lastRetry)
        log?.({
          event: "turn_auto_read",
          stage: "update",
          reason: "marked",
          outcome: "marked",
          attempt,
        });
      else
        log?.({
          event: "turn_auto_read",
          ...lastRetry,
          outcome: "recovered",
          attempt,
        });
      return true;
    };

    // Pin the first matching unread revision across history retries so a later manual mark cannot replace it.
    let revision: string | undefined;
    let firstId = turnId;
    for (;;) {
      const snapshot = await read(threadId);
      const result = snapshot.isOk() ? snapshot.value : undefined;
      if (!current()) return stop("state", "superseded");
      if (!isObject(result)) {
        if (
          await retry(
            "state",
            snapshot.isErr() ? failureReason(snapshot.error) : "unavailable",
          )
        )
          continue;
        return false;
      }

      const state = result.readState;
      if (state === null) {
        if (candidate.baseline === "unknown" && !fresh)
          return stop("state", "unverified_origin");
        if (
          revision !== undefined ||
          initialRevision !== undefined ||
          attempt > 1
        )
          return stop("state", "unavailable");
      } else {
        if (!isObject(state) || typeof state.revision !== "string")
          return stop("state", "invalid_state");
        if (revision !== undefined && state.revision !== revision)
          return stop("state", "revision_changed");
        if (state.firstUnread === null && state.revision === initialRevision) {
          // A local runtime can finish without publishing a turn to the backing server.
          if (
            candidate.bridge &&
            !projectedReadState?.owns(threadId) &&
            initialRevision !== undefined
          ) {
            revision = state.revision;
            break;
          }

          if (await retry("state", "not_published")) continue;
          return false;
        }

        if (
          !isObject(state.firstUnread) ||
          state.firstUnread.type !== "turn" ||
          typeof state.firstUnread.turnId !== "string" ||
          !turns.includes(state.firstUnread.turnId)
        )
          return stop(
            "state",
            state.firstUnread === null ? "not_unread" : "different_unread",
          );
        firstId = state.firstUnread.turnId;
        revision = state.revision;
        if (projectedReadState?.owns(threadId)) {
          const backing = await request(
            "thread/read",
            { threadId },
            rpcTimeout,
          );
          if (!current()) return stop("backing", "superseded");
          if (backing.isErr()) {
            if (await retry("backing", failureReason(backing.error))) continue;
            return false;
          }

          if (!projectedReadState.isBackingRead(threadId, backing.value))
            return stop("backing", "backing_unread");
          return projectedReadState.markTurnRead(
            threadId,
            turnId,
            revision,
            firstId,
          )
            ? success()
            : stop("update", "projection_refused");
        }
      }

      if (candidate.bridge && revision === undefined && !fresh) break;
      const history = await request(
        "thread/turns/list",
        {
          threadId,
          limit: fresh ? 2 : turns.length - turns.indexOf(firstId),
          sortDirection: "desc",
          itemsView: fresh ? "full" : "summary",
        },
        rpcTimeout,
      );
      if (!current()) return stop("history", "superseded");
      const data: unknown =
        history.isOk() && isObject(history.value)
          ? history.value.data
          : undefined;
      const latest: unknown = Array.isArray(data) ? data[0] : undefined;
      if (isObject(latest) && latest.id !== turnId) {
        if (
          revision !== undefined &&
          typeof latest.id === "string" &&
          turns.includes(latest.id) &&
          (await retry("history", "in_progress"))
        )
          continue;
        return stop("history", "different_turn");
      }

      if (!isObject(latest) || latest.status === "inProgress") {
        const reason = history.isErr()
          ? failureReason(history.error)
          : isObject(latest)
            ? "in_progress"
            : "empty_history";
        // Desktop has no conditional write, so never extend its manual-mark race with a retry.
        if (revision === undefined) return stop("history", reason);
        if (await retry("history", reason)) continue;
        return false;
      }

      if (
        firstId !== turnId &&
        (!Array.isArray(data) ||
          !data.every(
            (entry: unknown) =>
              isObject(entry) &&
              typeof entry.id === "string" &&
              turns.includes(entry.id),
          ) ||
          !data.some(
            (entry: unknown) => isObject(entry) && entry.id === firstId,
          ))
      )
        return stop("history", "unverified_origin");
      if (fresh && (!Array.isArray(data) || !freshHistory(data)))
        return stop("history", "unverified_origin");
      break;
    }

    const guardWrite = (send: () => void) => {
      if (!current()) return false;
      // A rejected start can resume a suspended check, so retire the candidate before the write can go unanswered.
      candidates.delete(threadId);
      forget(threadId, turnId);
      send();
      return true;
    };

    if (revision === undefined) {
      const unread = await sidebarUnread(threadId, threadId);
      if (!current()) return stop("sidebar", "superseded");
      if (unread !== true)
        return stop("sidebar", unread === false ? "not_unread" : unread);
      const marked = await request(
        "mcpServer/tool/call",
        {
          threadId,
          server: "codex_app",
          tool: "set_thread_read_state",
          arguments: { threadId, read: true },
        },
        { ...desktopTimeout, guardWrite },
      );
      if (marked.isErr()) return stop("update", failureReason(marked.error));
      return isObject(marked.value) && !marked.value.isError
        ? success()
        : stop("update", "tool_error");
    }

    for (;;) {
      const updated = await request(
        "thread/readState/update",
        {
          threadId,
          expectedRevision: revision,
          operation: { type: "read" },
        },
        { ...rpcTimeout, guardWrite },
      );
      if (updated.isOk()) return success();
      if (updated.error._tag === "ServerRequestNotSent" && current()) {
        if (await retry("update", "ServerRequestNotSent")) continue;
        return false;
      }

      return stop("update", failureReason(updated.error));
    }
  };

  return { observe };
};

const failureReason = (error: ServerRequestError) =>
  error._tag === "ServerRequestUnanswered" && error.timedOut
    ? "timeout"
    : error._tag;

const freshHistory = (history: unknown[]) => {
  if (
    history.length !== 1 ||
    !isObject(history[0]) ||
    !Array.isArray(history[0].items)
  )
    return false;
  const input: unknown = history[0].items.find(
    (item: unknown) =>
      isObject(item) &&
      (item.type === "userMessage" || item.type === "functionCallOutput"),
  );
  return (
    isObject(input) &&
    input.type === "functionCallOutput" &&
    input.name === "create_thread"
  );
};
