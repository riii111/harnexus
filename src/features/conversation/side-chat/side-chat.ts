import { createHash, randomUUID } from "node:crypto";

import { Result, TaggedError } from "better-result";

import { isClaudeModel } from "../../../infra/claude/models.ts";
import type { readClaudeSession } from "../../../infra/claude/session.ts";
import type { readLastRecordUuid } from "../../../infra/claude/transcripts.ts";
import type { ServerRequest } from "../../../infra/codex/server-requests.ts";
import {
  SIDE_CHAT_RESERVATION_PREFIX,
  type NotSavedReason,
  type SavedSideChat,
  type SideChatStore,
} from "../../../infra/side-chat-store.ts";
import type { RewindPoint } from "../../../infra/thread-store.ts";
import { isObject } from "../../../lib/object.ts";
import type {
  createCursorSideChatHistory,
  CursorSideChatPoint,
} from "../cursor/side-chat.ts";
import { buildHistory } from "../history/history.view.ts";
import { recordUntil } from "../history/request.ts";
import { isCursorModel } from "../model-target.ts";
import type { Refusal, Thread } from "../thread-request.ts";
import type { SideChatContext } from "../thread-values.ts";
import type { ThreadEnd } from "../turn/turn-runtime.ts";
import {
  cursorSideChatBrief,
  listedTurns,
  sideChatBrief,
  sideChatReference,
} from "./brief.view.ts";

// Where the main conversation stood when the side chat opened; null when it held no conversation yet.
export type ForkPoint = {
  sessionId: string;
  at: string;
  model: string;
  cwd: string;
} | null;

// A Claude main conversation is read only when the side chat moves to Codex, from the point fixed at the fork; a Codex one is read while the fork is asked for, since the server keeps no turns of an ephemeral fork, and only the reference made from it is kept. An unread one keeps the side chat on its main thread's agent.
type Parent =
  | { agent: "Claude"; point: ForkPoint }
  | {
      agent: "Codex";
      reference: string | null;
      point?: { threadId: string; digest: string | null };
    }
  | { agent: "Cursor"; point: CursorSideChatPoint }
  | { agent: "Claude"; unread: true }
  | {
      agent: "Codex";
      unread: true;
      point?: { threadId: string; digest: string | null };
    };

// What a side chat was opened with: instructions are what the app gave it, model the one it was opened on, if any. kept is set on a side chat the server keeps through a restart, which is saved too; claudeThread is the Claude thread it runs as until a message goes to Codex, null when it opened on Codex.
export type Opened = {
  parent: Parent;
  instructions: string | null;
  model: string | undefined;
  effort?: string | undefined;
  kept: { claudeThread: Thread | null } | null;
  reservation?: string;
};

// choice is the model picked before the first message; ranOnCodex marks a side chat whose model is fixed once a message went to Codex, as a Claude turn accepted or run does for Claude; stopped marks a hand-over whose outcome is unknown; saved is what a restart restores, for a side chat the server keeps.
type SideChat = {
  parent: Parent;
  choice: string | undefined;
  effort: string | undefined;
  ranOnCodex: boolean;
  needsFork: boolean;
  forking: Promise<void> | null;
  stopped: boolean;
  saved: SavedSideChat | null;
  handingOver: Promise<Refusal | null> | null;
  initializing: Promise<void> | null;
  restore: (() => Promise<void>) | null;
};

export type SideChatEvent = {
  event: "side_chat_not_saved";
  error: NotSavedReason;
};

class MainThreadUnreadable extends TaggedError("MainThreadUnreadable")<{
  message: string;
}> {}

type Deps = {
  sessionIdOf: (threadId: string) => string | null;
  rewindOf: (threadId: string) => RewindPoint | undefined;
  lastRecordOf: (sessionId: string) => ReturnType<typeof readLastRecordUuid>;
  readSession: (sessionId: string) => ReturnType<typeof readClaudeSession>;
  listTurns: (
    threadId: string,
    page: { limit: number; sortDirection: "asc" | "desc" },
  ) => ReturnType<ServerRequest>;
  readThread?: (threadId: string) => ReturnType<ServerRequest>;
  inject: (threadId: string, items: object[]) => ReturnType<ServerRequest>;
  isClaudeThread: (threadId: string) => boolean;
  claudeBegun: (threadId: string) => boolean;
  dropFork: (threadId: string) => void;
  noteSideChat: (threadId: string, context: SideChatContext) => void;
  restoreFork: (
    threadId: string,
    thread: Thread,
    source: { sessionId: string; at: string } | null,
  ) => Promise<void>;
  saved: SideChatStore;
  cursorHistory?: ReturnType<typeof createCursorSideChatHistory>;
  savedRun?: (threadId: string) =>
    | {
        state: "idle" | "running" | "outcomeUnknown";
        cursor: boolean;
        sessionId: string | null;
        model: string;
      }
    | undefined;
  log: (event: SideChatEvent) => void;
};

