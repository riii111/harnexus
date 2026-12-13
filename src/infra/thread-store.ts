import { join } from "node:path";

import { Result, TaggedError } from "better-result";

import {
  createEmptyFile,
  type FileRemoveFailed,
  type FileSyncFailed,
  type FileWriteFailed,
  listFileNames,
  prepareDirectory,
  readTextFileIfExists,
  removeFile,
  writeFileAtomic,
} from "../lib/fs.boundary.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { createSerialQueue } from "../lib/serial-queue.ts";
import { type CursorIdentity, sameCursorIdentity } from "./cursor/identity.ts";

export type RewindPoint = { sessionId: string; at: string | null };

// A thread that shows a Claude Cloud session: sessionId names the Cloud session, and shown is the last record of it the app was given, so a later copy shows only what came after.
export type CloudLink = { sessionId: string; shown: string | null };

export type CursorLink = CursorIdentity & { agentId: string };

// Only identifiers are kept, so the file never holds conversation text.
type ThreadMapping = {
  readonly threadId: string;
  readonly sessionId: string | null;
  readonly rewind?: RewindPoint;
  // Set on a thread linked to a Cloud session, whose sessionId then names the latest local copy of it.
  readonly cloud?: CloudLink;
  readonly cursor?: CursorLink;
  // Set on a Cloud thread the app archived, whose session is not copied until the thread is unarchived.
  readonly archived?: true;
  readonly model: string;
  // The effort level the app last picked for the thread, or null to leave Claude on the user's settings.
  readonly effort: string | null;
  readonly worktree: string;
  // The app's clientUserMessageId of the latest turns, so a message delivered again after a reconnect or restart is not run twice.
  readonly messageIds: readonly string[];
};

export type ThreadRecord = ThreadMapping & { readonly runState: RunState };

type RunState = "idle" | "running" | "outcomeUnknown";

type StoreFiles = {
  writeState: (
    path: string,
    content: string,
  ) => Promise<Result<void, FileWriteFailed | FileSyncFailed>>;
  createMarker: (
    path: string,
  ) => Promise<Result<void, FileWriteFailed | FileSyncFailed>>;
  removeMarker: (
    path: string,
  ) => Promise<Result<void, FileRemoveFailed | FileSyncFailed>>;
};

class ThreadNotFound extends TaggedError("ThreadNotFound")<{
  threadId: string;
  message: string;
}> {}

class CloudSessionTaken extends TaggedError("CloudSessionTaken")<{
  threadId: string;
  message: string;
}> {}

class ThreadHasConversation extends TaggedError("ThreadHasConversation")<{
  threadId: string;
  message: string;
}> {}

class ThreadAlreadyRegistered extends TaggedError("ThreadAlreadyRegistered")<{
  threadId: string;
  message: string;
}> {}

class SessionBindingStopped extends TaggedError("SessionBindingStopped")<{
  threadId: string;
  message: string;
}> {}

class SessionTaken extends TaggedError("SessionTaken")<{
  threadId: string;
  message: string;
}> {}

class PreviousWriteUnsettled extends TaggedError("PreviousWriteUnsettled")<{
  threadId: string;
  message: string;
}> {}

class WriteNotStarted extends TaggedError("WriteNotStarted")<{
  threadId: string;
  cause: FileWriteFailed | FileSyncFailed;
  message: string;
}> {}

class RunStateNotSaved extends TaggedError("RunStateNotSaved")<{
  threadId: string;
  cause: FileRemoveFailed;
  message: string;
}> {}

class InvalidThreadRecord extends TaggedError("InvalidThreadRecord")<{
  threadId: string;
  message: string;
}> {}

class StatePersistFailed extends TaggedError("StatePersistFailed")<{
  path: string;
  cause: FileWriteFailed | FileSyncFailed;
  message: string;
}> {}

class StateFileCorrupt extends TaggedError("StateFileCorrupt")<{
  path: string;
  cause?: unknown;
  message: string;
}> {}

export type ThreadStore = ReturnType<typeof createThreadStore>;

export const openThreadStore = (
  path: string,
  files: Partial<StoreFiles> = {},
) =>
  Result.gen(async function* () {
    const text = yield* Result.await(readTextFileIfExists(path));
    const mappings = text === null ? [] : yield* parseStateFile(path, text);
    const markerDirectory = `${path}.writes`;
    yield* Result.await(prepareDirectory(markerDirectory));
    // A write is guarded by a marker file that exists from before the operation until its outcome is known, so a restart finds every unfinished write as outcome unknown.
    const markerNames = yield* Result.await(listFileNames(markerDirectory));
    const unknown = markerNames.flatMap(decodeMarkerName);
    return Result.ok(
      createThreadStore(path, markerDirectory, mappings, unknown, {
        writeState: writeFileAtomic,
        createMarker: createEmptyFile,
        removeMarker: removeFile,
        ...files,
      }),
    );
  });

