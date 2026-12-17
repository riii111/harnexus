import { Result } from "better-result";
import { z } from "zod";

import type { ResultOrigin } from "../../infra/autonomy.boundary.ts";
import type { CloudLinkReservations } from "../../infra/cloud-links.ts";
import type {
  ServerRequest,
  ServerRequestError,
} from "../../infra/codex/server-requests.ts";
import { parseJson } from "../../lib/json.boundary.ts";
import { isObject } from "../../lib/object.ts";
import { createSerialQueue } from "../../lib/serial-queue.ts";
import {
  autonomousCall,
  autonomousCreateCheck,
  ordinarySend,
} from "./autonomous-calls.ts";
import { markDeliveredTurnRead, sidebarUnread } from "./autonomous-results.ts";
import { createCloudOpen, type StartCloud } from "./cloud-open.ts";
import {
  type CreateOutcome,
  concludeCreate,
  type DelegationWatch,
  FIRST_TURN_WAIT_MS,
  firstTurnRefusal,
  type TurnSettings,
} from "./delegations.ts";
import type { ProjectedReadState } from "./projected-read-state.ts";
import { failureKindOf, toolResultTexts } from "./results.ts";

// The answer names what is known about the call, so the caller can tell a call that never left from one whose effect is unknown and must not be repeated.
type GatewayAnswer =
  | { outcome: "done" | "tool_error"; result: unknown }
  | ({ outcome: "done"; result: unknown; threadId: string } & TurnSettings)
  | {
      outcome: "model_mismatch";
      threadId: string;
      expected: TurnSettings;
      actual: TurnSettings;
    }
  | { outcome: "first_turn_refused"; threadId: string; reason: string }
  | {
      outcome: "unknown";
      message: string;
      result?: unknown;
      threadId?: string;
    }
  | {
      outcome: "not_sent" | "rejected" | "invalid";
      message: string;
    };

// Shared with every caller of the socket, so none can miss or misspell an outcome.
export type CallOutcome = GatewayAnswer["outcome"];

type ToolAnswer = { content: unknown; isError?: boolean | undefined };

type Link = {
  call: (name: string, args: unknown) => Promise<ToolAnswer>;
  createChecked: (args: unknown) => Promise<CreateOutcome & { busy: boolean }>;
  exclusive: <T>(
    label: string,
    run: () => Promise<T>,
    isUnknown: (value: T) => boolean,
  ) => Promise<{ ran: T } | { refused: ToolAnswer }>;
};