// Each side chat's model until its first message, and the main conversation up to the fork handed to the agent it moves to.
export const createSideChats = ({
  sessionIdOf,
  rewindOf,
  lastRecordOf,
  readSession,
  listTurns,
  readThread,
  inject,
  isClaudeThread,
  claudeBegun,
  dropFork,
  noteSideChat,
  restoreFork,
  saved,
  cursorHistory,
  savedRun = () => undefined,
  log,
}: Deps) => {
  // Only a side chat the server keeps through a restart is saved, since the server drops an ephemeral one.
  const sideChats = new Map<string, SideChat>();

  const pointOf = async (sourceId: string, source: Thread) => {
    const rewind = rewindOf(sourceId);
    // A rewound conversation stands where it was rewound to until its next turn, though its record still holds the turns after.
    if (rewind !== undefined) {
      return Result.ok<ForkPoint>(
        rewind.at === null
          ? null
          : {
              sessionId: rewind.sessionId,
              at: rewind.at,
              model: source.model,
              cwd: source.cwd,
            },
      );
    }

    const sessionId = sessionIdOf(sourceId);
    if (sessionId === null) return Result.ok<ForkPoint>(null);
    const last = await lastRecordOf(sessionId);
    return last.map((at): ForkPoint =>
      at === null
        ? null
        : { sessionId, at, model: source.model, cwd: source.cwd },
    );
  };

  // The main thread's reference, read as the app reads one for a cloud side chat: its newest turns, and its oldest one when there are more.
  const referenceOf = (parentId: string) =>
    Result.gen(async function* () {
      const newest = yield* Result.await(readPage(parentId, NEWEST));
      const recent = [...newest.turns].reverse();
      if (!newest.more) {
        return Result.ok(
          sideChatReference(recent, { agent: "Codex", model: null }),
        );
      }

      const oldest = yield* Result.await(readPage(parentId, OLDEST));
      const first = oldest.turns[0];
      // An oldest page with no turn though more were said to exist fails the read rather than hand over a mix.
      if (first === undefined) {
        return Result.err(
          new MainThreadUnreadable({
            message: "the pages of the main thread disagree on where it starts",
          }),
        );
      }

      // A turn both pages hold is taken from the newest page, which then reaches the oldest turn and leaves nothing unread.
      if (recent.some(({ id }) => id === first.id)) {
        return Result.ok(
          sideChatReference(recent, { agent: "Codex", model: null }),
        );
      }

      return Result.ok(
        sideChatReference([first, ...recent], {
          agent: "Codex",
          model: null,
          unreadAfterFirst: true,
        }),
      );
    });

  const readPage = async (
    threadId: string,
    page: { limit: number; sortDirection: "asc" | "desc" },
  ) => {
    const listed = await listTurns(threadId, page);
    return listed.andThen((result) => {
      const turns = listedTurns(result);
      return turns === null
        ? Result.err(
            new MainThreadUnreadable({
              message: "the server's answer is not a page of turns",
            }),
          )
        : Result.ok(turns);
    });
  };

  const remember = (
    threadId: string,
    { parent, instructions, model, effort, kept, reservation }: Opened,
    openedThread?: Record<string, unknown>,
  ) => {
    const record =
      kept === null
        ? null
        : savedOf(
            threadId,
            parent,
            instructions,
            model,
            kept.claudeThread,
            effort,
          );
    sideChats.set(threadId, {
      parent,
      choice: model,
      effort,
      ranOnCodex: false,
      needsFork:
        parent.agent === "Claude" &&
        model !== undefined &&
        !isClaudeModel(model),
      forking: null,
      stopped: false,
      saved: record,
      handingOver: null,
      initializing: null,
      restore: null,
    });
    noteSideChat(threadId, {
      instructions,
      reference: "reference" in parent ? parent.reference : null,
    });
    if (record !== null) {
      const saving = keep(saved.save(record));
      if (parent.agent === "Cursor" || parent.agent === "Codex") {
        const sideChat = sideChats.get(threadId)!;
        sideChat.initializing = saving.then(async (result) => {
          if (result.isErr()) sideChat.stopped = true;
          else if (
            parent.agent === "Codex" &&
            "point" in parent &&
            parent.point !== undefined &&
            !matchesThread(openedThread, threadId, parent.point.threadId)
          )
            sideChat.stopped = true;
          else if (reservation !== undefined)
            await keep(saved.remove(reservation));
          sideChat.initializing = null;
        });
        return;
      }

      void saving;
    }
  };

  // A side chat the server kept through a restart is taken up again where it stood, as the app opens it again with its first message still unsent.
  const restore = () => {
    for (const record of saved.all()) {
      if ("parent" in record && record.parent === "Codex") {
        const sideChat: SideChat = {
          parent: { agent: "Codex", unread: true },
          choice: record.choice ?? undefined,
          effort: record.effort ?? undefined,
          ranOnCodex: false,
          needsFork: false,
          forking: null,
          stopped: record.stopped,
          saved: record,
          handingOver: null,
          initializing: null,
          restore: null,
        };
        sideChats.set(record.threadId, sideChat);
        if (!sideChat.stopped) {
          sideChat.restore = () =>
            restoreCodex(record).then((parent) => {
              if (parent === undefined) sideChat.stopped = true;
              else if (parent === "started") {
                noteSideChat(record.threadId, {
                  instructions: record.instructions,
                  reference: null,
                });
                sideChats.delete(record.threadId);
              } else {
                sideChat.parent = parent;
                noteSideChat(record.threadId, {
                  instructions: record.instructions,
                  reference: "reference" in parent ? parent.reference : null,
                });
              }

              sideChat.initializing = null;
            });
        }

        continue;
      }

      if ("parent" in record && record.parent === "Cursor") {
        noteSideChat(record.threadId, {
          instructions: record.instructions,
          reference: null,
        });
        sideChats.set(record.threadId, {
          parent: { agent: "Cursor", point: record.point },
          choice: record.choice ?? undefined,
          effort: undefined,
          ranOnCodex: false,
          needsFork: false,
          forking: null,
          stopped: record.stopped,
          saved: record,
          handingOver: null,
          initializing: null,
          restore: null,
        });
        continue;
      }

      if (claudeBegun(record.threadId)) {
        void keep(saved.remove(record.threadId));
        continue;
      }

      const { point } = record;
      const source =
        point === null || point === "unread"
          ? null
          : { sessionId: point.sessionId, at: point.at };
      if (record.claude !== null) {
        void restoreFork(record.threadId, record.claude, source);
      }

      noteSideChat(record.threadId, {
        instructions: record.instructions,
        reference: null,
      });
      sideChats.set(record.threadId, {
        parent:
          point === "unread"
            ? { agent: "Claude", unread: true }
            : { agent: "Claude", point },
        choice: record.choice ?? undefined,
        effort: undefined,
        ranOnCodex: false,
        needsFork: record.claude === null,
        forking: null,
        // Without where the main conversation stood, a restored side chat could not tell what to hand over.
        stopped: record.stopped || point === "unread",
        saved: record,
        handingOver: null,
        initializing: null,
        restore: null,
      });
    }
  };

  const keeps = () => saved.usable;

  const matchesParent = async (threadId: string, parentId: string) => {
    if (readThread === undefined) return false;
    const read = await readThread(threadId);
    if (read.isErr() || !isObject(read.value) || !isObject(read.value.thread))
      return false;
    return matchesThread(read.value.thread, threadId, parentId);
  };

  const restoreCodex = async (
    record: Extract<SavedSideChat, { parent: "Codex" }>,
  ) => {
    if (!(await matchesParent(record.threadId, record.point.threadId)))
      return undefined;
    const run = savedRun(record.threadId);
    if (run !== undefined) {
      if (run.state !== "idle") return undefined;
      let started = false;
      if (run.cursor) {
        if (cursorHistory === undefined) return undefined;
        const hasRuns = await cursorHistory.hasRuns(record.threadId);
        if (hasRuns.isErr()) return undefined;
        started = hasRuns.value;
      } else if (run.sessionId !== null) {
        const session = await readSession(run.sessionId);
        if (session.isErr()) return undefined;
        started = claudeHasReference(session.value, record.point.digest);
        if (!started) return undefined;
      } else if (isClaudeModel(run.model)) {
        return undefined;
      }

      if (started) {
        const written = await keep(saved.save({ ...record, started: true }));
        return written.isOk() ? ("started" as const) : undefined;
      }
    }

    if (record.started === true) return undefined;

    const child = await readPage(record.threadId, OLDEST);
    if (child.isErr() || child.value.turns.length !== 0 || child.value.more)
      return undefined;
    if (record.point.digest === null)
      return { agent: "Codex", unread: true, point: record.point } as const;
    const reference = await referenceOf(record.point.threadId);
    if (
      reference.isErr() ||
      digestReference(reference.value) !== record.point.digest
    )
      return undefined;
    return {
      agent: "Codex",
      reference: reference.value,
      point: record.point,
    } as const;
  };

  const reserveCodex = async (
    point: { threadId: string; digest: string | null },
    instructions: string | null,
    choice: string | undefined,
    effort: string | undefined,
  ) => {
    const threadId = `${SIDE_CHAT_RESERVATION_PREFIX}${randomUUID()}`;
    const result = await keep(
      saved.save({
        threadId,
        parent: "Codex",
        point,
        instructions,
        choice: choice ?? null,
        effort: effort ?? null,
        stopped: true,
      }),
    );
    return result.isOk() ? threadId : null;
  };

  const reserveCursor = async (
    point: CursorSideChatPoint,
    instructions: string | null,
    choice: string,
  ) => {
    const threadId = `${SIDE_CHAT_RESERVATION_PREFIX}${randomUUID()}`;
    const record: SavedSideChat = {
      threadId,
      parent: "Cursor",
      point,
      instructions,
      choice,
      stopped: true,
    };
    const result = await keep(saved.save(record));
    return result.isOk() ? threadId : null;
  };

  const releaseReservation = async (reservation: string) => {
    await keep(saved.remove(reservation));
  };

  const release = (threadId: string, ended: ThreadEnd) => {
    if (ended !== "deleted") return;
    const sideChat = sideChats.get(threadId);
    if (sideChat !== undefined) sideChat.stopped = true;
    const record =
      sideChat?.saved ??
      saved.all().find((record) => record.threadId === threadId);
    sideChats.delete(threadId);
    if (record != null) void keep(saved.remove(threadId));
  };

  // What a side chat's turn waits on before it runs: a refusal, the hand-over of the main conversation, or nothing.
  const beforeTurn = (
    threadId: string,
    requested: string | undefined,
    checkedReservation = false,
  ): Promise<Refusal | null> | null => {
    const sideChat = current(threadId);
    if (
      sideChat === undefined &&
      !checkedReservation &&
      saved.reservations().length > 0
    )
      return reservationRefusal(threadId).then(
        (refusal) => refusal ?? beforeTurn(threadId, requested, true),
      );
    // Which side chats were kept is unknown, so a message to a thread that might be one is not sent without what it was to hand over.
    if (sideChat === undefined && !saved.usable && !isClaudeThread(threadId)) {
      return Promise.resolve("side_chat_state_unknown");
    }

    if (sideChat === undefined) return null;
    startRestore(sideChat);
    if (sideChat.initializing !== null)
      return sideChat.initializing.then(() => beforeTurn(threadId, requested));
    if (sideChat.handingOver !== null)
      return sideChat.handingOver.then(
        (refusal) => refusal ?? beforeTurn(threadId, requested),
      );
    if (sideChat.stopped) return Promise.resolve("side_chat_stopped");
    const fixed = fixedBackend(sideChat, threadId, requested);
    if (fixed !== null)
      return fixed === "allow" ? null : Promise.resolve(fixed);
    if (sideChat.parent.agent === "Cursor") {
      if (sideChat.ranOnCodex)
        return requested !== undefined &&
          (isClaudeModel(requested) || isCursorModel(requested))
          ? Promise.resolve("side_chat_model_fixed")
          : null;
      const choice = requested ?? sideChat.choice;
      if (
        choice === undefined ||
        isClaudeModel(choice) ||
        isCursorModel(choice)
      )
        return Promise.resolve("backend_change");
      sideChat.choice = choice;
      sideChat.handingOver ??= handOverCursor(
        threadId,
        sideChat,
        sideChat.parent.point,
      ).finally(() => {
        sideChat.handingOver = null;
      });
      return sideChat.handingOver;
    }

    if (
      sideChat.parent.agent === "Codex" &&
      isCursorModel(requested ?? sideChat.choice)
    ) {
      if (sideChat.ranOnCodex) return Promise.resolve("side_chat_model_fixed");
      if ("unread" in sideChat.parent)
        return Promise.resolve("side_chat_main_unread");
      if (isClaudeModel(sideChat.choice)) dropFork(threadId);
      sideChat.choice = requested ?? sideChat.choice;
      return null;
    }

    if (
      sideChat.parent.agent === "Codex" &&
      requested !== undefined &&
      isCursorModel(sideChat.choice)
    ) {
      dropFork(threadId);
      sideChat.choice = requested;
    }

    const claude = runsOnClaude(threadId, requested ?? sideChat.choice);
    if (sideChat.ranOnCodex) {
      return claude ? Promise.resolve("side_chat_model_fixed") : null;
    }

    const { parent } = sideChat;
    if (movesAway(parent, claude) && "unread" in parent) {
      return Promise.resolve("side_chat_main_unread");
    }

    if (claude) {
      if (
        parent.agent === "Claude" &&
        "point" in parent &&
        sideChat.needsFork &&
        parent.point !== null
      ) {
        const { point } = parent;
        sideChat.forking ??= restoreFork(
          threadId,
          {
            model: requested ?? sideChat.choice ?? point.model,
            cwd: point.cwd,
          },
          { sessionId: point.sessionId, at: point.at },
        ).then(() => {
          sideChat.needsFork = false;
        });
        return sideChat.forking.then(() => null);
      }

      return null;
    }

    if (parent.agent === "Claude" && "point" in parent)
      return handOver(threadId, sideChat, parent.point);
    if (parent.agent === "Codex" && sideChat.saved !== null) {
      sideChat.handingOver ??= keep(saved.remove(threadId))
        .then((result) => {
          if (result.isErr()) return "side_chat_not_kept" as const;
          sideChat.saved = null;
          sideChat.ranOnCodex = true;
          return null;
        })
        .finally(() => {
          sideChat.handingOver = null;
        });
      return sideChat.handingOver;
    }

    sideChat.ranOnCodex = true;
    return null;
  };

  const beforeSettings = (
    threadId: string,
    requested: string | undefined,
    effort?: string | undefined,
    checkedReservation = false,
  ): Refusal | "pass" | null | Promise<Refusal | "pass" | null> => {
    const sideChat = current(threadId);
    if (
      sideChat === undefined &&
      !checkedReservation &&
      saved.reservations().length > 0
    )
      return reservationRefusal(threadId).then(
        (refusal) =>
          refusal ?? beforeSettings(threadId, requested, effort, true),
      );
    // Picking Claude would make a thread that might be a side chat a Claude thread, which no longer reads as unknown.
    if (
      sideChat === undefined &&
      !saved.usable &&
      !isClaudeThread(threadId) &&
      isClaudeModel(requested)
    ) {
      return "side_chat_state_unknown";
    }

    if (sideChat === undefined) return null;
    startRestore(sideChat);
    if (sideChat.initializing !== null)
      return sideChat.initializing.then(() =>
        beforeSettings(threadId, requested, effort, checkedReservation),
      );
    if (sideChat.handingOver !== null)
      return sideChat.handingOver.then(
        (refusal) =>
          refusal ??
          beforeSettings(threadId, requested, effort, checkedReservation),
      );
    if (sideChat.stopped) return "side_chat_stopped";
    const fixed = fixedBackend(sideChat, threadId, requested);
    if (fixed !== null) return fixed === "allow" ? null : fixed;
    if (requested === undefined && effort === undefined) return null;
    if (requested === undefined) {
      sideChat.effort = effort;
      return persistChoice(sideChat);
    }

    if (
      sideChat.parent.agent === "Cursor" &&
      (isClaudeModel(requested) || isCursorModel(requested))
    )
      return "backend_change";
    const claude = isClaudeModel(requested);
    if (sideChat.ranOnCodex)
      return claude || isCursorModel(requested)
        ? "side_chat_model_fixed"
        : null;
    if (
      sideChat.parent.agent === "Codex" &&
      isCursorModel(requested) &&
      "unread" in sideChat.parent
    )
      return "side_chat_main_unread";
    if (movesAway(sideChat.parent, claude) && "unread" in sideChat.parent) {
      return "side_chat_main_unread";
    }

    if (
      sideChat.parent.agent === "Codex" &&
      ((isCursorModel(sideChat.choice) && !isCursorModel(requested)) ||
        (isClaudeModel(sideChat.choice) && isCursorModel(requested)))
    )
      dropFork(threadId);

    // A model picked before the first message only marks the choice, so picking the other agent again leaves the side chat as it was.
    sideChat.choice = requested;
    if (effort !== undefined) sideChat.effort = effort;
    const parentAgent = sideChat.parent.agent;
    const saving = persistChoice(sideChat);
    if (saving !== null) return saving.then((refusal) => refusal ?? finish());
    return finish();

    function finish() {
      if (claude || !isClaudeThread(threadId)) return null;
      // A Codex main thread's side chat taken up by Claude before its first message goes back to the server's thread.
      if (parentAgent === "Codex") dropFork(threadId);
      return "pass" as const;
    }
  };

  const fixedBackend = (
    sideChat: SideChat,
    threadId: string,
    requested: string | undefined,
  ): Refusal | "allow" | null => {
    if (sideChat.parent.agent !== "Codex") return null;
    const run = savedRun(threadId);
    if (run === undefined) return null;
    const choice = requested ?? run.model;
    return isCursorModel(run.model) === isCursorModel(choice) &&
      isClaudeModel(run.model) === isClaudeModel(choice)
      ? "allow"
      : "side_chat_model_fixed";
  };

  const persistChoice = (
    sideChat: SideChat,
  ): Promise<Refusal | null> | null => {
    const before = sideChat.saved;
    if (before === null) return null;
    if ("parent" in before && before.parent === "Codex") {
      const next = {
        ...before,
        choice: sideChat.choice ?? null,
        effort: sideChat.effort ?? null,
      };
      if (next.choice === before.choice && next.effort === before.effort)
        return null;
      sideChat.saved = next;
      return keep(saved.save(next)).then((result) => {
        if (result.isOk()) return null;
        sideChat.stopped = true;
        return "side_chat_not_kept";
      });
    }

    if (before.choice !== (sideChat.choice ?? null)) {
      sideChat.saved = { ...before, choice: sideChat.choice ?? null };
      void keep(saved.save(sideChat.saved));
    }

    return null;
  };

  const isStopped = (threadId: string) =>
    sideChats.get(threadId)?.stopped === true;

  const startRestore = (sideChat: SideChat) => {
    if (sideChat.restore === null) return;
    const restore = sideChat.restore;
    sideChat.restore = null;
    sideChat.initializing = restore();
  };

  const beforeResume = (
    threadId: string,
    requested: string | undefined,
    effort: string | undefined,
  ): Promise<Refusal | null> | null => {
    const sideChat = sideChats.get(threadId);
    if (sideChat === undefined) return null;
    startRestore(sideChat);
    const ready = sideChat.initializing;
    return Promise.resolve(ready).then(async () => {
      const currentSide = sideChats.get(threadId);
      if (currentSide?.stopped) return "side_chat_stopped";
      if (currentSide === undefined || requested === undefined) return null;
      const selected = await beforeSettings(threadId, requested, effort);
      return selected === "pass" ? null : selected;
    });
  };

  const reservationRefusal = async (
    threadId: string,
  ): Promise<Refusal | null> => {
    if (readThread === undefined) return "side_chat_state_unknown";
    const read = await readThread(threadId);
    if (read.isErr() || !isObject(read.value) || !isObject(read.value.thread))
      return "side_chat_state_unknown";
    const thread = read.value.thread;
    if (
      thread.id !== threadId ||
      !("attachedToThreadId" in thread) ||
      !("forkedFromId" in thread) ||
      !(
        thread.attachedToThreadId === null ||
        typeof thread.attachedToThreadId === "string"
      ) ||
      !(thread.forkedFromId === null || typeof thread.forkedFromId === "string")
    )
      return "side_chat_state_unknown";
    for (const record of saved.reservations()) {
      if (!("parent" in record)) return "side_chat_state_unknown";
      if (
        thread.attachedToThreadId === record.point.threadId ||
        thread.forkedFromId === record.point.threadId
      )
        return "side_chat_state_unknown";
    }

    return null;
  };

  // The Codex model a Claude side chat was switched to before its first message, which the server's answers then report.
  const codexChoiceOf = (threadId: string): string | undefined => {
    const choice = current(threadId)?.choice;
    return choice !== undefined &&
      !isClaudeModel(choice) &&
      !isCursorModel(choice)
      ? choice
      : undefined;
  };

  const cursorChoiceOf = (threadId: string): string | undefined => {
    const sideChat = current(threadId);
    if (sideChat?.restore != null && claudeBegun(threadId)) return undefined;
    return sideChat?.parent.agent === "Codex" &&
      !sideChat.ranOnCodex &&
      isCursorModel(sideChat.choice)
      ? sideChat.choice
      : undefined;
  };

  const bridgeChoiceOf = (threadId: string): string | undefined => {
    const sideChat = current(threadId);
    if (claudeBegun(threadId)) return undefined;
    return sideChat?.parent.agent === "Codex" &&
      !sideChat.ranOnCodex &&
      (isCursorModel(sideChat.choice) || isClaudeModel(sideChat.choice))
      ? sideChat.choice
      : undefined;
  };

  const cursorEffortOf = (threadId: string) =>
    claudeBegun(threadId) ? undefined : sideChats.get(threadId)?.effort;

  const showsCodex = (threadId: string) =>
    codexChoiceOf(threadId) !== undefined;

  const current = (threadId: string) => {
    const sideChat = sideChats.get(threadId);
    if (sideChat === undefined || sideChat.stopped) return sideChat;
    if (sideChat.restore !== null || sideChat.initializing !== null)
      return sideChat;
    if (sideChat.parent.agent === "Codex" && sideChat.saved !== null)
      return sideChat;
    if (!claudeBegun(threadId)) return sideChat;
    sideChats.delete(threadId);
    if (sideChat.saved !== null) void keep(saved.remove(threadId));
    return undefined;
  };

  const confirmCursorStarted = async (threadId: string) => {
    const sideChat = sideChats.get(threadId);
    if (sideChat === undefined || sideChat.parent.agent !== "Codex")
      return true;
    if (sideChat.saved !== null) {
      const record = sideChat.saved;
      if (!("parent" in record) || record.parent !== "Codex") return false;
      const written = await keep(saved.save({ ...record, started: true }));
      if (written.isErr()) return false;
    }

    sideChats.delete(threadId);
    return true;
  };

  const runsOnClaude = (threadId: string, model: string | undefined) =>
    // A turn naming no model runs where the side chat runs now.
    model === undefined ? isClaudeThread(threadId) : isClaudeModel(model);

  const handOver = async (
    threadId: string,
    sideChat: SideChat,
    point: ForkPoint,
  ) => {
    const brief = await briefOf(threadId, point);
    if (brief.isErr()) return "side_chat_not_briefed" as const;
    if (brief.value !== null) {
      // Saved before the brief is written, so a restart in the middle finds a hand-over of unknown outcome rather than one that may be written twice.
      if (!(await setStopped(sideChat, true))) {
        return "side_chat_not_briefed" as const;
      }

      const injected = await inject(threadId, [brief.value]);
      if (injected.isErr()) {
        // A failure that wrote nothing leaves the side chat as it was, so the message can be sent again; one whose outcome is unknown may have written the brief, so the side chat takes no more messages rather than risk a second copy or none.
        if (injected.error._tag !== "ServerRequestUnanswered") {
          await setStopped(sideChat, false);
          return "side_chat_not_briefed" as const;
        }

        sideChat.stopped = true;
        return "side_chat_stopped" as const;
      }
    }

    sideChat.ranOnCodex = true;
    if (sideChat.saved !== null) void keep(saved.remove(threadId));
    dropFork(threadId);
    return null;
  };

  const handOverCursor = async (
    threadId: string,
    sideChat: SideChat,
    point: CursorSideChatPoint,
  ) => {
    if (cursorHistory === undefined) return "side_chat_not_briefed" as const;
    const answers = await cursorHistory.answers(point);
    if (answers.isErr()) return "side_chat_not_briefed" as const;
    if (sideChat.stopped) return "side_chat_stopped" as const;
    const brief = cursorSideChatBrief(answers.value, point.model);
    if (brief !== null) {
      if (!(await setStopped(sideChat, true)))
        return "side_chat_not_briefed" as const;
      if (sideChat.stopped) return "side_chat_stopped" as const;
      const injected = await inject(threadId, [brief]);
      if (injected.isErr()) {
        if (injected.error._tag !== "ServerRequestUnanswered") {
          await setStopped(sideChat, false);
          return "side_chat_not_briefed" as const;
        }

        sideChat.stopped = true;
        return "side_chat_stopped" as const;
      }
    }

    if (sideChat.stopped) return "side_chat_stopped" as const;
    sideChat.ranOnCodex = true;
    if (sideChat.saved !== null) void keep(saved.remove(threadId));
    return null;
  };

  const setStopped = async (sideChat: SideChat, stopped: boolean) => {
    const before = sideChat.saved;
    if (before === null) return true;
    sideChat.saved = { ...before, stopped };
    const result = await keep(saved.save(sideChat.saved));
    if (result.isOk()) return true;
    // The store follows a change even when its write fails, so the earlier state is saved again rather than left to a later write.
    sideChat.saved = before;
    void keep(saved.save(before));
    return false;
  };

  const keep = async (saving: ReturnType<SideChatStore["save"]>) => {
    const result = await saving;
    if (result.isErr()) {
      log({
        event: "side_chat_not_saved",
        error: result.error.reason,
      });
    }

    return result;
  };

  const briefOf = async (threadId: string, point: ForkPoint) => {
    if (point === null) return Result.ok(null);
    const read = await readSession(point.sessionId);
    return read
      .andThen((messages) => recordUntil(messages, point.at))
      .map((messages) =>
        sideChatBrief(
          buildHistory(messages, { threadId, cwd: point.cwd }),
          point.model,
        ),
      );
  };

  restore();

  return {
    pointOf,
    cursorPointOf: (threadId: string) => cursorHistory?.capture(threadId),
    referenceOf,
    digestReference,
    remember,
    ready: (threadId: string) => sideChats.get(threadId)?.initializing ?? null,
    keeps,
    reserveCursor,
    reserveCodex,
    releaseReservation,
    release,
    beforeTurn,
    beforeSettings,
    beforeResume,
    isStopped,
    has: (threadId: string) => sideChats.has(threadId),
    codexChoiceOf,
    cursorChoiceOf,
    bridgeChoiceOf,
    cursorEffortOf,
    confirmCursorStarted,
    showsCodex,
  };
};

