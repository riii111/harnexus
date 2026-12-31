import type { InferErr } from "better-result";

import {
  type EffortRule,
  isClaudeModel,
  type ModelCatalog,
} from "../../infra/claude/models.ts";
import type { readClaudeSubagents } from "../../infra/claude/session.ts";
import type { CursorModel } from "../../infra/cursor/models.ts";
import { isObject } from "../../lib/object.ts";
import { type DelegationWatch, delegatedMessage } from "../link/delegations.ts";
import type { ProjectedReadState } from "../link/projected-read-state.ts";
import type { LiveTurn } from "./history/history.view.ts";
import {
  type createHistoryRequests,
  HISTORY_METHODS,
  type HistoryEvent,
  isHistoryMethod,
} from "./history/request.ts";
import { encode, encodeWithoutParams, parseMessage } from "./json-line.ts";
import { isBridgeModel, isCursorModel } from "./model-target.ts";
import {
  type CompatibilityLogEvent,
  createCompatibility,
} from "./route-compatibility.ts";
import {
  createServerResponses,
  openingThread,
  type Pending,
  type ResponseEvent,
} from "./route-response.ts";
import type {
  createSideChats,
  Opened,
  SideChatEvent,
} from "./side-chat/side-chat.ts";
import type { SubagentRequests } from "./subagents/requests.ts";
import type { SubagentRestoreEvent } from "./subagents/restore.ts";
import {
  type AppRequest,
  checkThread,
  pinDirectory,
  type Refusal,
  refusalMessage,
  requestedEffort,
  requestedMode,
  requestedModel,
  type Thread,
} from "./thread-request.ts";
import type { ThreadValues } from "./thread-values.ts";
import type { ThreadEnd } from "./turn/turn-runtime.ts";

type SubagentsReadTag = InferErr<
  Awaited<ReturnType<typeof readClaudeSubagents>>
>["_tag"];

export type RouteEvent =
  | CompatibilityLogEvent
  | ResponseEvent
  | { event: "claude_request_refused"; method: RefusedMethod; reason: Refusal }
  | HistoryEvent
  | SideChatEvent
  | SubagentRestoreEvent<{ _tag: SubagentsReadTag }>;

const ROUTE_EVENTS: Record<RouteEvent["event"], true> = {
  claude_request_refused: true,
  model_id_collision: true,
  codex_incompatible: true,
  codex_version: true,
  claude_history_served: true,
  claude_history_answered: true,
  claude_history_unreadable: true,
  claude_subagents_unreadable: true,
  side_chat_not_saved: true,
};

export const isRouteEvent = (entry: { event: string }): entry is RouteEvent =>
  Object.hasOwn(ROUTE_EVENTS, entry.event);

type Turns = {
  adoptFork: (
    threadId: string,
    thread: Thread,
    sourceId: string,
  ) => Promise<void>;
  startTurn: (
    request: AppRequest,
    fallbackCwd: string | undefined,
  ) => Refusal | null;
  compactThread: (request: AppRequest) => void;
  steerTurn: (request: AppRequest) => void;
  interruptTurn: (request: AppRequest) => void;
  reject: (request: AppRequest, message: string) => void;
  answerRequest: (response: Record<string, unknown>) => boolean;
  liveTurnOf: (threadId: string) => LiveTurn | null;
  releaseThread: (threadId: string, ended: ThreadEnd) => void;
  restoreThread: (threadId: string) => void;
};

type RouterThreads = Pick<
  ThreadValues,
  | "isClaudeThread"
  | "isCursorThread"
  | "isBridgeThread"
  | "threadOf"
  | "cloudOf"
  | "adopt"
  | "forgetSelection"
  | "changeModel"
  | "selectMode"
  | "modeOf"
  | "selectEffort"
  | "effortOf"
  | "consumePick"
>;

type RouterDeps = {
  projectedReadState?: ProjectedReadState;
  observeProgress?: (method: string, params: unknown) => void;
  turnChanged?: (method: string, params: unknown) => unknown;
  turns: Turns;
  threads: RouterThreads;
  log: (event: RouteEvent) => void;
  // observe answering false refuses the turn, so a created thread on an unexpected model never starts.
  delegations: Pick<DelegationWatch, "observe" | "started">;
  history: History;
  claudeModels: ModelCatalog["models"];
  cursorModels?: () => readonly CursorModel[];
  effortRule: EffortRule;
  subagents: Pick<
    SubagentRequests,
    "isChild" | "answer" | "withChildren" | "listedParentOf" | "remember"
  >;
  revert: (
    method: "thread/revert" | "thread/rollback",
    request: AppRequest,
  ) => Promise<void>;
  sideChats: SideChats;
};

type SideChats = ReturnType<typeof createSideChats>;

type RefusedMethod = (typeof REFUSED_METHODS)[number];

type History = ReturnType<typeof createHistoryRequests>;

type AppCall = {
  method: string;
  line: Buffer;
  message: Record<string, unknown>;
  request: AppRequest;
};