const createThreadStore = (
  path: string,
  markerDirectory: string,
  initial: readonly ThreadMapping[],
  unknownThreadIds: readonly string[],
  files: StoreFiles,
) => {
  let mappings: ReadonlyMap<string, ThreadMapping> = new Map(
    initial.map((mapping) => [mapping.threadId, mapping]),
  );
  // Run states live only in memory and in marker files, so saving a mapping can never overwrite them.
  const runStates = new Map<string, RunState>(
    unknownThreadIds.map((threadId) => [threadId, "outcomeUnknown"]),
  );
  const threadQueue = createSerialQueue();
  const fileQueue = createSerialQueue();

  const markerPath = (threadId: string) =>
    join(markerDirectory, encodeMarkerName(threadId));

  const save = async (
    next: ReadonlyMap<string, ThreadMapping>,
  ): Promise<Result<void, StatePersistFailed>> => {
    const written = await files.writeState(path, serializeState(next));
    if (written.isOk()) return Result.ok();
    // The file already holds next, so memory follows it; the next synced save also makes this rename durable.
    if (written.error._tag === "FileSyncFailed") mappings = next;
    return Result.err(
      new StatePersistFailed({
        path,
        cause: written.error,
        message: `cannot save thread state to ${path}`,
      }),
    );
  };

  const persistThenCommit = <E>(
    change: (
      current: ReadonlyMap<string, ThreadMapping>,
    ) => Result<ThreadMapping, E>,
  ) =>
    // Every change to mappings happens inside the file queue, so a snapshot being written is never overtaken by another change.
    fileQueue.run(path, () =>
      Result.gen(async function* () {
        const changed = yield* change(mappings);
        const threadId = changed.threadId;
        if (!isThreadMapping(changed)) {
          return Result.err(
            new InvalidThreadRecord({
              threadId,
              message:
                "thread identifiers, model and worktree must not be empty",
            }),
          );
        }

        // Keep a private copy of only the persisted fields so each save can serialize unchanged threads directly.
        const saved = pickMappingFields(changed);
        const next = new Map(mappings).set(threadId, saved);
        // The change is kept in memory only after the file holds it, so a write that fails before the rename leaves both unchanged.
        yield* Result.await(save(next));
        mappings = next;
        return Result.ok(pickMappingFields(saved));
      }),
    );

  const update = (
    threadId: string,
    change: (mapping: ThreadMapping) => ThreadMapping,
  ) =>
    persistThenCommit((current) => {
      const mapping = current.get(threadId);
      return mapping === undefined
        ? Result.err(notFound(threadId))
        : Result.ok(change(mapping));
    });

  const clearMarker = async (threadId: string) => {
    const removed = await files.removeMarker(markerPath(threadId));
    // An unlinked marker whose directory sync failed may come back after a crash, which only reloads the thread as outcome unknown, so it counts as removed.
    if (removed.isErr() && removed.error._tag === "FileRemoveFailed") {
      runStates.set(threadId, "outcomeUnknown");
      return Result.err(
        new RunStateNotSaved({
          threadId,
          cause: removed.error,
          message: `the marker for thread ${threadId} remains, so it is left as outcome unknown`,
        }),
      );
    }

    runStates.delete(threadId);
    return Result.ok();
  };

  const get = (threadId: string): ThreadRecord | undefined => {
    const mapping = mappings.get(threadId);
    return mapping === undefined
      ? undefined
      : {
          ...pickMappingFields(mapping),
          runState: runStates.get(threadId) ?? "idle",
        };
  };

  return {
    get,

    register: (entry: {
      threadId: string;
      model: string;
      worktree: string;
      effort?: string | null;
    }) =>
      persistThenCommit((current) =>
        current.has(entry.threadId)
          ? Result.err(
              new ThreadAlreadyRegistered({
                threadId: entry.threadId,
                message: `thread ${entry.threadId} is already registered`,
              }),
            )
          : Result.ok({
              ...entry,
              effort: entry.effort ?? null,
              sessionId: null,
              messageIds: [],
            }),
      ),

    setSessionId: (threadId: string, sessionId: string | null) =>
      update(threadId, (mapping) => withSession(mapping, sessionId)),

    setRewind: (threadId: string, rewind: RewindPoint) =>
      update(threadId, (mapping) => ({ ...mapping, rewind })),

    setModel: (threadId: string, model: string) =>
      update(threadId, (mapping) => ({ ...mapping, model })),

    setEffort: (threadId: string, effort: string | null) =>
      update(threadId, (mapping) => ({ ...mapping, effort })),

    sessionOwner: (sessionId: string) => ownerOfSession(mappings, sessionId),

    bindSession: (threadId: string, sessionId: string, signal: AbortSignal) =>
      // The check runs in the file queue with the write, so of two threads picking one conversation at once only the first gets it.
      persistThenCommit<ThreadNotFound | SessionTaken | SessionBindingStopped>(
        (current) => {
          if (signal.aborted)
            return Result.err(
              new SessionBindingStopped({
                threadId,
                message: "the turn stopped before the session was saved",
              }),
            );
          const mapping = current.get(threadId);
          if (mapping === undefined) return Result.err(notFound(threadId));
          if (mapping.cursor !== undefined)
            return Result.err(
              new SessionTaken({
                threadId,
                message: "the thread holds a Cursor conversation",
              }),
            );
          const owner = ownerOfSession(current, sessionId);
          return owner === undefined || owner === threadId
            ? Result.ok(withSession(mapping, sessionId))
            : Result.err(
                new SessionTaken({
                  threadId,
                  message:
                    "the Claude conversation is already in another thread",
                }),
              );
        },
      ),

    bindCursor: (threadId: string, cursor: CursorLink, signal: AbortSignal) =>
      persistThenCommit<ThreadNotFound | SessionTaken | SessionBindingStopped>(
        (current) => {
          if (signal.aborted)
            return Result.err(
              new SessionBindingStopped({
                threadId,
                message: "the turn stopped before the session was saved",
              }),
            );
          const mapping = current.get(threadId);
          if (mapping === undefined) return Result.err(notFound(threadId));
          const owner = ownerWhere(
            current,
            (entry) => entry.cursor?.agentId === cursor.agentId,
          );
          if (
            mapping.sessionId !== null ||
            mapping.cloud !== undefined ||
            (mapping.cursor !== undefined &&
              (mapping.cursor.agentId !== cursor.agentId ||
                !sameCursorIdentity(mapping.cursor, cursor))) ||
            (owner !== undefined && owner !== threadId)
          )
            return Result.err(
              new SessionTaken({
                threadId,
                message: "the conversation is already bound",
              }),
            );
          return Result.ok({ ...mapping, cursor: pickCursorFields(cursor) });
        },
      ),

    cloudOwner: (cloudSessionId: string) =>
      ownerOfCloud(mappings, cloudSessionId),

    cloudThreadIds: () =>
      [...mappings.values()]
        .filter((mapping) => mapping.cloud !== undefined && !mapping.archived)
        .map((mapping) => mapping.threadId),

    cursorModelIds: () => [
      ...new Set(
        [...mappings.values()]
          .filter((mapping) => mapping.model.startsWith("cursor-"))
          .map((mapping) => mapping.model),
      ),
    ],

    archivedCloudThreadIds: () =>
      [...mappings.values()]
        .filter((mapping) => mapping.cloud !== undefined && mapping.archived)
        .map((mapping) => mapping.threadId),

    setCloudArchived: (threadId: string, archived: boolean) =>
      update(threadId, (mapping) => {
        if (mapping.cloud === undefined || !!mapping.archived === archived) {
          return mapping;
        }

        const { archived: _archived, ...unarchived } = mapping;
        return archived ? { ...unarchived, archived: true } : unarchived;
      }),

    linkCloud: (threadId: string, cloud: CloudLink, copySessionId: string) =>
      // The check runs in the file queue with the write, so of two threads linking one session at once only the first gets it.
      persistThenCommit<
        ThreadNotFound | ThreadHasConversation | CloudSessionTaken
      >((current) => {
        const mapping = current.get(threadId);
        if (mapping === undefined) return Result.err(notFound(threadId));
        if (
          mapping.sessionId !== null ||
          mapping.cloud !== undefined ||
          mapping.cursor !== undefined
        ) {
          return Result.err(
            new ThreadHasConversation({
              threadId,
              message: "the thread already holds a conversation",
            }),
          );
        }

        const owner = ownerOfCloud(current, cloud.sessionId);
        return owner === undefined
          ? Result.ok({ ...withSession(mapping, copySessionId), cloud })
          : Result.err(
              new CloudSessionTaken({
                threadId,
                message: "the Cloud session is already shown in another thread",
              }),
            );
      }),

    // Ends a thread's link to its Cloud session, such as when the thread is deleted, so the session is no longer copied and another thread can link it.
    unlinkCloud: (threadId: string) =>
      update(threadId, (mapping) => {
        if (mapping.cloud === undefined) return mapping;
        const { cloud: _cloud, archived: _archived, ...unlinked } = mapping;
        return withSession(unlinked, null);
      }),

    setCloudCopy: (
      threadId: string,
      copySessionId: string,
      shown: string | null,
    ) =>
      update(threadId, (mapping) =>
        mapping.cloud === undefined
          ? mapping
          : {
              ...withSession(mapping, copySessionId),
              // Saved with the copy, so a restart resumes from the same point.
              cloud: { ...mapping.cloud, shown },
            },
      ),

    addMessageId: (threadId: string, messageId: string) =>
      update(threadId, (mapping) =>
        mapping.messageIds.includes(messageId)
          ? mapping
          : {
              ...mapping,
              messageIds: [...mapping.messageIds, messageId].slice(
                -MESSAGE_ID_LIMIT,
              ),
            },
      ),

    // Clears a thread's unknown outcome on the user's explicit action.
    resolveOutcomeUnknown: (threadId: string) =>
      threadQueue.run(threadId, async () => {
        const record = get(threadId);
        if (record === undefined) return Result.err(notFound(threadId));
        if (record.runState !== "outcomeUnknown") return Result.ok();
        // Only the user clears it, since re-running could duplicate a write that already landed.
        return clearMarker(threadId);
      }),

    runWrite: <T, E>(
      threadId: string,
      operation: (
        record: ThreadRecord,
        recovered: boolean,
      ) => Promise<Result<T, E>>,
      isOutcomeUnknown: (error: E) => boolean,
      continueUnknown: () => boolean = () => false,
    ) =>
      threadQueue.run(threadId, async () => {
        const record = get(threadId);
        if (record === undefined) return Result.err(notFound(threadId));
        const recovered =
          record.runState === "outcomeUnknown" && continueUnknown();
        if (record.runState !== "idle" && !recovered) {
          return Result.err(
            new PreviousWriteUnsettled({
              threadId,
              message: `the previous write on thread ${threadId} has an unknown outcome`,
            }),
          );
        }

        // Recovery keeps the old marker until the new write settles, so a crash cannot lose the unknown outcome between markers.
        const marked = recovered
          ? Result.ok()
          : await files.createMarker(markerPath(threadId));
        if (marked.isErr()) {
          // A marker that exists without a confirmed sync is withdrawn, since the operation never ran.
          if (marked.error._tag === "FileSyncFailed") {
            const cleared = await clearMarker(threadId);
            if (cleared.isErr()) return Result.err(cleared.error);
          }

          return Result.err(
            new WriteNotStarted({
              threadId,
              cause: marked.error,
              message: `cannot mark thread ${threadId} as running`,
            }),
          );
        }

        runStates.set(threadId, "running");
        let outcomeKnown = false;
        try {
          const result = await operation(
            { ...record, runState: "running" },
            recovered,
          );
          if (result.isErr() && isOutcomeUnknown(result.error)) return result;
          outcomeKnown = true;
          const cleared = await clearMarker(threadId);
          return cleared.isErr() ? Result.err(cleared.error) : result;
        } finally {
          // A rejected operation may have sent its write, so the marker stays and the thread is left as outcome unknown.
          if (!outcomeKnown) runStates.set(threadId, "outcomeUnknown");
        }
      }),
  };
};