// Serves the call socket's thread tools to local programs, sending a Claude thread's calls through its codex_link.
export const createCallGateway = ({
  autonomyStatePath,
  projectedReadState,
  isClaudeThread,
  isCursorThread = () => false,
  openLink,
  sessionLink = () => undefined,
  request,
  delegations,
  cloudOwner = () => undefined,
  cloudLinks,
  startCloud,
  firstTurnWaitMs = FIRST_TURN_WAIT_MS,
}: {
  autonomyStatePath?: string;
  projectedReadState?: ProjectedReadState;
  isClaudeThread: (threadId: string) => boolean;
  isCursorThread?: (threadId: string) => boolean;
  // The chat a Cloud session is linked to, however it was linked.
  cloudOwner?: (cloudSessionId: string) => string | undefined;
  // The chats cloud_open opened, by Cloud session.
  cloudLinks: CloudLinkReservations;
  openLink: (threadId: string) => Link;
  // The link of the thread's running session, used before one of the gateway's own so a stop in the app also holds the socket's writes.
  sessionLink?: (threadId: string) => Link | undefined;
  request: ServerRequest;
  delegations: Pick<DelegationWatch, "expect">;
  // Starts a Cloud session for cloud_open; without it cloud_open only opens chats for sessions already started.
  startCloud?: StartCloud;
  firstTurnWaitMs?: number;
}) => {
  // Queued rather than refused, so a script's creates in a row each go out once the previous one is confirmed.
  const creates = createSerialQueue();
  // Kept per thread, so an unknown write stops later writes from the same thread.
  const links = new Map<string, Link>();
  // The event a thread delivered in its running turn; a bridge restart drops it and keeps the unread mark.
  const delivered = new Map<string, ResultOrigin>();

  const resultRequest: ServerRequest = (method, params, options) => {
    const projected = projectedReadState?.query(method, params);
    return projected === undefined
      ? request(method, params, options)
      : Promise.resolve(Result.ok(projected));
  };

  const linkOf = (threadId: string) => {
    const running = sessionLink(threadId);
    if (running !== undefined) return running;
    const known = links.get(threadId);
    if (known !== undefined) return known;
    const opened = openLink(threadId);
    links.set(threadId, opened);
    return opened;
  };

  // A request that names a version is answered by that version; one without is the first protocol, answered as before.
  const handle = async (line: string): Promise<object> => {
    const parsed = parseJson(line);
    const value = parsed.isOk() ? parsed.value : undefined;
    if (isObject(value) && Object.hasOwn(value, "version"))
      return handleV1(value);
    const call = CALL.safeParse(value);
    if (!call.success) {
      return {
        outcome: "invalid",
        message: `expected {"threadId","tool","arguments"} with tool one of ${TOOLS.join(", ")}`,
      };
    }

    const { threadId, tool, arguments: args } = call.data;
    return run(threadId, tool, args);
  };

  const handleV1 = async (value: Record<string, unknown>): Promise<object> => {
    if (value.version !== PROTOCOL_VERSION)
      return {
        outcome: "invalid",
        message: `protocol version ${JSON.stringify(value.version)} is not supported`,
        versions: [PROTOCOL_VERSION],
      };
    if (QUERY_V1.safeParse(value).success)
      return {
        version: PROTOCOL_VERSION,
        outcome: "done",
        operations: autonomyStatePath === undefined ? BASE_V1 : TOOLS_V1,
      };
    const call = CALL_V1.safeParse(value);
    if (!call.success)
      return {
        version: PROTOCOL_VERSION,
        outcome: "invalid",
        message: `expected {"version":1,"query":"capabilities"} or {"version":1,"threadId","tool","arguments"} with tool one of ${TOOLS_V1.join(", ")}`,
      };
    const { threadId, tool, arguments: args } = call.data;

    if (tool === "send_to_ordinary_thread") {
      if (autonomyStatePath === undefined)
        return {
          version: PROTOCOL_VERSION,
          outcome: "not_sent",
          message: "autonomy unavailable on this bridge",
        };
      const parsed = ORDINARY_SEND.safeParse(args);
      if (!parsed.success)
        return {
          version: PROTOCOL_VERSION,
          outcome: "invalid",
          message: "send_to_ordinary_thread expects threadId and prompt",
        };
      const answer = await ordinarySend(
        autonomyStatePath,
        parsed.data.threadId,
        () => run(threadId, "send_message_to_thread", parsed.data),
      );
      return { version: PROTOCOL_VERSION, ...structured(answer) };
    }

    if (
      tool === "autonomy_event" ||
      tool === "autonomy_continue" ||
      tool === "autonomy_delegate"
    ) {
      if (autonomyStatePath === undefined)
        return {
          version: PROTOCOL_VERSION,
          outcome: "not_sent",
          message: "autonomy unavailable on this bridge",
        };

      const kind =
        tool === "autonomy_event"
          ? "event"
          : tool === "autonomy_continue"
            ? "continue"
            : "delegate";

      return {
        version: PROTOCOL_VERSION,
        ...(await autonomousCall(
          autonomyStatePath,
          kind,
          threadId,
          args,
          async (action, input, origin) => {
            const target = input.threadId;
            if (
              action === "send_message_to_thread" &&
              typeof target === "string" &&
              target !== origin.threadId &&
              !isClaudeThread(target) &&
              !isCursorThread(target)
            ) {
              prior.delete(target);
              checking.set(target, origin);
              const unread = await sidebarUnread(request, target, threadId);
              if (checking.get(target) === origin) {
                checking.delete(target);
                if (unread === false) prior.set(target, origin);
              }
            }

            return structured(await run(threadId, action, input));
          },
          (event) => delivered.set(threadId, event),
        )),
      };
    }

    const answer =
      tool === "cloud_open"
        ? await openCloud(threadId, args)
        : await run(threadId, tool, args);
    return { version: PROTOCOL_VERSION, ...structured(answer) };
  };

  const run = async (
    threadId: string,
    tool: Tool,
    args: Record<string, unknown>,
  ): Promise<GatewayAnswer> => {
    if (isCursorThread(threadId) && sessionLink(threadId) === undefined)
      return {
        outcome: "not_sent",
        message: "The Cursor turn is not running.",
      };
    if (tool === "name_thread") return nameThread(threadId, args);
    if (tool === "cloud_chat") {
      const sessionId = args.sessionId;
      return typeof sessionId === "string"
        ? {
            outcome: "done",
            result: { threadId: cloudOwner(sessionId) ?? null },
          }
        : { outcome: "invalid", message: "cloud_chat expects a sessionId" };
    }

    if (tool === "create_thread") {
      const runningCursor = isCursorThread(threadId)
        ? sessionLink(threadId)
        : undefined;
      return creates.run(threadId, () => {
        if (
          runningCursor !== undefined &&
          sessionLink(threadId) !== runningCursor
        )
          return Promise.resolve({
            outcome: "not_sent",
            message: "The Cursor turn has ended.",
          } as GatewayAnswer);
        return createThread(threadId, args);
      });
    }

    if (isClaudeThread(threadId) || isCursorThread(threadId)) {
      const result = await linkOf(threadId).call(tool, args);
      return {
        outcome: result.isError === true ? "tool_error" : "done",
        result,
      };
    }

    return answerFromApp(threadId, tool, args);
  };

  const answerFromApp = async (
    threadId: string,
    tool: AppTool,
    args: Record<string, unknown>,
  ): Promise<GatewayAnswer> => {
    const answered = await callApp(threadId, tool, args);
    if (answered.isOk()) {
      const result = answered.value;
      return {
        outcome:
          isObject(result) && result.isError === true ? "tool_error" : "done",
        result,
      };
    }

    return failedCall(answered.error);
  };

  // Names only the thread the call came from.
  const nameThread = async (
    threadId: string,
    args: Record<string, unknown>,
  ): Promise<GatewayAnswer> => {
    const name = args.name;
    if (typeof name !== "string" || name.trim() === "" || /[\r\n]/.test(name))
      return {
        outcome: "invalid",
        message: "name_thread expects a nonempty single-line name",
      };
    const named = await request(
      "thread/name/set",
      { threadId, name },
      { timeoutMs: CALL_TIMEOUT_MS },
    );
    return named.isOk()
      ? { outcome: "done", result: named.value }
      : failedCall(named.error);
  };

  const createThread = async (
    threadId: string,
    args: Record<string, unknown>,
  ): Promise<GatewayAnswer> => {
    if (isCursorThread(threadId) && sessionLink(threadId) === undefined)
      return {
        outcome: "not_sent",
        message: "The Cursor turn is not running.",
      };
    if (isClaudeThread(threadId) || isCursorThread(threadId)) {
      const created = await linkOf(threadId).createChecked(args);
      return created.busy ? BUSY : createdAnswer(created);
    }

    // Registered before the call is sent, since the new thread's first turn can reach the bridge before the tool answer.
    const correlation = autonomousCreateCheck();
    const created = delegations.expect(threadId, {
      ...(correlation !== undefined && { correlation }),
      expected: {
        model: stringOrNull(args.model),
        effort: stringOrNull(args.thinking),
      },
    });
    if (created === null) return BUSY;
    const answered = await callApp(threadId, "create_thread", args);
    if (answered.isOk()) {
      return createdAnswer(
        await concludeCreate(created, {
          answer: { result: answered.value },
          waitMs: firstTurnWaitMs,
        }),
      );
    }

    const lost = await concludeCreate(created, {
      answer: null,
      waitMs: 0,
      // A lost answer may still have made the thread.
      mayExist: answered.error._tag === "ServerRequestUnanswered",
    });
    return lost.firstTurn === null
      ? failedCall(answered.error)
      : createdAnswer(lost);
  };

  const callApp = async (
    threadId: string,
    tool: AppTool,
    args: Record<string, unknown>,
  ) => {
    const called = await callTool(threadId, tool, args);
    // A rejected call never ran, so it can be sent again once the caller is loaded.
    if (called.isOk() || !isUnloaded(called.error, threadId)) return called;

    // The app server forgets an idle Codex thread and then rejects it as a caller; loading it again starts no turn.
    const loaded = await request(
      "thread/resume",
      { threadId, excludeTurns: true },
      { timeoutMs: CALL_TIMEOUT_MS },
    );
    return loaded.isOk() ? callTool(threadId, tool, args) : called;
  };

  const callTool = (
    threadId: string,
    tool: AppTool,
    args: Record<string, unknown>,
  ) =>
    request(
      "mcpServer/tool/call",
      { threadId, server: CODEX_APP_SERVER, tool, arguments: args },
      { timeoutMs: timeoutOf(tool, args) },
    );

  // A Codex caller has no turn to stop, so its starts are only kept in order.
  const codexStarts = createSerialQueue();

  const openCloud = createCloudOpen({
    call: async (caller, tool, args) =>
      structured(await run(caller, tool, args)),
    cloudOwner,
    reservations: cloudLinks,
    ...(startCloud !== undefined && { startCloud }),
    guardStart: async (caller, start) => {
      if (!isClaudeThread(caller))
        return { ran: await codexStarts.run(caller, start) };
      const guarded = await linkOf(caller).exclusive(
        "cloud_open",
        start,
        (started) => (started.isErr() ? started.error.mayHaveStarted : false),
      );
      return "ran" in guarded
        ? guarded
        : {
            refused: structured({
              outcome: "tool_error",
              result: guarded.refused,
            }),
          };
    },
  });

  const checking = new Map<string, object>();
  const prior = new Map<string, ResultOrigin>();

  // A new turn forgets the event, so only the delivering turn is cleared.
  const turnChanged = (method: string, params: unknown) => {
    if (!isObject(params) || typeof params.threadId !== "string") return;
    const source = params.threadId;
    if (
      method === "turn/start" ||
      method === "turn/started" ||
      method === "turn/completed"
    )
      checking.delete(source);
    if (method !== "turn/started" && method !== "turn/completed") return;
    const startedRead = prior.get(source);
    if (method === "turn/completed") prior.delete(source);
    const event = delivered.get(source);
    if (event === undefined || autonomyStatePath === undefined) return;
    delivered.delete(source);
    const turn = params.turn;
    if (
      method !== "turn/completed" ||
      !isObject(turn) ||
      turn.status !== "completed" ||
      typeof turn.id !== "string"
    )
      return;

    const token = {};
    const current = () => checking.get(source) === token;
    checking.set(source, token);
    return markDeliveredTurnRead(
      resultRequest,
      autonomyStatePath,
      event,
      turn.id,
      async (revision, firstUnreadTurnId, expected) => {
        if (!projectedReadState?.owns(source)) return undefined;
        // A native unread may have been recorded while Harnexus was closed, so the projected receipt never overwrites it.
        const backing = await request(
          "thread/read",
          { threadId: source },
          { timeoutMs: 1_000 },
        );
        if (
          backing.isErr() ||
          !projectedReadState.isBackingRead(source, backing.value)
        )
          return false;

        return (
          projectedReadState.markDeliveredRead(
            event,
            expected,
            revision,
            firstUnreadTurnId,
          ) ?? false
        );
      },
      isClaudeThread(source) || isCursorThread(source)
        ? undefined
        : { current, startedRead },
    ).finally(() => {
      if (current()) checking.delete(source);
    });
  };

  // An observer is no delegated child, so its event is not remembered for clearing an unread mark.
  // A scheduled run's thread lives on a host this bridge does not serve, so the app is asked from the parent itself.
  // A Claude parent's link refuses a message to its own thread, so the call goes to the app without that link.
  const deliverObserved = async (
    source: string,
    event: Record<string, unknown>,
  ) =>
    autonomyStatePath === undefined
      ? { outcome: "not_sent", message: "autonomy unavailable on this bridge" }
      : autonomousCall(
          autonomyStatePath,
          "event",
          source,
          event,
          // Admission normalizes the thread id, so the caller is read from the admitted call rather than the event.
          async (action, input) =>
            structured(
              await answerFromApp(String(input.threadId), action, input),
            ),
        );

  return {
    handle: async (line: string) => JSON.stringify(await handle(line)),
    turnChanged,
    deliverObserved,
  };
};