type AppHandler = (call: AppCall) => Buffer | null | Promise<Buffer | null>;

// Routes each app request to Claude or the server, and rewrites the server's answers to the requests it routed.
export const createRouter = ({
  turns,
  threads,
  log,
  delegations,
  history,
  claudeModels,
  cursorModels,
  effortRule,
  subagents,
  revert,
  sideChats,
  projectedReadState,
  turnChanged,
  observeProgress,
}: RouterDeps) => {
  const pending = new Map<AppRequest["id"], Pending>();
  const nativeStarts = new Map<AppRequest["id"], string>();
  const cursorCollisions = new Set<string>();
  let serverModelsComplete = false;
  let nextModelCursor: string | null = null;
  const compatibility = createCompatibility(log);
  // A Codex thread switched to Claude by turn/start needs a working directory that the request itself may not carry.
  const cwds = new Map<string, string>();
  const newThreads = new Set<string>();
  const provisionalSelections = new Set<string>();
  const startingSelections = new Map<string, number>();
  const committedSelections = new Set<string>();
  const codexSelections = new Set<string>();
  const responses = createServerResponses({
    turns,
    threads,
    sideChats,
    subagents,
    compatibility,
    claudeModels,
    ...(cursorModels !== undefined && {
      cursorModels: () =>
        cursorModels().filter((model) => !cursorCollisions.has(model.id)),
    }),
    noteServerModels: (models, cursor, nextCursor) => {
      if (cursor === null) {
        cursorCollisions.clear();
        serverModelsComplete = false;
        nextModelCursor = null;
      }

      if (cursor !== nextModelCursor) {
        serverModelsComplete = false;
        return;
      }

      for (const model of models) {
        if (isObject(model) && isCursorModel(model.id))
          cursorCollisions.add(model.id);
      }

      serverModelsComplete = nextCursor === null;
      nextModelCursor = typeof nextCursor === "string" ? nextCursor : null;
    },
    effortRule,
    rememberCwd: (threadId, cwd) => cwds.set(threadId, cwd),
    noteNewThread: (threadId) => newThreads.add(threadId),
    ...(projectedReadState !== undefined && { projectedReadState }),
    log,
  });

  const fromApp = (line: Buffer): Buffer | null | Promise<Buffer | null> => {
    const message = parseMessage(line);
    if (message === null) return line;
    // The app's answers to the bridge's own prompts never reach the server, which did not ask them.
    if (typeof message.method !== "string") {
      return turns.answerRequest(message) ? null : line;
    }

    const { method } = message;
    if (method === "initialized") void turnChanged?.("initialized", {});
    const id = message.id;
    if (typeof id !== "string" && typeof id !== "number") return line;
    const params = isObject(message.params) ? message.params : {};
    const request = { id, params };
    const selected =
      requestedModel(params) ??
      ((method === "turn/start" ||
        method === "thread/settings/update" ||
        method === "thread/resume") &&
      typeof params.threadId === "string"
        ? sideChats.bridgeChoiceOf(params.threadId)
        : undefined);
    if (
      isRefusedMethod(method) &&
      selected !== undefined &&
      cursorCollisions.has(selected)
    ) {
      if (method === "turn/start" && !noteDelegation(params, true)) {
        refuse(method, request, "model_mismatch");
        return null;
      }

      refuse(method, request, "model_id_collision");
      if (method === "turn/start") noteStarted(params, "model_id_collision");
      return null;
    }

    if (
      isRefusedMethod(method) &&
      isCursorModel(selected) &&
      cursorModels !== undefined &&
      (!serverModelsComplete ||
        !cursorModels().some(
          (model) => model.id === selected && model.selection !== null,
        ))
    ) {
      if (method === "turn/start" && !noteDelegation(params, true)) {
        refuse(method, request, "model_mismatch");
        return null;
      }

      refuse(method, request, "cursor_model_unavailable");
      if (method === "turn/start")
        noteStarted(params, "cursor_model_unavailable");
      return null;
    }

    if (
      compatibility.isIncompatible() &&
      isRefusedMethod(method) &&
      (isBridgeModel(requestedModel(params)) ||
        threads.isBridgeThread(params.threadId) ||
        subagents.isChild(params.threadId))
    ) {
      return refuseIncompatible(method, request);
    }

    // A Claude subagent's thread exists only in the bridge.
    if (subagents.isChild(params.threadId)) {
      if (isHistoryMethod(method)) {
        void history.answer(method, request);
      } else {
        void subagents.answer(method, request);
      }

      return null;
    }

    const handler = appHandlers.get(method);
    return handler === undefined
      ? line
      : handler({ method, line, message, request });
  };

  const refuseIncompatible = (method: RefusedMethod, request: AppRequest) => {
    const { params } = request;
    if (method === "turn/start" && !noteDelegation(params, true)) {
      refuse("turn/start", request, "model_mismatch");
      return null;
    }

    refuse(method, request, "codex_incompatible");
    if (method === "turn/start") noteStarted(params, "codex_incompatible");
    return null;
  };

  const noteDelegation = (params: Record<string, unknown>, claude: boolean) => {
    // The first turn/start of a thread made by create_thread is the only place its real id meets the thread that asked for it.
    const message = delegatedMessage(params);
    if (
      message?.tool !== "create_thread" ||
      message.sourceThreadId === null ||
      typeof params.threadId !== "string"
    )
      return true;
    return delegations.observe(
      message.sourceThreadId,
      params.threadId,
      {
        model: requestedModel(params) ?? null,
        effort: requestedEffort(params) ?? null,
      },
      claude,
      message.text,
    );
  };

  const noteStarted = (
    params: Record<string, unknown>,
    refusal: Refusal | null,
  ) => {
    if (typeof params.threadId === "string") {
      // A refused first turn never ran, so its creator is told the refusal rather than a start.
      delegations.started(params.threadId, refusal);
    }
  };

  const awaitResponse = (
    { request: { id }, line }: AppCall,
    response: Pending,
  ) => {
    pending.set(id, response);
    return line;
  };

  const forClaudeThread =
    (handle: AppHandler): AppHandler =>
    (call) =>
      threads.isBridgeThread(call.request.params.threadId) &&
      !provisionalSelections.has(String(call.request.params.threadId))
        ? handle(call)
        : call.line;

  const routeThreadList = (call: AppCall) => {
    const { id, params } = call.request;
    const parent = subagents.listedParentOf(params);
    if (
      parent !== null &&
      (threads.isClaudeThread(parent) || subagents.isChild(parent))
    ) {
      pending.set(id, { kind: "childList", params });
    } else if (projectedReadState !== undefined && params.archived !== true) {
      pending.set(id, { kind: "threadList" });
    }

    return call.line;
  };

  const cursorSafeLine = ({ line, message, request }: AppCall) => {
    const { params } = request;
    return typeof params.threadId === "string" &&
      sideChats.has(params.threadId) &&
      requestedModel(params) !== undefined &&
      !isBridgeModel(requestedModel(params)) &&
      isCursorModel(
        requestedModel({ collaborationMode: params.collaborationMode }),
      )
      ? encodeWithoutParams(message, params, ["collaborationMode"])
      : line;
  };

  const routeTurnStart = (call: AppCall) => {
    const startingThread = call.request.params.threadId;
    if (
      typeof startingThread === "string" &&
      codexSelections.has(startingThread)
    ) {
      const { params } = call.request;
      if (!isBridgeModel(params.model)) {
        const staleMode = isBridgeModel(
          requestedModel({ collaborationMode: params.collaborationMode }),
        );
        if (staleMode || params.effort === "max") {
          const cleaned = { ...params };
          if (staleMode) delete cleaned.collaborationMode;
          if (cleaned.effort === "max") delete cleaned.effort;
          call = {
            ...call,
            request: { ...call.request, params: cleaned },
            message: { ...call.message, params: cleaned },
            line: encode({ ...call.message, params: cleaned }),
          };
        }
      }
    }

    const starting =
      typeof startingThread === "string" &&
      (provisionalSelections.has(startingThread) ||
        isBridgeModel(requestedModel(call.request.params)));
    if (starting && typeof startingThread === "string")
      startingSelections.set(
        startingThread,
        (startingSelections.get(startingThread) ?? 0) + 1,
      );
    const routed = startRoutedTurn(call);
    if (!starting || typeof startingThread !== "string") return routed;
    const release = () => {
      const remaining = (startingSelections.get(startingThread) ?? 1) - 1;
      if (remaining === 0) startingSelections.delete(startingThread);
      else startingSelections.set(startingThread, remaining);
    };

    if (routed instanceof Promise)
      return routed.then((line) => {
        release();
        return line;
      });
    release();
    return routed;
  };

  const startRoutedTurn = (
    call: AppCall,
  ): Buffer | null | Promise<Buffer | null> => {
    const chosen =
      typeof call.request.params.threadId === "string"
        ? sideChats.bridgeChoiceOf(call.request.params.threadId)
        : undefined;
    const effort =
      typeof call.request.params.threadId === "string" &&
      isBridgeModel(requestedModel(call.request.params) ?? chosen)
        ? sideChats.cursorEffortOf(call.request.params.threadId)
        : undefined;
    const request =
      chosen !== undefined || effort !== undefined
        ? {
            ...call.request,
            params: {
              ...call.request.params,
              ...(requestedModel(call.request.params) === undefined &&
              chosen !== undefined
                ? { model: chosen }
                : {}),
              ...(requestedEffort(call.request.params) === undefined &&
              effort !== undefined
                ? { effort }
                : {}),
            },
          }
        : call.request;
    const line = cursorSafeLine(call);
    const { params } = request;
    const handOver =
      typeof params.threadId === "string"
        ? sideChats.beforeTurn(params.threadId, requestedModel(params))
        : null;
    if (handOver !== null) {
      return handOver.then((refusal) => {
        if (refusal !== null) {
          refuse("turn/start", request, refusal);
          return null;
        }

        return start();
      });
    }

    return start();

    function start() {
      const threadId =
        typeof params.threadId === "string" ? params.threadId : undefined;
      if (
        isCursorModel(requestedModel(params)) &&
        threadId !== undefined &&
        threads.threadOf(threadId) === undefined &&
        !newThreads.has(threadId) &&
        sideChats.cursorChoiceOf(threadId) === undefined
      ) {
        refuse("turn/start", request, "backend_change");
        return null;
      }

      const claude =
        isBridgeModel(requestedModel(params)) ||
        threads.isBridgeThread(params.threadId);
      if (!noteDelegation(params, claude)) {
        refuse("turn/start", request, "model_mismatch");
        return null;
      }

      const observedStart = {
        ...params,
        requestId: request.id,
        bridge: claude,
        overlapping:
          threadId !== undefined &&
          [...nativeStarts.values()].includes(threadId),
      };
      observeProgress?.("turn/start", observedStart);
      if (!claude && threadId !== undefined && (turnChanged || observeProgress))
        nativeStarts.set(request.id, threadId);
      const startingRead = turnChanged?.("turn/start", observedStart);
      if (startingRead instanceof Promise)
        return startingRead.then(() => beginTurn());
      return beginTurn();

      function beginTurn() {
        if (!claude) {
          if (threadId !== undefined) {
            newThreads.delete(threadId);
          }

          return line;
        }

        const prepared = projectedReadState?.prepare(params);
        const refused = turns.startTurn(request, cwdOf(params));
        if (refused === null && threadId !== undefined) {
          provisionalSelections.delete(threadId);
          committedSelections.add(threadId);
          if (isBridgeModel(params.model)) codexSelections.delete(threadId);
        }

        if (refused === null && threadId !== undefined)
          newThreads.delete(threadId);
        noteStarted(params, refused);
        if (refused !== null)
          void turnChanged?.("turn/rejected", {
            threadId,
            requestId: request.id,
          });
        prepared?.(refused === null);
        return null;
      }
    }
  };

  const routeTurnSteer = ({ line, request }: AppCall) => {
    const { params } = request;
    if (sideChats.isStopped(String(params.threadId))) {
      refuse("turn/steer", request, "side_chat_stopped");
      return null;
    }

    if (!threads.isBridgeThread(params.threadId)) return line;
    turns.steerTurn(request);
    return null;
  };

  // Only a success answer from the server, which holds the thread's record, lets the bridge let go of it; an error leaves everything as it was.
  const routeThreadEnd =
    (ended: ThreadEnd): AppHandler =>
    (call) =>
      awaitResponse(call, {
        kind: "threadEnd",
        threadId: String(call.request.params.threadId),
        ended,
      });

  const routeThreadRestore = (call: AppCall) =>
    awaitResponse(call, {
      kind: "threadRestore",
      threadId: String(call.request.params.threadId),
    });

  const routeThreadRead = ({ line, request }: AppCall) => {
    const { id, params } = request;
    if (provisionalSelections.has(String(params.threadId))) return line;
    if (!threads.isBridgeThread(params.threadId)) return line;
    pending.set(id, {
      kind: "threadRead",
      threadId: String(params.threadId),
      history:
        params.includeTurns === true
          ? history.load(String(params.threadId))
          : null,
    });
    return line;
  };

  const routeThreadOpen = (call: AppCall) => {
    const { method, message, request } = call;
    const threadId =
      method === "thread/resume" && typeof request.params.threadId === "string"
        ? request.params.threadId
        : undefined;
    const ready =
      threadId === undefined
        ? null
        : sideChats.beforeResume(
            threadId,
            requestedModel(request.params),
            requestedEffort(request.params),
          );
    if (ready !== null)
      return ready.then((refusal) => {
        if (refusal !== null) {
          refuse("thread/resume", request, refusal);
          return null;
        }

        return open();
      });
    return open();

    function open() {
      const known =
        threadId === undefined ? undefined : threads.threadOf(threadId);
      const cursorChoice =
        threadId === undefined ? undefined : sideChats.cursorChoiceOf(threadId);
      const bridgeChoice =
        threadId === undefined ? undefined : sideChats.bridgeChoiceOf(threadId);
      const provisional =
        threadId !== undefined && provisionalSelections.has(threadId);
      if (
        method === "thread/resume" &&
        known === undefined &&
        isCursorModel(requestedModel(request.params)) &&
        cursorChoice === undefined
      ) {
        refuse("thread/resume", request, "backend_change");
        return null;
      }

      // A resumed Claude thread stays where it started, and the server is told that directory.
      const pinned =
        known === undefined
          ? request.params
          : pinDirectory(request.params, known);
      const params =
        provisional && known !== undefined
          ? { ...pinned, model: known.model }
          : pinned;
      // A side chat switched to Codex before its first message is reopened on that model, which a Claude thread would refuse.
      const chosen =
        threadId === undefined ? undefined : sideChats.codexChoiceOf(threadId);
      if (
        threadId !== undefined &&
        known !== undefined &&
        chosen === undefined
      ) {
        const checked = checkThread(params, known, undefined);
        if (checked.isErr()) {
          refuse("thread/resume", request, checked.error.refusal);
          return null;
        }

        if (checked.value.model !== known.model) {
          threads.changeModel(threadId, checked.value.model);
        }
      }

      const model = requestedModel(params);
      const created = method === "thread/start" && isBridgeModel(model);
      const reopened = threadId !== undefined && known !== undefined;
      awaitResponse(
        call,
        openingThread(params, {
          createdByStart: method === "thread/start",
          createdModel: created
            ? String(model)
            : known === undefined && bridgeChoice !== undefined
              ? bridgeChoice
              : null,
          history:
            reopened && chosen === undefined && !provisional
              ? history.load(threadId)
              : null,
          shownModel: chosen ?? null,
        }),
      );
      if (!isBridgeModel(model)) {
        return params === request.params
          ? call.line
          : encode({ ...message, params });
      }

      // The server creates the thread on its default model, so a Claude model never reaches it.
      return encodeWithoutParams(
        message,
        params,
        provisional || isCursorModel(model)
          ? ["model", "collaborationMode", "effort"]
          : ["model"],
      );
    }
  };

  // Forks a thread, or opens a side chat from it.
  const routeFork = (call: AppCall) => {
    const { line, message, request } = call;
    const { params } = request;
    const ephemeral = params.ephemeral === true;
    // The app keeps a side chat attached to its source in place of an ephemeral one; the server keeps it through a restart.
    const attached = !ephemeral && params.attachToSource === true;
    const sideChat = ephemeral || attached;
    const instructions =
      typeof params.developerInstructions === "string"
        ? params.developerInstructions
        : null;
    const requested = requestedModel(params);
    const fromTurn = params.lastTurnId != null || params.beforeTurnId != null;
    const claudeThread =
      threads.isClaudeThread(params.threadId) &&
      !provisionalSelections.has(String(params.threadId));
    if (threads.isCursorThread(params.threadId)) {
      if (
        !sideChat ||
        fromTurn ||
        typeof params.threadId !== "string" ||
        isClaudeModel(requested)
      ) {
        refuse("thread/fork", request, "unsupported_request");
        return null;
      }

      if (attached && !sideChats.keeps()) {
        refuse("thread/fork", request, "side_chat_not_kept");
        return null;
      }

      const source = threads.threadOf(params.threadId);
      const captured = sideChats.cursorPointOf(params.threadId);
      if (source === undefined || captured === undefined) {
        refuse("thread/fork", request, "side_chat_unreadable");
        return null;
      }

      return captured.then(async (point) => {
        if (point.isErr()) {
          refuse("thread/fork", request, "side_chat_unreadable");
          return null;
        }

        const model = requested ?? source.model;
        const reservation = attached
          ? await sideChats.reserveCursor(point.value, instructions, model)
          : undefined;
        if (reservation === null) {
          refuse("thread/fork", request, "side_chat_not_kept");
          return null;
        }

        awaitResponse(
          call,
          openingThread(params, {
            shownModel: isCursorModel(model) ? model : null,
            sideChat: {
              parent: { agent: "Cursor", point: point.value },
              instructions,
              model,
              kept: attached ? { claudeThread: null } : null,
              ...(reservation !== undefined && { reservation }),
            },
          }),
        );
        if (isCursorModel(model))
          return encodeWithoutParams(message, params, [
            "model",
            "collaborationMode",
            "effort",
          ]);
        if (
          isCursorModel(
            requestedModel({ collaborationMode: params.collaborationMode }),
          )
        )
          return encodeWithoutParams(message, params, ["collaborationMode"]);
        return line;
      });
    }

    if (isCursorModel(requested) && (claudeThread || !sideChat || fromTurn)) {
      refuse("thread/fork", request, "unsupported_request");
      return null;
    }

    if (!claudeThread) {
      if (!sideChat || fromTurn || typeof params.threadId !== "string") {
        return line;
      }

      return routeCodexSideChat(call, {
        parentId: params.threadId,
        instructions,
        requested,
      });
    }

    const sourceId = String(params.threadId);
    // A Cloud thread's conversation runs on claude.ai, and a fork would continue its local copy here instead.
    if (threads.cloudOf(sourceId) !== null) {
      refuse("thread/fork", request, "cloud_unsupported");
      return null;
    }

    // Claude's conversation is forked whole, so a fork from an earlier turn would carry the turns after it.
    if (fromTurn) {
      refuse("thread/fork", request, "unsupported_request");
      return null;
    }

    // A side chat the file cannot keep would reach a restart as a Codex thread with none of the Claude conversation, so it is not opened.
    if (attached && !sideChats.keeps()) {
      refuse("thread/fork", request, "side_chat_not_kept");
      return null;
    }

    const source = threads.threadOf(sourceId);
    // A side chat opened on a Codex model stays on Codex, and is handed where the Claude conversation stood with its first message.
    const codex =
      sideChat && requested !== undefined && !isClaudeModel(requested);
    // Claude's conversation stays where the source runs, so a Claude fork opens there whatever directory the app sends.
    const forked =
      codex || source === undefined ? params : pinDirectory(params, source);
    if (!codex) {
      const checked = checkThread(forked, source, undefined);
      if (checked.isErr()) {
        refuse("thread/fork", request, checked.error.refusal);
        return null;
      }
    }

    const open = (opened: Opened | null) => {
      // The server copies its own record of the thread, which holds none of the Claude conversation, so the fork learns of it here.
      awaitResponse(
        call,
        openingThread(forked, {
          forkOf: codex ? null : sourceId,
          sideChat: opened,
        }),
      );
      return forked === params ? line : encode({ ...message, params: forked });
    };

    if (!sideChat || source === undefined) return open(null);
    // A Claude side chat whose point is unread still runs on Claude, as before; only a Codex one would start without the conversation.
    return sideChats.pointOf(sourceId, source).then((point) => {
      if (point.isErr() && codex) {
        refuse("thread/fork", request, "side_chat_unreadable");
        return null;
      }

      return open({
        parent: point.isOk()
          ? { agent: "Claude", point: point.value }
          : { agent: "Claude", unread: true },
        instructions,
        model: requested,
        kept: attached ? { claudeThread: codex ? null : source } : null,
      });
    });
  };

  // Opens a side chat from a Codex main thread.
  const routeCodexSideChat = (
    call: AppCall,
    {
      parentId,
      instructions,
      requested,
    }: {
      parentId: string;
      instructions: string | null;
      requested: string | undefined;
    },
  ) => {
    const { line, message, request } = call;
    const { params } = request;
    const claude = isClaudeModel(requested);
    const cursor = isCursorModel(requested);
    // The server keeps no turns of an ephemeral fork, so the main thread is read while the fork is asked for.
    const attached =
      params.ephemeral !== true && params.attachToSource === true;
    if (attached && !sideChats.keeps()) {
      refuse("thread/fork", request, "side_chat_not_kept");
      return null;
    }

    return sideChats.referenceOf(parentId).then(async (reference) => {
      // A side chat opened on Claude is refused rather than started without the main conversation.
      if (reference.isErr() && (claude || cursor)) {
        refuse("thread/fork", request, "side_chat_unreadable");
        return null;
      }

      const point = attached
        ? {
            threadId: parentId,
            digest: reference.isOk()
              ? sideChats.digestReference(reference.value)
              : null,
          }
        : undefined;
      const reservation =
        point === undefined
          ? undefined
          : await sideChats.reserveCodex(
              point,
              instructions,
              requested,
              requestedEffort(params),
            );
      if (reservation === null) {
        refuse("thread/fork", request, "side_chat_not_kept");
        return null;
      }

      awaitResponse(
        call,
        openingThread(params, {
          createdModel: claude || cursor ? (requested ?? null) : null,
          sideChat: {
            parent: reference.isOk()
              ? {
                  agent: "Codex",
                  reference: reference.value,
                  ...(point === undefined ? {} : { point }),
                }
              : {
                  agent: "Codex",
                  unread: true,
                  ...(point === undefined ? {} : { point }),
                },
            instructions,
            model: requested,
            effort: requestedEffort(params),
            kept: attached ? { claudeThread: null } : null,
            ...(reservation === undefined ? {} : { reservation }),
          },
        }),
      );
      if (cursor)
        return encodeWithoutParams(message, params, [
          "model",
          "collaborationMode",
          "effort",
        ]);
      const cursorMode = isCursorModel(
        requestedModel({ collaborationMode: params.collaborationMode }),
      );
      if (!claude)
        return cursorMode
          ? encodeWithoutParams(message, params, ["collaborationMode"])
          : line;
      // The server never sees the Claude model.
      return encodeWithoutParams(
        message,
        params,
        cursorMode ? ["model", "collaborationMode"] : ["model"],
      );
    });
  };

  const routeSettingsUpdate = (call: AppCall) => {
    const { message, request } = call;
    const line = cursorSafeLine(call);
    const { params } = request;
    if (typeof params.threadId !== "string") return line;
    const threadId: string = params.threadId;
    const sideChat = sideChats.beforeSettings(
      threadId,
      requestedModel(params),
      requestedEffort(params),
    );
    if (sideChat instanceof Promise) return sideChat.then(applySettings);
    return applySettings(sideChat);

    function applySettings(sideChat: Refusal | "pass" | null) {
      if (sideChat === "pass") return line;
      if (sideChat !== null) {
        refuse("thread/settings/update", request, sideChat);
        return null;
      }

      const chosen = sideChats.cursorChoiceOf(threadId);
      const effectiveParams =
        requestedModel(params) === undefined && chosen !== undefined
          ? { ...params, model: chosen }
          : params;
      const known = threads.threadOf(threadId);
      const model = requestedModel(params);
      if (
        codexSelections.has(threadId) &&
        typeof params.model !== "string" &&
        isBridgeModel(model)
      ) {
        return encodeWithoutParams(message, params, [
          "collaborationMode",
          ...(params.effort === "max" ? ["effort"] : []),
        ]);
      }

      if (
        known === undefined &&
        model !== undefined &&
        !isBridgeModel(model) &&
        (startingSelections.has(threadId) || committedSelections.has(threadId))
      ) {
        refuse("thread/settings/update", request, "codex_model");
        return null;
      }

      if (
        provisionalSelections.has(threadId) &&
        !startingSelections.has(threadId) &&
        model !== undefined &&
        !isBridgeModel(model)
      ) {
        provisionalSelections.delete(threadId);
        codexSelections.add(threadId);
        threads.forgetSelection(threadId);
        const remove = [
          ...(isBridgeModel(
            requestedModel({ collaborationMode: params.collaborationMode }),
          )
            ? ["collaborationMode"]
            : []),
          ...(params.effort === "max" ? ["effort"] : []),
        ];
        return remove.length > 0
          ? encodeWithoutParams(message, params, remove)
          : line;
      }

      if (
        known === undefined &&
        isCursorModel(requestedModel(effectiveParams)) &&
        !newThreads.has(threadId) &&
        sideChats.cursorChoiceOf(threadId) === undefined
      ) {
        refuse("thread/settings/update", request, "backend_change");
        return null;
      }

      if (
        known === undefined &&
        !isBridgeModel(requestedModel(effectiveParams))
      ) {
        return line;
      }

      // Only what Claude would have to follow is checked; settings that do not reach Claude, such as the approval policy, still go to the server.
      const checked = checkThread(effectiveParams, known, cwdOf(params));
      if (checked.isErr()) {
        refuse("thread/settings/update", request, checked.error.refusal);
        return null;
      }

      if (known === undefined) {
        threads.adopt(threadId, checked.value);
        if (
          isClaudeModel(checked.value.model) &&
          !sideChats.has(threadId) &&
          !committedSelections.has(threadId)
        )
          provisionalSelections.add(threadId);
      } else if (checked.value.model !== known.model) {
        threads.changeModel(threadId, checked.value.model);
      }

      if (isBridgeModel(params.model)) codexSelections.delete(threadId);

      const mode = requestedMode(params);
      if (mode !== undefined) threads.selectMode(threadId, mode);
      const effort = requestedEffort(params);
      if (effort !== undefined) threads.selectEffort(threadId, effort);
      // A Claude level such as max would be refused by the server's Codex model.
      if (
        !("model" in params) &&
        !("collaborationMode" in params) &&
        !("effort" in params)
      ) {
        return line;
      }

      return encodeWithoutParams(message, params, [
        "model",
        "collaborationMode",
        "effort",
      ]);
    }
  };

  const refuse = (
    method: RefusedMethod,
    request: AppRequest,
    reason: Refusal,
  ) => {
    turns.reject(request, refusalMessage(reason));
    log({ event: "claude_request_refused", method, reason });
  };

  const cwdOf = (params: Record<string, unknown>) => {
    if (typeof params.cwd === "string") return params.cwd;
    return typeof params.threadId === "string"
      ? cwds.get(params.threadId)
      : undefined;
  };

  const appHandlers = new Map<string, AppHandler>([
    [
      "initialize",
      (call) => {
        projectedReadState?.enable(call.request.params);
        return awaitResponse(call, { kind: "initialize" });
      },
    ],
    [
      "thread/readState/update",
      ({ line, request }) => {
        void turnChanged?.("thread/readState/update", request.params);
        return projectedReadState?.update(request.id, request.params)
          ? null
          : line;
      },
    ],
    [
      "model/list",
      (call) =>
        awaitResponse(call, {
          kind: "modelList",
          cursor:
            typeof call.request.params.cursor === "string"
              ? call.request.params.cursor
              : null,
        }),
    ],
    ["thread/start", routeThreadOpen],
    ["thread/resume", routeThreadOpen],
    ["thread/fork", routeFork],
    ["thread/archive", forClaudeThread(routeThreadEnd("archived"))],
    [
      "thread/delete",
      (call) =>
        threads.isBridgeThread(call.request.params.threadId) ||
        (typeof call.request.params.threadId === "string" &&
          sideChats.has(call.request.params.threadId))
          ? routeThreadEnd("deleted")(call)
          : call.line,
    ],
    ["thread/unarchive", forClaudeThread(routeThreadRestore)],
    ["thread/list", routeThreadList],
    ["turn/start", routeTurnStart],
    ["turn/steer", routeTurnSteer],
    [
      "turn/interrupt",
      forClaudeThread(({ request }) => {
        turns.interruptTurn(request);
        return null;
      }),
    ],
    ...REVERT_METHODS.map((method): [string, AppHandler] => [
      method,
      forClaudeThread(({ request }) => {
        if (threads.isCursorThread(request.params.threadId)) {
          refuse(method, request, "unsupported_request");
          return null;
        }

        void revert(method, request);
        return null;
      }),
    ]),
    ["thread/settings/update", routeSettingsUpdate],
    ["thread/read", routeThreadRead],
    // The server would compact its own record, which holds none of the Claude conversation.
    [
      "thread/compact/start",
      forClaudeThread(({ request }) => {
        if (threads.isCursorThread(request.params.threadId)) {
          refuse("thread/compact/start", request, "unsupported_request");
          return null;
        }

        turns.compactThread(request);
        return null;
      }),
    ],
    // The server would run this on its own model with none of the Claude conversation.
    [
      "review/start",
      forClaudeThread(({ request }) => {
        refuse("review/start", request, "unsupported_request");
        return null;
      }),
    ],
    ...HISTORY_METHODS.map((method): [string, AppHandler] => [
      method,
      forClaudeThread(({ request }) => {
        void history.answer(method, request);
        return null;
      }),
    ]),
  ]);

  const fromServer = (line: Buffer): Buffer | Promise<Buffer> => {
    // The substring check only skips parsing; the method decides, since a response can carry the same text in its thread history.
    if (
      (observeProgress === undefined ||
        (!line.includes('"item/') &&
          !line.includes('"turn/started"') &&
          !line.includes('"turn/completed"'))) &&
      pending.size === 0 &&
      nativeStarts.size === 0 &&
      !line.includes(SETTINGS_UPDATED) &&
      ((projectedReadState === undefined && turnChanged === undefined) ||
        !line.includes("thread/readState/changed")) &&
      (turnChanged === undefined ||
        (!line.includes('"turn/started"') &&
          !line.includes('"turn/completed"')))
    )
      return line;
    const message = parseMessage(line);
    if (message === null) return line;
    if (typeof message.method === "string")
      observeProgress?.(message.method, message.params);
    if (message.method === "thread/readState/changed")
      projectedReadState?.seeNativeReadState(message.params);
    if (typeof message.method === "string")
      void turnChanged?.(message.method, message.params);
    if (message.method === SETTINGS_UPDATED) {
      return responses.rewriteSettingsUpdated(message) ?? line;
    }

    // Server requests share ids with the app's, so only a line without a method is read as a response.
    if (message.method !== undefined) return line;
    const id = message.id;
    if (typeof id !== "string" && typeof id !== "number") return line;
    const threadId = nativeStarts.get(id);
    if (threadId !== undefined) {
      nativeStarts.delete(id);
      const turn = isObject(message.result) ? message.result.turn : null;
      if (isObject(turn) && typeof turn.id === "string") {
        const accepted = {
          threadId,
          requestId: id,
          turnId: turn.id,
        };
        observeProgress?.("turn/accepted", accepted);
        void turnChanged?.("turn/accepted", accepted);
      } else {
        const rejected = { threadId, requestId: id };
        observeProgress?.("turn/rejected", rejected);
        void turnChanged?.("turn/rejected", rejected);
      }

      return line;
    }

    const request = pending.get(id);
    if (request === undefined) return line;
    pending.delete(id);
    return responses.rewrite(request, line, message);
  };

  return { fromApp, fromServer };
};

