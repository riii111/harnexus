import type { EffortRule, ModelCatalog } from "../../infra/claude/models.ts";
import type { CursorModel } from "../../infra/cursor/models.ts";
import { isObject } from "../../lib/object.ts";
import type { ProjectedReadState } from "../link/projected-read-state.ts";
import {
  type HistoryTurn,
  type LiveTurn,
  withLiveTurn,
} from "./history/history.view.ts";
import {
  type createHistoryRequests,
  endsLive,
  shortId,
  withLiveStatus,
  withResumeHistory,
  withTurns,
} from "./history/request.ts";
import { encode } from "./json-line.ts";
import {
  shownEffort,
  withClaudeModels,
  withCursorModels,
} from "./model-list.ts";
import type { createCompatibility } from "./route-compatibility.ts";
import type { createSideChats, Opened } from "./side-chat/side-chat.ts";
import type { SubagentRequests } from "./subagents/requests.ts";
import type { Thread } from "./thread-request.ts";
import type { ThreadValues } from "./thread-values.ts";
import type { ThreadEnd } from "./turn/turn-runtime.ts";

const cursorHistoryError = (message: Record<string, unknown>) =>
  encode({
    id: message.id,
    error: {
      code: -32603,
      message: "Harnexus cannot read this thread's Cursor conversation record.",
    },
  });

type History = ReturnType<typeof createHistoryRequests>;

type SideChats = ReturnType<typeof createSideChats>;

type ThreadOpen = {
  kind: "threadOpen";
  createdByStart: boolean;
  createdModel: string | null;
  forkOf: string | null;
  history: ReturnType<History["load"]> | null;
  shownModel: string | null;
  params: Record<string, unknown>;
  sideChat: Opened | null;
};

// createdModel is the Claude model a thread/start asked for, which the server never sees; history is the Claude thread's record being read while the server opens the thread; shownModel is the Codex model a reopened side chat was switched to, which the response shows in place of the Claude thread's; sideChat is where the main conversation stood when a side chat of a Claude thread opened.
export type Pending =
  | { kind: "initialize" }
  | { kind: "modelList"; cursor: string | null }
  | ThreadOpen
  | {
      kind: "threadRead";
      threadId: string;
      history: ReturnType<History["load"]> | null;
    }
  | { kind: "childList"; params: Record<string, unknown> }
  | { kind: "threadList" }
  | { kind: "threadEnd"; threadId: string; ended: ThreadEnd }
  | { kind: "threadRestore"; threadId: string };

export type ResponseEvent =
  | { event: "model_id_collision"; model: string }
  | {
      event: "claude_history_served";
      method: "thread/resume" | "thread/read";
      thread: string;
      excludeTurns: boolean;
      initialPage: boolean;
      picked: boolean;
      turns: number;
      newest: string | null;
    };

type Deps = {
  projectedReadState?: ProjectedReadState;
  turns: {
    adoptFork: (
      threadId: string,
      thread: Thread,
      sourceId: string,
    ) => Promise<void>;
    liveTurnOf: (threadId: string) => LiveTurn | null;
    releaseThread: (threadId: string, ended: ThreadEnd) => void;
    restoreThread: (threadId: string) => void;
  };
  threads: Pick<
    ThreadValues,
    "adopt" | "threadOf" | "modeOf" | "effortOf" | "consumePick"
  > &
    Partial<Pick<ThreadValues, "isCursorThread">>;
  sideChats: Pick<
    SideChats,
    "remember" | "ready" | "release" | "releaseReservation" | "showsCodex"
  >;
  subagents: Pick<SubagentRequests, "withChildren" | "remember">;
  compatibility: ReturnType<typeof createCompatibility>;
  claudeModels: ModelCatalog["models"];
  cursorModels?: () => readonly CursorModel[];
  noteServerModels?: (
    models: unknown[],
    cursor: string | null,
    nextCursor: unknown,
  ) => void;
  effortRule: EffortRule;
  rememberCwd: (threadId: string, cwd: string) => void;
  noteNewThread?: (threadId: string) => void;
  log: (event: ResponseEvent) => void;
};

export const openingThread = (
  params: Record<string, unknown>,
  opened: Partial<Omit<ThreadOpen, "kind" | "params">> = {},
): ThreadOpen => ({
  kind: "threadOpen",
  createdByStart: false,
  createdModel: null,
  forkOf: null,
  history: null,
  shownModel: null,
  sideChat: null,
  ...opened,
  params,
});

