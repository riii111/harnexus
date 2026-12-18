import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { parseJson } from "../../lib/json.boundary.ts";
import { isObject } from "../../lib/object.ts";
import { delegatedMessage } from "./delegations.ts";
import type { ProjectedReadState } from "./projected-read-state.ts";
import { toolResultTexts } from "./results.ts";

const rpcTimeout = { timeoutMs: 1_000 };
const desktopTimeout = { timeoutMs: 5_000 };

type Candidate = { turnId?: string; clean: boolean; finishing?: boolean };

export const createTurnAutoRead = ({
  request,
  projectedReadState,
}: {
  request: ServerRequest;
  projectedReadState?: ProjectedReadState | undefined;
}) => {
  const candidates = new Map<string, Candidate>();

  const observe = (
    method: string,
    params: unknown,
  ): Promise<unknown> | undefined => {
    if (!isObject(params) || typeof params.threadId !== "string") return;
    const threadId = params.threadId;
    if (method === "turn/start") {
      candidates.delete(threadId);
      const message = delegatedMessage(params);
      if (!message) return;
      const candidate: Candidate = { clean: false };
      candidates.set(threadId, candidate);
      return startedRead(threadId, message.sourceThreadId ?? threadId)
        .catch(() => false)
        .then((clean) => {
          if (candidates.get(threadId) === candidate) candidate.clean = clean;
        });
    }

    const turn = params.turn;
    if (!isObject(turn) || typeof turn.id !== "string") return;
    const candidate = candidates.get(threadId);
    if (method === "turn/started") {
      if (candidate && candidate.turnId === undefined)
        candidate.turnId = turn.id;
      else candidates.delete(threadId);
      return;
    }

    if (
      method !== "turn/completed" ||
      !candidate ||
      candidate.turnId !== turn.id ||
      candidate.finishing
    )
      return;
    if (!candidate.clean) {
      candidates.delete(threadId);
      return;
    }

    candidate.finishing = true;
    const current = () => candidates.get(threadId) === candidate;
    return finish(threadId, turn.id, current)
      .catch(() => false)
      .finally(() => {
        if (current()) candidates.delete(threadId);
      });
  };

  const read = async (threadId: string) => {
    const projected = projectedReadState?.query("thread/read", { threadId });
    if (projected !== undefined) return projected;
    const result = await request("thread/read", { threadId }, rpcTimeout);
    return result.isOk() ? result.value : undefined;
  };

  const startedRead = async (threadId: string, caller: string) => {
    const result = await read(threadId);
    if (!isObject(result)) return false;
    if (result.readState === null)
      return (await sidebarUnread(threadId, caller)) === false;
    return isObject(result.readState) && result.readState.firstUnread === null;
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
    return isObject(entry) &&
      entry.status === "idle" &&
      typeof entry.isUnread === "boolean"
      ? entry.isUnread
      : undefined;
  };

  const finish = async (
    threadId: string,
    turnId: string,
    current: () => boolean,
  ) => {
    const result = await read(threadId);
    if (!current() || !isObject(result)) return false;
    if (result.readState === null) {
      const history = await request(
        "thread/turns/list",
        { threadId, limit: 1, sortDirection: "desc", itemsView: "full" },
        rpcTimeout,
      );
      if (
        !current() ||
        history.isErr() ||
        !isObject(history.value) ||
        !Array.isArray(history.value.data) ||
        !isObject(history.value.data[0]) ||
        history.value.data[0].id !== turnId ||
        history.value.data[0].status === "inProgress"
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
      { threadId, limit: 1, sortDirection: "desc", itemsView: "full" },
      rpcTimeout,
    );
    if (
      !current() ||
      history.isErr() ||
      !isObject(history.value) ||
      !Array.isArray(history.value.data) ||
      !isObject(history.value.data[0]) ||
      history.value.data[0].id !== turnId ||
      history.value.data[0].status === "inProgress"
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