// The first protocol answers a failed tool as tool_error with text written for Claude; later ones name what is known of the call instead.
const structured = (answer: { outcome: string; [key: string]: unknown }) => {
  if (answer.outcome !== "tool_error") return answer;
  const { result } = answer;
  const texts = toolResultTexts(result);
  return {
    ...answer,
    outcome: isObject(result) ? failureKindOf(result) : "rejected",
    message: texts.length > 0 ? texts.join("\n") : "the call failed",
  };
};

const BUSY: GatewayAnswer = {
  outcome: "not_sent",
  message:
    "an earlier create_thread of this thread is still unconfirmed, so another is not sent until its first turn is seen or its check expires",
};

const failedCall = (error: ServerRequestError): GatewayAnswer => {
  switch (error._tag) {
    case "ServerRequestNotSent":
      return { outcome: "not_sent", message: error.message };
    case "ServerRequestUnanswered":
      return { outcome: "unknown", message: error.message };
    case "ServerRequestRejected":
      return { outcome: "rejected", message: error.message };
  }
};

const isUnloaded = (error: ServerRequestError, threadId: string) =>
  error._tag === "ServerRequestRejected" &&
  error.message.includes(`thread not found: ${threadId}`);

const createdAnswer = ({
  result,
  firstTurn,
  threadId,
  unknown,
}: CreateOutcome): GatewayAnswer => {
  const refusal = firstTurnRefusal(firstTurn);
  // A thread known to exist is never answered as an error, since the caller would then create another.
  if (refusal?.kind === "settings") {
    return {
      outcome: "model_mismatch",
      threadId: refusal.threadId,
      expected: refusal.expected,
      actual: refusal.actual,
    };
  }

  if (refusal?.kind === "bridge") {
    return {
      outcome: "first_turn_refused",
      threadId: refusal.threadId,
      reason: refusal.reason,
    };
  }

  if (unknown) {
    return {
      outcome: "unknown",
      message:
        "the new thread may exist but its first turn was not seen in time or it could not be recorded; do not create it again, and a later first turn on another model is still refused",
      result,
      ...(threadId !== null && { threadId }),
    };
  }

  if (firstTurn === null) return { outcome: "tool_error", result };
  return {
    outcome: "done",
    result,
    threadId: firstTurn.threadId,
    ...firstTurn.actual,
  };
};