export const createServerResponses = ({
  turns,
  threads,
  sideChats,
  subagents,
  compatibility,
  claudeModels,
  cursorModels = () => [],
  noteServerModels = () => {},
  effortRule,
  rememberCwd,
  noteNewThread = () => {},
  projectedReadState,
  log,
}: Deps) => {
  const rewrite = (
    request: Pending,
    line: Buffer,
    message: Record<string, unknown>,
  ): Buffer | Promise<Buffer> => {
    if (request.kind === "initialize" || request.kind === "modelList") {
      if (compatibility.judge(request.kind, message)) return line;
    }

    if (!isObject(message.result)) {
      const reservation =
        request.kind === "threadOpen"
          ? request.sideChat?.reservation
          : undefined;
      if (
        reservation !== undefined &&
        isObject(message.error) &&
        typeof message.error.code === "number" &&
        [-32700, -32600, -32601, -32602].includes(message.error.code)
      ) {
        return sideChats.releaseReservation(reservation).then(() => line);
      }

      return line;
    }

    const result = message.result;
    switch (request.kind) {
      case "initialize":
        compatibility.noteInitialized(result);
        projectedReadState?.initialized(result);
        return line;
      case "modelList":
        return rewriteModelList(line, message, result, request.cursor);
      case "threadList": {
        const updated = withProjectedList(result);
        return updated === result
          ? line
          : encode({ ...message, result: updated });
      }

      case "childList":
        return encode({
          ...message,
          result: withProjectedList(
            subagents.withChildren(result, request.params),
          ),
        });
      // A response that opens a Claude thread waits for its history, which holds back the server's later lines until it is read.
      case "threadRead":
        return rewriteThreadRead(line, message, result, request);
      case "threadOpen":
        return rewriteThreadOpen(line, message, result, request);
      case "threadEnd":
        turns.releaseThread(request.threadId, request.ended);
        sideChats.release(request.threadId, request.ended);
        return line;
      case "threadRestore":
        turns.restoreThread(request.threadId);
        return line;
    }
  };

  const withProjectedList = (result: Record<string, unknown>) => {
    if (!projectedReadState || !Array.isArray(result.data)) return result;
    const ids = (result.data as unknown[]).flatMap((item) =>
      isObject(item) && typeof item.id === "string" ? [item.id] : [],
    );
    const nativeStates = isObject(result.readStates) ? result.readStates : {};
    const states = projectedReadState.statesForApp(ids, nativeStates);
    return Object.keys(states).length === 0
      ? result
      : {
          ...result,
          readStates: { ...nativeStates, ...states },
        };
  };

  const rewriteModelList = (
    line: Buffer,
    message: Record<string, unknown>,
    result: Record<string, unknown>,
    cursor: string | null,
  ) => {
    if (compatibility.isIncompatible()) return line;
    if (Array.isArray(result.data))
      noteServerModels(result.data, cursor, result.nextCursor ?? null);
    const listed = withClaudeModels(result, claudeModels(), effortRule);
    for (const model of listed.collisions) {
      log({ event: "model_id_collision", model });
    }

    return encode({
      ...message,
      result: withCursorModels(listed.result, cursorModels()),
    });
  };

  const rewriteThreadRead = (
    line: Buffer,
    message: Record<string, unknown>,
    result: Record<string, unknown>,
    request: Extract<Pending, { kind: "threadRead" }>,
  ) => {
    const currentResult = () => {
      const readState = projectedReadState?.stateForApp(
        request.threadId,
        result.readState,
      );
      return readState ? { ...result, readState } : result;
    };

    if (request.history === null) {
      const live = turns.liveTurnOf(request.threadId) !== null;
      const shown = currentResult();
      return live || shown !== result
        ? encode({ ...message, result: withLiveStatus(shown, live) })
        : line;
    }

    return serveHistory(
      "thread/read",
      request.history,
      {
        threadId: request.threadId,
        label: threadIdOf(result),
        message,
        unreadable: () => {
          if (threads.isCursorThread?.(request.threadId))
            return cursorHistoryError(message);
          const shown = currentResult();
          return shown === result
            ? line
            : encode({ ...message, result: shown });
        },
      },
      (shown) => ({
        excludeTurns: false,
        initialPage: false,
        picked: false,
        // The direct notification stream can update read state while we load
        // saved history; read the receipt immediately before serializing.
        result: withTurns(currentResult(), shown),
      }),
    );
  };

  const rewriteThreadOpen = (
    line: Buffer,
    message: Record<string, unknown>,
    result: Record<string, unknown>,
    request: ThreadOpen,
  ) => {
    const thread = isObject(result.thread) ? result.thread : {};
    if (typeof thread.id !== "string") return line;
    const threadId: string = thread.id;
    if (request.createdByStart) noteNewThread(threadId);
    if (typeof result.cwd === "string") rememberCwd(threadId, result.cwd);
    if (request.sideChat !== null) {
      sideChats.remember(threadId, request.sideChat, thread);
      const ready = sideChats.ready(threadId);
      if (ready !== null) {
        return ready.then(finishOpening);
      }
    }

    return finishOpening();

    function finishOpening() {
      if (request.createdModel !== null && typeof result.cwd === "string") {
        threads.adopt(threadId, {
          model: request.createdModel,
          cwd: result.cwd,
        });
      }

      const source =
        request.forkOf === null ? undefined : threads.threadOf(request.forkOf);
      // The app is shown the fork only once where its source stood has been read, so nothing the source says after the fork appears reaches it.
      if (request.forkOf !== null && source !== undefined) {
        return turns
          .adoptFork(threadId, source, request.forkOf)
          .then(() => openedResponse(line, message, request, threadId));
      }

      return openedResponse(line, message, request, threadId);
    }
  };

  const openedResponse = (
    line: Buffer,
    message: Record<string, unknown>,
    request: ThreadOpen,
    threadId: string,
  ): Buffer | Promise<Buffer> => {
    const result = isObject(message.result) ? message.result : {};
    const thread = isObject(result.thread) ? result.thread : {};
    if (request.shownModel !== null) {
      return encode({
        ...message,
        result: {
          ...result,
          model: request.shownModel,
          ...("model" in thread && {
            thread: { ...thread, model: request.shownModel },
          }),
        },
      });
    }

    const model = threads.threadOf(threadId)?.model;
    if (model === undefined) return line;
    const reasoningEffort = shownEffort(threads.effortOf(threadId));
    const opened = {
      ...result,
      model,
      reasoningEffort,
      ...("model" in thread && {
        thread: {
          ...thread,
          model,
          ...("reasoningEffort" in thread && { reasoningEffort }),
        },
      }),
    };
    subagents.remember(opened);
    const unopened = () => encode({ ...message, result: opened });
    if (request.history === null) return unopened();
    const { params } = request;
    return serveHistory(
      "thread/resume",
      request.history,
      {
        threadId,
        label: threadId.slice(0, 8),
        message,
        unreadable: () =>
          threads.isCursorThread?.(threadId)
            ? cursorHistoryError(message)
            : unopened(),
      },
      (shown) => {
        // Taken only once the history goes out, since a resume the server fails would otherwise use up the pick.
        const picked = threads.consumePick(threadId);
        return {
          excludeTurns: params.excludeTurns === true,
          initialPage: isObject(params.initialTurnsPage),
          picked,
          result: withResumeHistory(opened, shown, params, picked),
        };
      },
    );
  };

  const serveHistory = (
    method: "thread/read" | "thread/resume",
    loading: ReturnType<History["load"]>,
    {
      threadId,
      label,
      message,
      unreadable,
    }: {
      threadId: string;
      label: string;
      message: Record<string, unknown>;
      unreadable: () => Buffer;
    },
    reply: (shown: readonly HistoryTurn[]) => {
      excludeTurns: boolean;
      initialPage: boolean;
      picked: boolean;
      result: Record<string, unknown>;
    },
  ) =>
    loading.then((loaded) => {
      if (loaded.isErr()) return unreadable();
      // A turn may end while the server answers, so whether one runs is asked as the answer goes out.
      const shown = withLiveTurn(loaded.value, turns.liveTurnOf(threadId));
      const { result, ...flags } = reply(shown);
      log({
        event: "claude_history_served",
        method,
        thread: label,
        ...flags,
        turns: shown.length,
        newest: newestTurnOf(shown),
      });
      return encode({
        ...message,
        result: withLiveStatus(result, endsLive(shown)),
      });
    });

  // Rewrites the server's settings notice, which the app shows, to the model, effort and mode the bridge runs a Claude thread with.
  const rewriteSettingsUpdated = (message: Record<string, unknown>) => {
    const params = isObject(message.params) ? message.params : {};
    const threadId =
      typeof params.threadId === "string" ? params.threadId : undefined;
    // The server already reports the Codex model a side chat was switched to before its first message.
    if (threadId !== undefined && sideChats.showsCodex(threadId)) return null;
    const model =
      threadId === undefined ? undefined : threads.threadOf(threadId)?.model;
    const selected =
      threadId === undefined ? undefined : threads.modeOf(threadId);
    const settings = params.threadSettings;
    if (threadId === undefined || model === undefined || !isObject(settings)) {
      return null;
    }

    const effort = shownEffort(threads.effortOf(threadId));
    const mode = settings.collaborationMode;
    return encode({
      ...message,
      params: {
        ...params,
        threadSettings: {
          ...settings,
          model,
          effort,
          ...(isObject(mode) &&
            isObject(mode.settings) && {
              collaborationMode: {
                ...mode,
                ...(selected !== undefined && { mode: selected }),
                settings: {
                  ...mode.settings,
                  model,
                  reasoning_effort: effort,
                },
              },
            }),
        },
      },
    });
  };

  return { rewrite, rewriteSettingsUpdated };
};

const newestTurnOf = (shown: readonly HistoryTurn[]) => {
  const id = shown.at(-1)?.turn.id;
  return id === undefined ? null : shortId(id);
};

const threadIdOf = (result: Record<string, unknown>) =>
  isObject(result.thread) && typeof result.thread.id === "string"
    ? result.thread.id.slice(0, 8)
    : "";