const ownerWhere = (
  mappings: ReadonlyMap<string, ThreadMapping>,
  owns: (mapping: ThreadMapping) => boolean,
) => [...mappings.values()].find(owns)?.threadId;

const ownerOfSession = (
  mappings: ReadonlyMap<string, ThreadMapping>,
  sessionId: string,
) => ownerWhere(mappings, (mapping) => mapping.sessionId === sessionId);

const ownerOfCloud = (
  mappings: ReadonlyMap<string, ThreadMapping>,
  cloudSessionId: string,
) =>
  ownerWhere(
    mappings,
    (mapping) => mapping.cloud?.sessionId === cloudSessionId,
  );

const notFound = (threadId: string) =>
  new ThreadNotFound({
    threadId,
    message: `thread ${threadId} is not registered`,
  });

const encodeMarkerName = (threadId: string) =>
  // Thread IDs are hex-encoded so any ID becomes a safe file name.
  `${Buffer.from(threadId, "utf8").toString("hex")}${MARKER_SUFFIX}`;

const decodeMarkerName = (name: string) => {
  const hex = name.endsWith(MARKER_SUFFIX)
    ? name.slice(0, -MARKER_SUFFIX.length)
    : "";
  // Other files, such as leftovers, are ignored.
  return /^(?:[0-9a-f]{2})+$/.test(hex)
    ? [Buffer.from(hex, "hex").toString("utf8")]
    : [];
};