const movesAway = (parent: Parent, claude: boolean) =>
  claude !== (parent.agent === "Claude");

const digestReference = (reference: string | null) =>
  createHash("sha256").update(JSON.stringify(reference)).digest("hex");

const claudeHasReference = (
  messages: readonly unknown[],
  digest: string | null,
) => {
  if (digest === null) return false;
  const texts = messages.flatMap((entry): string[] => {
    if (!isObject(entry) || entry.type !== "user" || !isObject(entry.message))
      return [];
    const content = entry.message.content;
    if (typeof content === "string") return [content];
    return Array.isArray(content)
      ? content.flatMap((part: unknown) =>
          isObject(part) &&
          part.type === "text" &&
          typeof part.text === "string"
            ? [part.text]
            : [],
        )
      : [];
  });
  return digest === digestReference(null)
    ? texts.length > 0
    : texts.some((text) => digestReference(text) === digest);
};

const matchesThread = (
  thread: Record<string, unknown> | undefined,
  threadId: string,
  parentId: string,
) =>
  thread?.id === threadId &&
  thread.attachedToThreadId === parentId &&
  thread.forkedFromId === parentId;

const savedOf = (
  threadId: string,
  parent: Parent,
  instructions: string | null,
  choice: string | undefined,
  claude: Thread | null,
  effort: string | undefined,
): SavedSideChat | null => {
  if (parent.agent === "Cursor")
    return {
      threadId,
      parent: "Cursor",
      point: parent.point,
      instructions,
      choice: choice ?? null,
      stopped: false,
    };
  if (
    parent.agent === "Codex" &&
    "point" in parent &&
    parent.point !== undefined
  )
    return {
      threadId,
      parent: "Codex",
      point: parent.point,
      instructions,
      choice: choice ?? null,
      effort: effort ?? null,
      stopped: false,
    };
  if (parent.agent !== "Claude") return null;
  return {
    threadId,
    claude,
    point: "unread" in parent ? "unread" : parent.point,
    instructions,
    choice: choice ?? null,
    stopped: false,
  };
};

// The app reads this many of a main thread's newest turns for a cloud side chat.
const NEWEST = { limit: 50, sortDirection: "desc" } as const;

const OLDEST = { limit: 1, sortDirection: "asc" } as const;
