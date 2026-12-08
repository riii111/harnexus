import { z } from "zod";

import { parseJson } from "../../lib/json.boundary.ts";

export const OBSERVER_PROTOCOL_VERSION = 1;

export const OBSERVER_NAME = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

export const observerSource = (name: string) =>
  // Thread IDs are UUIDs, so the prefix keeps an observer from being taken for a thread.
  `observer:${name}`;

type Answer = { outcome: string; [key: string]: unknown };
type ObserverEvent = z.infer<typeof EVENT>;

// Answers the observer inbox with a registered observer's parents and delivers its events to them; no other request reaches a thread.
export const createObserverGateway = ({
  readSetting,
  parents,
  deliver,
}: {
  // Asked for every request, so switching the inbox off or removing an observer holds without reopening the app.
  readSetting: () => Promise<{
    enabled: boolean;
    observers: readonly string[];
  }>;
  parents: (
    source: string,
  ) => { value: readonly object[] } | { outcome: string; message: string };
  // The grant is checked against the observer's source; the sender is only the thread the app sends the message from.
  deliver: (
    source: string,
    senderThreadId: string,
    event: ObserverEvent,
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

    return {
      version: OBSERVER_PROTOCOL_VERSION,
      ...(await deliver(
        source,
        request.data.senderThreadId,
        request.data.arguments,
      )),
    };
  };

  return { handle: async (line: string) => JSON.stringify(await handle(line)) };
};

const OPERATIONS = ["parents", "event"] as const;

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
});

const REQUEST = z.discriminatedUnion("operation", [
  z.strictObject({
    version: z.literal(OBSERVER_PROTOCOL_VERSION),
    operation: z.literal("parents"),
    observer: OBSERVER_NAME,
  }),
  z.strictObject({
    version: z.literal(OBSERVER_PROTOCOL_VERSION),
    operation: z.literal("event"),
    observer: OBSERVER_NAME,
    senderThreadId: z.string().min(1),
    arguments: EVENT,
  }),
]);
