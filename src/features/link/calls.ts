import { Result, TaggedError } from "better-result";

import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { isObject } from "../../lib/object.ts";
import { createSerialQueue } from "../../lib/serial-queue.ts";
import { failure, type FailureKind, type ToolResult } from "./results.ts";

export type LinkStore = {
  get: (threadId: string) => object | undefined;
};

export type AppToolCalls = ReturnType<typeof createAppToolCalls>;

export const READ_TOOLS = [
  "list_projects",
  "read_thread",
  "wait_threads",
] as const;

// What a server tool call needs besides its arguments: the server and the request meta that names the turn it acts for.
type CallTarget = {
  server: string;
  // The signal belongs to the same turn as the meta, and ends the wait for the call when that turn stops.
  meta: () => Promise<
    Result<
      { meta: Record<string, unknown>; signal?: AbortSignal },
      MetaUnavailable
    >
  >;
};

export const createAppToolCalls = ({
  callerThreadId,
  store,
  request,
  target = {
    server: CODEX_APP_SERVER,
    meta: async () => Result.ok({ meta: {} }),
  },
  unknownAdvice = "Stop sending or creating threads and ask the user to check the app.",
}: {
  callerThreadId: string;
  store: LinkStore;
  request: ServerRequest;
  target?: CallTarget;
  unknownAdvice?: string;
}) => {
  const writes = createSerialQueue();
  let unknownWrite: string | null = null;
  let writesInFlight = 0;
  // Bumped when the turn that queued writes stops, since the SDK's cancel notice never reaches a tool handler's signal.
  let generation = 0;
  // Set from the stop until the next turn sends, so a call that reaches the server late for a stopped turn is not sent either.
  let stopped = false;

  const callApp = async (
    name: string,
    args: Record<string, unknown>,
    timeoutMs = CALL_TIMEOUT_MS,
    stillSendable: () => boolean = () => true,
  ) => {
    const meta = await target.meta();
    if (meta.isErr()) return Result.err(meta.error);
    if (!stillSendable())
      return Result.err(
        new WriteStopped({ message: "turn stopped before send" }),
      );
    const answered = await request(
      "mcpServer/tool/call",
      {
        threadId: callerThreadId,
        server: target.server,
        tool: name,
        arguments: args,
        ...(Object.keys(meta.value.meta).length > 0 && {
          _meta: meta.value.meta,
        }),
      },
      {
        timeoutMs,
        threadId: callerThreadId,
        ...(meta.value.signal !== undefined && { signal: meta.value.signal }),
      },
    );
    return answered.andThen(readToolResult);
  };

  const read = async (
    name: string,
    args: Record<string, unknown>,
    targets: readonly string[],
    timeoutMs?: number,
  ) => {
    const refusal = refuseTargets(targets, { allowSelf: true });
    if (refusal !== null) return failure(refusal);
    const called = await callApp(name, args, timeoutMs);
    return called.isOk()
      ? called.value
      : failure(called.error.message, kindOfError(called.error._tag));
  };

  const write = (
    name: string,
    args: Record<string, unknown>,
    targets: readonly string[],
    {
      queuedIn = currentGeneration(),
      onSuccess = async (result) => result,
      beforeSend = () => null,
      label = name,
      afterTurn = false,
    }: {
      // Names the call to the user when it is refused or its outcome is unknown, where the tool's own name would not say what was asked.
      label?: string;
      queuedIn?: number | null;
      // A write the ended turn left for afterwards, such as archiving the caller, is not dropped by that turn's stop and may target the caller.
      afterTurn?: boolean;
      onSuccess?: (result: ToolResult) => Promise<ToolResult>;
      beforeSend?: () => string | null | Promise<string | null>;
    } = {},
  ) =>
    // Writes run one at a time so a write never starts while an earlier one is still undecided, and none runs after one whose outcome is unknown.
    writes.run(CODEX_APP_SERVER, async () => {
      if (unknownWrite !== null) {
        return failure(
          `An earlier ${unknownWrite} call has an unknown outcome and is never repeated automatically. ${unknownAdvice}`,
          "not_sent",
        );
      }

      // A write queued behind another is dropped once its turn is stopped, since nobody is left to act on its result.
      if (!afterTurn && queuedIn !== generation) return notSentAfterStop(label);
      const refusal = refuseTargets(targets, { allowSelf: afterTurn });
      if (refusal !== null) return failure(refusal);
      const unsendable = await beforeSend();
      if (unsendable !== null) return failure(unsendable, "not_sent");
      if (!afterTurn && queuedIn !== generation) return notSentAfterStop(label);
      writesInFlight += 1;
      try {
        const called = await callApp(
          name,
          args,
          WRITE_TIMEOUT_MS,
          () => afterTurn || queuedIn === generation,
        );
        if (called.isErr()) {
          if (called.error._tag === "WriteStopped")
            return notSentAfterStop(label);
          if (
            called.error._tag === "ServerRequestNotSent" ||
            called.error._tag === "MetaUnavailable"
          ) {
            return failure(called.error.message, "not_sent");
          }

          // The server answered the call with an error, so it ran to a refusal and a corrected call may be sent.
          if (called.error._tag === "ServerRequestRejected")
            return failure(called.error.message, "rejected");

          // A malformed answer is still an answer to a call that ran, so like a lost one it leaves the outcome unknown.
          unknownWrite = label;
          return failure(
            `${called.error.message}. The ${label} call may or may not have taken effect and will not be repeated; ask the user to check the app.`,
            "unknown",
          );
        }

        return called.value.isError === true
          ? called.value
          : await onSuccess(called.value);
      } finally {
        writesInFlight -= 1;
      }
    });

  // Runs work that is not an app tool call, such as starting a Cloud session, under the same order, stop and unknown-outcome rules as a write.
  const exclusive = <T>(
    label: string,
    run: () => Promise<T>,
    isUnknown: (value: T) => boolean,
  ): Promise<{ ran: T } | { refused: ToolResult }> => {
    const queuedIn = currentGeneration();
    return writes.run(CODEX_APP_SERVER, async () => {
      if (unknownWrite !== null)
        return {
          refused: failure(
            `An earlier ${unknownWrite} call has an unknown outcome and is never repeated automatically. ${unknownAdvice}`,
            "not_sent",
          ),
        };
      if (queuedIn !== generation) return { refused: notSentAfterStop(label) };
      const refusal = refuseTargets([], { allowSelf: true });
      if (refusal !== null) return { refused: failure(refusal) };
      writesInFlight += 1;
      try {
        const value = await run();
        if (isUnknown(value)) unknownWrite = label;
        return { ran: value };
      } finally {
        writesInFlight -= 1;
      }
    });
  };

  const currentGeneration = () => (stopped ? null : generation);

  const refuseTargets = (
    targets: readonly string[],
    { allowSelf }: { allowSelf: boolean },
  ) => {
    if (store.get(callerThreadId) === undefined) {
      return "This conversation is not registered as a Claude thread, so it cannot use the Codex app threads.";
    }

    // Messaging this thread itself would start a turn behind the one making the call and could wake itself without end, so it may only be read and waited on.
    // Any other thread the app itself lets the caller reach is a valid target, since parallel threads read, wait on and message one another.
    return allowSelf || !targets.includes(callerThreadId)
      ? null
      : "This thread cannot send a message to itself; it can only read or wait on itself.";
  };

  return {
    read,
    write,
    exclusive,
    currentGeneration,
    wasStopped: (queuedIn: number | null) => queuedIn !== generation,
    hasUnknownWrite: () => unknownWrite !== null,
    markUnknownWrite: (name: string) => {
      unknownWrite = name;
    },
    hasUnsettledWrite: () =>
      // A turn that ends while a write is still waiting for its answer cannot know the outcome either, so both count.
      unknownWrite !== null || writesInFlight > 0,
    stopWrites: () => {
      generation += 1;
      stopped = true;
    },
    acceptWrites: () => {
      stopped = false;
    },
  };
};

