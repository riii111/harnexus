import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { parseJson } from "../../lib/json.boundary.ts";
import { isObject } from "../../lib/object.ts";
import { delegatedMessage } from "./delegations.ts";
import type { ProjectedReadState } from "./projected-read-state.ts";
import { toolResultTexts } from "./results.ts";

const rpcTimeout = { timeoutMs: 1_000 };
const desktopTimeout = { timeoutMs: 5_000 };

type Candidate = {
  turnId?: string;
  baseline: "clean" | "unread" | "unknown";
  fresh: boolean;
  finishing?: boolean;
  completed?: boolean;
  generation?: number;
};

export const createTurnAutoRead = ({
  request,
  projectedReadState,
}: {
  request: ServerRequest;
  projectedReadState?: ProjectedReadState | undefined;
}) => {
  const candidates = new Map<string, Candidate>();
  const pending = new Map<string, Map<string | number, Candidate>>();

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
    if (
      (candidate.baseline !== "clean" &&
        !(candidate.baseline === "unknown" && candidate.fresh)) ||
      candidate.turnId === undefined
    ) {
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
      candidate.baseline === "unknown",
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

  const observe = (
    method: string,
    params: unknown,
  ): Promise<unknown> | undefined => {
    if (!isObject(params) || typeof params.threadId !== "string") return;
    const threadId = params.threadId;
    const requestId = params.requestId;
    if (method === "turn/start") {
      const message = delegatedMessage(params);
      const candidate: Candidate = {
        baseline: "unread",
        fresh:
          message?.tool === "create_thread" && message.sourceThreadId !== null,
      };
      if (
        params.bridge === true &&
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
        if (message) candidates.set(threadId, candidate);
      }

      if (!message) return;
      return startedRead(threadId, message.sourceThreadId ?? threadId).then(
        (baseline) => {
          candidate.baseline = baseline;
        },
      );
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
      if (method === "turn/accepted") {
        candidates.delete(threadId);
        if (candidate && typeof params.turnId === "string") {
          candidate.turnId = params.turnId;
          candidates.set(threadId, candidate);
        }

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
        candidate.turnId = turn.id;
      else if (candidate?.turnId !== turn.id) candidates.delete(threadId);
      return;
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
    if (projected !== undefined) return projected;
    const result = await request("thread/read", { threadId }, rpcTimeout);
    return result.isOk() ? result.value : undefined;
  };

  const startedRead = async (
    threadId: string,
    caller: string,
  ): Promise<Candidate["baseline"]> => {
    const result = await read(threadId);
    if (isObject(result) && isObject(result.readState))
      return result.readState.firstUnread === null ? "clean" : "unread";
    const sidebar = await sidebarUnread(threadId, caller);
    return sidebar === true
      ? "unread"
      : sidebar === false
        ? "clean"
        : "unknown";
  };

  const sidebarUnread = async (threadId: string, caller: string) => {
    const result = await request(
      "mcpServer/tool/call",
      {
        threadId: caller,
        server: "codex_app",
        tool: "list_threads",
        arguments: { limit: 50 },
      },
      desktopTimeout,
    );
    if (result.isErr() || !isObject(result.value) || result.value.isError)
      return;
    const body = parseJson(toolResultTexts(result.value)[0] ?? "").unwrapOr(
      null,
    );
    if (!isObject(body) || !Array.isArray(body.threads)) return;
    const entry: unknown = body.threads.find(
      (item) =>
        isObject(item) &&
        item.id === threadId &&
        item.kind === "codex" &&
        item.hostId === "local",
    );
    if (!isObject(entry) || typeof entry.isUnread !== "boolean")
      return undefined;
    return entry.isUnread || entry.status === "idle"
      ? entry.isUnread
      : undefined;
  };

  const finish = async (
    threadId: string,
    turnId: string,
    current: () => boolean,
    fresh: boolean,
  ) => {
    const result = await read(threadId);
    if (!current() || !isObject(result)) return false;
    if (result.readState === null) {
      const history = await request(
        "thread/turns/list",
        {
          threadId,
          limit: fresh ? 2 : 1,
          sortDirection: "desc",
          itemsView: "full",
        },
        rpcTimeout,
      );
      if (
        !current() ||
        history.isErr() ||
        !isObject(history.value) ||
        !Array.isArray(history.value.data) ||
        !isObject(history.value.data[0]) ||
        history.value.data[0].id !== turnId ||
        history.value.data[0].status === "inProgress" ||
        (fresh && !freshHistory(history.value.data))
      )
        return false;
      if ((await sidebarUnread(threadId, threadId)) !== true || !current())
        return false;
      const marked = await request(
        "mcpServer/tool/call",
        {
          threadId,
          server: "codex_app",
          tool: "set_thread_read_state",
          arguments: { threadId, read: true },
        },
        {
          ...desktopTimeout,
          guardWrite: (send) => {
            if (!current()) return false;
            send();
            return true;
          },
        },
      );
      return marked.isOk() && isObject(marked.value) && !marked.value.isError;
    }

    const state = result.readState;
    if (
      !isObject(state) ||
      typeof state.revision !== "string" ||
      !isObject(state.firstUnread) ||
      state.firstUnread.type !== "turn" ||
      state.firstUnread.turnId !== turnId
    )
      return false;
    if (projectedReadState?.owns(threadId)) {
      const backing = await request("thread/read", { threadId }, rpcTimeout);
      if (
        !current() ||
        backing.isErr() ||
        !projectedReadState.isBackingRead(threadId, backing.value)
      )
        return false;
      return projectedReadState.markTurnRead(threadId, turnId, state.revision);
    }

    const history = await request(
      "thread/turns/list",
      {
        threadId,
        limit: fresh ? 2 : 1,
        sortDirection: "desc",
        itemsView: "full",
      },
      rpcTimeout,
    );
    if (
      !current() ||
      history.isErr() ||
      !isObject(history.value) ||
      !Array.isArray(history.value.data) ||
      !isObject(history.value.data[0]) ||
      history.value.data[0].id !== turnId ||
      history.value.data[0].status === "inProgress" ||
      (fresh && !freshHistory(history.value.data))
    )
      return false;
    const updated = await request(
      "thread/readState/update",
      {
        threadId,
        expectedRevision: state.revision,
        operation: { type: "read" },
      },
      {
        ...rpcTimeout,
        guardWrite: (send) => {
          if (!current()) return false;
          send();
          return true;
        },
      },
    );
    return updated.isOk();
  };

  return { observe };
};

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