const stringOrNull = (value: unknown) =>
  typeof value === "string" ? value : null;

const timeoutOf = (tool: AppTool, args: Record<string, unknown>) => {
  if (tool === "wait_threads") {
    const asked = args.timeoutMs;
    return (typeof asked === "number" ? asked : MAX_WAIT_MS) + WAIT_MARGIN_MS;
  }

  return tool === "create_thread" || tool === "send_message_to_thread"
    ? WRITE_TIMEOUT_MS
    : CALL_TIMEOUT_MS;
};

const APP_TOOLS = [
  "list_projects",
  "create_thread",
  "send_message_to_thread",
  "read_thread",
  "wait_threads",
] as const;

type AppTool = (typeof APP_TOOLS)[number];

// name_thread and cloud_chat are answered by the gateway itself: the app offers no tool that renames a thread, and only the bridge knows which chat shows a Cloud session.
const TOOLS = [...APP_TOOLS, "name_thread", "cloud_chat"] as const;

type Tool = (typeof TOOLS)[number];

const CALL = z.strictObject({
  threadId: z.string().min(1),
  tool: z.enum(TOOLS),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

export const PROTOCOL_VERSION = 1;

// cloud_open is offered only to callers that asked for the version first, so an older bridge refuses it before anything is sent.
const BASE_V1 = [...TOOLS, "cloud_open"] as const;
export const TOOLS_V1 = [
  ...BASE_V1,
  "send_to_ordinary_thread",
  "autonomy_event",
  "autonomy_continue",
  "autonomy_delegate",
] as const;

const ORDINARY_SEND = z.strictObject({
  threadId: z.string().min(1),
  prompt: z.string().min(1),
});

const QUERY_V1 = z.strictObject({
  version: z.literal(PROTOCOL_VERSION),
  query: z.literal("capabilities"),
});

const CALL_V1 = z.strictObject({
  version: z.literal(PROTOCOL_VERSION),
  threadId: z.string().min(1),
  tool: z.enum(TOOLS_V1),
  arguments: z.record(z.string(), z.unknown()).default({}),
});

const CODEX_APP_SERVER = "codex_app";
const CALL_TIMEOUT_MS = 60_000;
const WRITE_TIMEOUT_MS = 120_000;
const MAX_WAIT_MS = 600_000;
const WAIT_MARGIN_MS = 30_000;
