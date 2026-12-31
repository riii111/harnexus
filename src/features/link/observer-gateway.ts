import { z } from "zod";

import { parseJson } from "../../lib/json.boundary.ts";

export const OBSERVER_PROTOCOL_VERSION = 2;

export const OBSERVER_NAME = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

export const observerSource = (name: string) =>
  // Thread IDs are UUIDs, so the prefix keeps an observer from being taken for a thread.
  `observer:${name}`;

type Answer = { outcome: string; [key: string]: unknown };
type ObserverEvent = z.infer<typeof EVENT>;

export const createObserverGateway = ({
  readSetting,
  parents,
  workers,
  deliver,
  authorizeProgress,
  readProgress,
  readReconnect,
}: {
  // Asked for every request, so switching the inbox off or removing an observer holds without reopening the app.
  readSetting: () => Promise<{
    enabled: boolean;
    observers: readonly string[];
  }>;
  parents: (
    source: string,
  ) => { value: readonly object[] } | { outcome: string; message: string };
  workers?: (
    source: string,
    parent: string,
    generation: string,
  ) => { value: readonly object[] } | { outcome: string; message: string };
  deliver: (source: string, event: ObserverEvent) => Promise<Answer>;
  authorizeProgress?: (
    source: string,
    args: Progress,
  ) => { value: boolean } | { outcome: string; message: string };
  readProgress?: (child: string) => Promise<Answer>;
  readReconnect?: (
    child: string,
    parent: string,
    generation: string,
  ) => Promise<Answer>;
}) => {
  const handle = async (line: string): Promise<object> => {
    const setting = await readSetting();
    if (!setting.enabled)
      return { outcome: "not_sent", message: "the observer inbox is off" };
    const value = parseJson(line).unwrapOr(null);
    if (QUERY.safeParse(value).success)
      return {
        version: OBSERVER_PROTOCOL_VERSION,
        outcome: "done",
        operations: OPERATIONS,
      };
    const request = REQUEST.safeParse(value);
    if (!request.success)
      return {
        version: OBSERVER_PROTOCOL_VERSION,
        outcome: "invalid",
        message: `expected {"version":${OBSERVER_PROTOCOL_VERSION}} with "query":"capabilities", or "observer" and "operation" one of ${OPERATIONS.join(", ")}`,
      };

    const { observer } = request.data;
    if (!setting.observers.includes(observer))
      return {
        version: OBSERVER_PROTOCOL_VERSION,
        outcome: "rejected",
        message: `observer ${observer} is not registered; run harnexus observer register ${observer}`,
      };
    const source = observerSource(observer);
    if (request.data.operation === "parents") {
      const found = parents(source);
      return {
        version: OBSERVER_PROTOCOL_VERSION,
        ...("value" in found
          ? { outcome: "done", parents: found.value }
          : found),
      };
    }

    if (request.data.operation === "workers") {
      const { threadId, generation } = request.data.arguments;
      const found = workers?.(source, threadId, generation);
      return {
        version: OBSERVER_PROTOCOL_VERSION,
        ...(found && "value" in found
          ? { outcome: "done", workers: found.value }
          : (found ?? { outcome: "rejected" })),
      };
    }

    if (
      request.data.operation === "progress" ||
      request.data.operation === "reconnect"
    ) {
      const args = request.data.arguments;
      const allowed = authorizeProgress?.(source, args);
      if (!allowed || !("value" in allowed) || !allowed.value)
        return {
          version: OBSERVER_PROTOCOL_VERSION,
          ...(allowed && !("value" in allowed)
            ? allowed
            : { outcome: "rejected" }),
        };
      const result = (await (request.data.operation === "reconnect"
        ? readReconnect?.(args.childThreadId, args.threadId, args.generation)
        : readProgress?.(args.childThreadId))) ?? {
        outcome: "tool_error",
      };
      const again = await readSetting();
      const checked = authorizeProgress?.(source, args);
      if (
        !again.enabled ||
        !again.observers.includes(observer) ||
        !checked ||
        !("value" in checked) ||
        !checked.value
      )
        return { version: OBSERVER_PROTOCOL_VERSION, outcome: "rejected" };
      return { version: OBSERVER_PROTOCOL_VERSION, ...result };
    }

    return {
      version: OBSERVER_PROTOCOL_VERSION,
      ...(await deliver(source, request.data.arguments)),
    };
  };

  return { handle: async (line: string) => JSON.stringify(await handle(line)) };
};

const OPERATIONS = [
  "parents",
  "event",
  "progress",
  "workers",
  "reconnect",
] as const;
const PROGRESS = z.strictObject({
  threadId: z.string().trim().min(1).max(256),
  generation: z.string().trim().min(1).max(256),
  childThreadId: z.string().trim().min(1).max(256),
});
type Progress = z.infer<typeof PROGRESS>;

const QUERY = z.strictObject({
  version: z.literal(OBSERVER_PROTOCOL_VERSION),
  query: z.literal("capabilities"),
});

// Strict, so an event cannot name a parentThreadId and pass as a reviewer's report.
const EVENT = z.strictObject({
  threadId: z.string(),
  generation: z.string(),
  eventId: z.string(),
  prompt: z.string(),
  worker: z
    .strictObject({ taskId: z.string(), revision: z.number().int().positive() })
    .optional(),
});

const REQUEST = z.discriminatedUnion("operation", [
  z.strictObject({
    version: z.literal(OBSERVER_PROTOCOL_VERSION),
    operation: z.literal("workers"),
    observer: OBSERVER_NAME,
    arguments: PROGRESS.omit({ childThreadId: true }),
  }),
  z.strictObject({
    version: z.literal(OBSERVER_PROTOCOL_VERSION),
    operation: z.literal("parents"),
    observer: OBSERVER_NAME,
  }),
  z.strictObject({
    version: z.literal(OBSERVER_PROTOCOL_VERSION),
    operation: z.literal("event"),
    observer: OBSERVER_NAME,
    arguments: EVENT,
  }),
  z.strictObject({
    version: z.literal(OBSERVER_PROTOCOL_VERSION),
    operation: z.literal("progress"),
    observer: OBSERVER_NAME,
    arguments: PROGRESS,
  }),
  z.strictObject({
    version: z.literal(OBSERVER_PROTOCOL_VERSION),
    operation: z.literal("reconnect"),
    observer: OBSERVER_NAME,
    arguments: PROGRESS,
  }),
]);