const parseStateFile = (path: string, text: string) =>
  parseJson(text)
    .mapError(
      (cause) =>
        new StateFileCorrupt({
          path,
          cause,
          message: `${path} is not valid JSON`,
        }),
    )
    .andThen((value) => {
      const mappings = readState(value);
      return mappings === null
        ? Result.err(
            new StateFileCorrupt({
              path,
              message: `${path} does not match the thread state format`,
            }),
          )
        : Result.ok(mappings);
    });

const serializeState = (mappings: ReadonlyMap<string, ThreadMapping>) =>
  `${JSON.stringify({ version: STATE_VERSION, threads: [...mappings.values()] })}\n`;

const readState = (value: unknown): ThreadMapping[] | null => {
  if (!isObject(value) || value.version !== STATE_VERSION) return null;
  if (!Array.isArray(value.threads)) return null;
  const stored: unknown[] = value.threads;
  // Files written before message ids or efforts were kept have none.
  const threads = stored.map((thread) =>
    isObject(thread)
      ? {
          ...thread,
          ...(!("messageIds" in thread) && { messageIds: [] }),
          ...(!("effort" in thread) && { effort: null }),
        }
      : thread,
  );
  if (!threads.every(isThreadMapping)) return null;
  const ids = new Set(threads.map((mapping) => mapping.threadId));
  const agents = threads.flatMap((mapping) =>
    mapping.cursor ? [mapping.cursor.agentId] : [],
  );
  return ids.size === threads.length && new Set(agents).size === agents.length
    ? threads.map(pickMappingFields)
    : null;
};