export const serializeRouteEvent = (entry: RouteEvent) => {
  switch (entry.event) {
    case "claude_request_refused":
      return { event: entry.event, method: entry.method, reason: entry.reason };
    case "model_id_collision":
      return { event: entry.event, model: entry.model };
    case "codex_incompatible":
      return {
        event: entry.event,
        reason: entry.reason,
        version: entry.version,
      };
    case "codex_version":
      return {
        event: entry.event,
        version: entry.version,
        verified: entry.verified,
      };
    case "claude_history_served":
      return {
        event: entry.event,
        method: entry.method,
        thread: entry.thread,
        excludeTurns: entry.excludeTurns,
        initialPage: entry.initialPage,
        picked: entry.picked,
        turns: entry.turns,
        newest: entry.newest,
      };
    case "claude_history_answered":
      return {
        event: entry.event,
        method: entry.method,
        thread: entry.thread,
        live: entry.live,
        turn: entry.turn,
        cursor: entry.cursor,
        returned: entry.returned,
      };
    case "claude_history_unreadable":
    case "claude_subagents_unreadable":
    case "side_chat_not_saved":
      return { event: entry.event, error: entry.error };
  }
};

const SETTINGS_UPDATED = "thread/settings/updated";

const REFUSED_METHODS = [
  "thread/start",
  "thread/fork",
  "turn/start",
  "turn/steer",
  "thread/resume",
  "thread/settings/update",
  "review/start",
  "thread/compact/start",
  "thread/revert",
  "thread/rollback",
  "thread/turns/list",
  "thread/items/list",
  "thread/timeline/list",
] as const;

const REVERT_METHODS = ["thread/revert", "thread/rollback"] as const;

const isRefusedMethod = (method: string): method is RefusedMethod =>
  (REFUSED_METHODS as readonly string[]).includes(method);