export const notSentAfterStop = (name: string) =>
  failure(
    `The turn was stopped before ${name} was sent, so it was not sent.`,
    "not_sent",
  );

// A read that never left can be sent again, and one the app refused ran; any other failure leaves its outcome unknown.
const kindOfError = (tag: string): FailureKind => {
  if (tag === "ServerRequestNotSent" || tag === "MetaUnavailable")
    return "not_sent";
  return tag === "ServerRequestRejected" ? "rejected" : "unknown";
};

class WriteStopped extends TaggedError("WriteStopped")<{ message: string }> {}

// The request meta could not be built, so the call was never sent.
export class MetaUnavailable extends TaggedError("MetaUnavailable")<{
  message: string;
}> {}

class AppToolAnswerMalformed extends TaggedError("AppToolAnswerMalformed")<{
  message: string;
}> {}

type ContentItem = ToolResult["content"][number];

export const readToolResult = (answer: unknown) => {
  if (!isObject(answer) || !Array.isArray(answer.content)) {
    return Result.err(
      new AppToolAnswerMalformed({
        message: "the Codex app answered in an unexpected form",
      }),
    );
  }

  const content = answer.content.flatMap(toContentItem);
  const result: ToolResult = {
    content,
    ...(isObject(answer.structuredContent) && {
      structuredContent: answer.structuredContent,
    }),
    ...(answer.isError === true && { isError: true }),
  };
  // The app answers with text, image and audio items only, so any other item makes the whole answer malformed rather than being dropped.
  return content.length === answer.content.length
    ? Result.ok(result)
    : Result.err(
        new AppToolAnswerMalformed({
          message: "the Codex app answered with content it does not define",
        }),
      );
};

const toContentItem = (item: unknown): ContentItem[] => {
  if (!isObject(item)) return [];
  if (item.type === "text" && typeof item.text === "string") {
    return [{ type: "text", text: item.text }];
  }

  if (
    (item.type === "image" || item.type === "audio") &&
    typeof item.data === "string" &&
    typeof item.mimeType === "string"
  ) {
    return [{ type: item.type, data: item.data, mimeType: item.mimeType }];
  }

  return [];
};

const CODEX_APP_SERVER = "codex_app";
export const CALL_TIMEOUT_MS = 60_000;
const WRITE_TIMEOUT_MS = 120_000;
export const MAX_WAIT_MS = 600_000;
export const WAIT_MARGIN_MS = 30_000;