const pickMappingFields = (mapping: ThreadMapping): ThreadMapping => ({
  threadId: mapping.threadId,
  sessionId: mapping.sessionId,
  ...(mapping.rewind === undefined ? {} : { rewind: { ...mapping.rewind } }),
  ...(mapping.cloud === undefined ? {} : { cloud: { ...mapping.cloud } }),
  ...(mapping.cursor === undefined
    ? {}
    : { cursor: pickCursorFields(mapping.cursor) }),
  ...(mapping.archived === true ? { archived: true as const } : {}),
  model: mapping.model,
  effort: mapping.effort,
  worktree: mapping.worktree,
  messageIds: [...mapping.messageIds],
});

const isThreadMapping = (value: unknown): value is ThreadMapping =>
  isObject(value) &&
  isNonEmptyString(value.threadId) &&
  (value.sessionId === null || isNonEmptyString(value.sessionId)) &&
  (value.rewind === undefined ||
    (isObject(value.rewind) &&
      isNonEmptyString(value.rewind.sessionId) &&
      (value.rewind.at === null || isNonEmptyString(value.rewind.at)))) &&
  (value.cloud === undefined ||
    (isObject(value.cloud) &&
      isNonEmptyString(value.cloud.sessionId) &&
      (value.cloud.shown === null || isNonEmptyString(value.cloud.shown)))) &&
  (value.cursor === undefined ||
    (isObject(value.cursor) &&
      isNonEmptyString(value.cursor.agentId) &&
      isNonEmptyString(value.cursor.loginId) &&
      (value.cursor.userId === null ||
        isPositiveInteger(value.cursor.userId)) &&
      (value.cursor.teamId === null ||
        isPositiveInteger(value.cursor.teamId)) &&
      typeof value.model === "string" &&
      value.model.startsWith("cursor-") &&
      value.sessionId === null &&
      value.cloud === undefined &&
      value.rewind === undefined)) &&
  (value.archived === undefined || value.archived === true) &&
  isNonEmptyString(value.model) &&
  (value.effort === null || isNonEmptyString(value.effort)) &&
  isNonEmptyString(value.worktree) &&
  Array.isArray(value.messageIds) &&
  value.messageIds.every(isNonEmptyString);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const pickCursorFields = (cursor: CursorLink): CursorLink => ({
  agentId: cursor.agentId,
  loginId: cursor.loginId,
  userId: cursor.userId,
  teamId: cursor.teamId,
});

const STATE_VERSION = 1;

const MARKER_SUFFIX = ".running";

const MESSAGE_ID_LIMIT = 64;

const withSession = (
  mapping: ThreadMapping,
  sessionId: string | null,
): ThreadMapping => {
  const { rewind: _rewind, ...retained } = mapping;
  return { ...retained, sessionId };
};
