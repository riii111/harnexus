import type { Run, SDKAgent, SDKMessage, TokenUsage } from "@cursor/sdk";
import { Result } from "better-result";

import {
  cancelCursor,
  closeCursor,
  type createCursorAgents,
  nextCursorMessage,
  sendCursor,
  waitCursor,
} from "../../../infra/cursor/agent.boundary.ts";
import {
  cursorModels,
  selectCursorModel,
} from "../../../infra/cursor/models.ts";
import {
  cursorCall,
  validateCursorModels,
} from "../../../infra/cursor/sdk.boundary.ts";
import type { cursorSession } from "../../../infra/cursor/session.ts";
import type { ThreadStore } from "../../../infra/thread-store.ts";
import { ABORTED, waitForAbort } from "../../../lib/wait-for-abort.ts";
import { readSkills } from "../skills/skill-attachments.ts";
import type { RunningTurn, TurnRuntime } from "../turn/turn-runtime.ts";
import {
  finishTextDelta,
  renderNotice,
  renderTextDelta,
  renderToolProgress,
} from "../turn/turn.view.ts";

type CursorTag = "CursorFailed";
type Live = {
  turnId: string;
  abort: AbortController;
  run: Run | null;
  cancelStarted: boolean;
};

type Deps = {
  session: ReturnType<typeof cursorSession>;
  agents: ReturnType<typeof createCursorAgents>;
  store: ThreadStore;
  ownsThread?: (threadId: string) => Promise<boolean>;
  send: (message: object) => void;
  now?: () => number;
};

export const createCursorRuntime = <Tag extends string>(
  inner: TurnRuntime<Tag>,
  {
    session,
    agents,
    store,
    send,
    ownsThread = async () => true,
    now = Date.now,
  }: Deps,
): TurnRuntime<Tag | CursorTag> => {
  type Turn = RunningTurn<Tag | CursorTag>;
  const live = new Map<string, Live>();
  const totals = new Map<string, TokenUsage>();
  const isCursor = (turn: Turn) =>
    turn.model.startsWith("cursor-") || turn.record.cursor !== undefined;
  const stop = (held: Live) => {
    held.abort.abort();
    if (held.run !== null && !held.cancelStarted) {
      held.cancelStarted = true;
      void cancelCursor(held.run);
    }
  };

  const fail = (turn: Turn, message: string) =>
    turn.fail({ _tag: "CursorFailed", message });
  const run = async (turn: Turn) => {
    if (!isCursor(turn)) return inner.run(turn as RunningTurn<Tag>);
    const held: Live = {
      turnId: turn.turnId,
      abort: new AbortController(),
      run: null,
      cancelStarted: false,
    };
    live.set(turn.threadId, held);
    let agent: SDKAgent | null = null;
    try {
      if (
        turn.compaction ||
        turn.input.images.length ||
        turn.input.tabCandidates.length
      ) {
        fail(turn, "Cursor currently accepts text input only.");
        return;
      }

      if (turn.state().interrupting) stop(held);
      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      if (!(await ownsThread(turn.threadId))) {
        fail(turn, "The thread's conversation ownership cannot be confirmed.");
        return;
      }

      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const context = await session.withSession(async (value) =>
        Result.ok(value),
      );
      if (context.isErr()) {
        fail(turn, "Cursor login is unavailable or has changed.");
        return;
      }

      const { api, options, identity } = context.value;
      const prior = turn.record.cursor;
      if (
        prior &&
        (prior.loginId !== identity.loginId ||
          prior.userId !== identity.userId ||
          prior.teamId !== identity.teamId)
      ) {
        fail(
          turn,
          "This Cursor conversation belongs to a different login or team.",
        );
        return;
      }

      const listed = await cursorCall(() => api.Cursor.models.list(options));
      const catalog = listed.isOk()
        ? validateCursorModels(listed.value)
        : listed;
      if (catalog.isErr()) {
        fail(turn, "Cursor models are unavailable.");
        return;
      }

      const entry = cursorModels(catalog.value).find(
        (model) => model.id === turn.model,
      );
      const effort =
        turn.input.effort === "medium" && entry?.efforts.length === 0
          ? undefined
          : (turn.input.effort ?? undefined);
      const selected = selectCursorModel(catalog.value, turn.model, effort);
      if (selected.selection === null) {
        fail(turn, "The selected Cursor model or effort is unavailable.");
        return;
      }

      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const mode = turn.input.permissionMode === "plan" ? "plan" : "agent";
      const opened = await agents.open({
        credentials: options,
        model: selected.selection,
        cwd: turn.record.worktree,
        mode,
        agentId: prior?.agentId ?? null,
      });
      if (opened.isErr()) {
        fail(turn, "The Cursor conversation could not be opened.");
        return;
      }

      agent = opened.value;
      if (!agent.agentId || agent.agentId.startsWith("bc-")) {
        fail(turn, "Cursor returned an invalid local conversation identifier.");
        return;
      }

      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const bound = await store.bindCursor(
        turn.threadId,
        { agentId: agent.agentId, ...identity },
        held.abort.signal,
      );
      if (bound.isErr()) {
        if (held.abort.signal.aborted)
          turn.finish({ status: "interrupted" }, null);
        else
          fail(
            turn,
            "The Cursor conversation could not be saved or is already in use.",
          );
        return;
      }

      const skills = await readSkills(turn.input.text);
      const text = [
        turn.input.text,
        ...skills.skills.map((skill) => skill.block),
      ].join("\n\n");
      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const rechecked = await session.withSession(async (value) =>
        Result.ok(value.identity),
      );
      if (
        rechecked.isErr() ||
        rechecked.value.loginId !== identity.loginId ||
        rechecked.value.userId !== identity.userId ||
        rechecked.value.teamId !== identity.teamId
      ) {
        fail(turn, "The Cursor login changed before the message was sent.");
        return;
      }

      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      let deltaText = "";
      let output = "";
      const started = await sendCursor(
        agent,
        text,
        selected.selection,
        mode,
        ({ update }) => {
          if (
            !held.abort.signal.aborted &&
            turn.isOpen() &&
            update.type === "text-delta" &&
            typeof update.text === "string" &&
            update.text !== ""
          ) {
            deltaText += update.text;
            turn.apply(renderTextDelta(turn.state(), update.text, now()));
          }
        },
      );
      if (started.isErr()) {
        turn.markOutcomeUnknown();
        fail(
          turn,
          "The Cursor message may have been sent; check its outcome before continuing.",
        );
        return;
      }

      held.run = started.value;
      if (held.abort.signal.aborted) stop(held);
      const waiting = waitCursor(held.run);
      let thinking = false;
      let usage: TokenUsage | undefined;
      let reportedModel: string | undefined;
      const stream = held.run.stream();
      while (true) {
        const next = await waitForAbort(
          nextCursorMessage(stream),
          held.abort.signal,
        );
        if (next === ABORTED) break;
        if (next.isErr()) {
          turn.markOutcomeUnknown();
          stop(held);
          await waiting;
          fail(
            turn,
            "The Cursor stream ended unexpectedly; check its outcome before continuing.",
          );
          return;
        }

        if (next.value.done) break;
        const message: SDKMessage = next.value.value;
        if (!turn.isOpen()) continue;
        if (
          message.type === "system" &&
          typeof message.model?.id === "string"
        ) {
          reportedModel = message.model.id;
        } else if (message.type === "assistant") {
          const text = message.message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("");
          const phase = message.message.content.some(
            (part) => part.type === "tool_use",
          )
            ? "commentary"
            : "final_answer";
          if (deltaText) {
            if (text.startsWith(deltaText)) {
              const rest = text.slice(deltaText.length);
              if (rest) turn.apply(renderTextDelta(turn.state(), rest, now()));
            }

            turn.apply(finishTextDelta(turn.state(), phase, now()));
            deltaText = "";
            output = text || output;
          } else if (text && text !== output) {
            output = text;
            turn.apply(renderNotice(turn.state(), text, phase, now()));
          }
        } else if (message.type === "thinking" && !thinking) {
          thinking = true;
          turn.apply(
            renderNotice(turn.state(), "Thinking…", "commentary", now()),
          );
        } else if (message.type === "summary") {
          turn.apply(
            renderNotice(
              turn.state(),
              `Context summary: ${message.status}`,
              "commentary",
              now(),
            ),
          );
        } else if (
          message.type === "tool_call" &&
          /^[\w.-]{1,80}$/.test(message.name) &&
          typeof message.call_id === "string" &&
          message.call_id !== "" &&
          (message.status === "running" ||
            message.status === "completed" ||
            message.status === "error")
        ) {
          turn.apply(
            renderToolProgress(
              turn.state(),
              {
                id: message.call_id,
                name: message.name,
                status: message.status,
              },
              now(),
            ),
          );
        } else if (message.type === "usage") usage = message.usage;
      }

      const ended = await waiting;
      if (ended.isErr()) {
        turn.markOutcomeUnknown();
        fail(turn, "The Cursor result is unknown; check it before continuing.");
        return;
      }

      const result = ended.value;
      if (deltaText) {
        turn.apply(finishTextDelta(turn.state(), "final_answer", now()));
        output = output || deltaText;
      }

      if (!output && result.result)
        turn.apply(
          renderNotice(turn.state(), result.result, "final_answer", now()),
        );
      const actual = result.model?.id ?? reportedModel;
      if (
        actual &&
        !["auto", "auto-smart"].includes(selected.selection.id) &&
        actual !== selected.selection.id
      )
        turn.apply(
          renderNotice(
            turn.state(),
            `Cursor reported a different model: ${actual}`,
            "commentary",
            now(),
          ),
        );
      else if (!actual)
        turn.apply(
          renderNotice(
            turn.state(),
            "Cursor did not report the model used.",
            "commentary",
            now(),
          ),
        );
      usage = result.usage ?? usage;
      if (usage) reportUsage(turn, usage, totals, send, now());
      if (result.status === "cancelled")
        turn.finish({ status: "interrupted" }, null);
      else if (result.status === "finished")
        turn.finish({ status: "completed" }, null);
      else fail(turn, "The Cursor run failed.");
    } finally {
      if (live.get(turn.threadId) === held) live.delete(turn.threadId);
      if (agent !== null) await closeCursor(agent);
    }
  };

  return {
    ...inner,
    run,
    steer: (turn, input) =>
      isCursor(turn)
        ? Promise.resolve("steer_not_sent")
        : inner.steer(turn as RunningTurn<Tag>, input),
    interrupt: (turn, repeated) => {
      const held = live.get(turn.threadId);
      if (held?.turnId === turn.turnId) stop(held);
      else if (!isCursor(turn))
        inner.interrupt(turn as RunningTurn<Tag>, repeated);
    },
    closeAll: () => {
      for (const held of live.values()) stop(held);
      void agents.dispose();
      inner.closeAll();
    },
  };
};

const reportUsage = (
  turn: { threadId: string; turnId: string },
  last: TokenUsage,
  totals: Map<string, TokenUsage>,
  send: (message: object) => void,
  now: number,
) => {
  const previous = totals.get(turn.threadId);
  const total: TokenUsage = {
    inputTokens: (previous?.inputTokens ?? 0) + last.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + last.outputTokens,
    cacheReadTokens: (previous?.cacheReadTokens ?? 0) + last.cacheReadTokens,
    cacheWriteTokens: (previous?.cacheWriteTokens ?? 0) + last.cacheWriteTokens,
    totalTokens: (previous?.totalTokens ?? 0) + last.totalTokens,
    reasoningTokens:
      (previous?.reasoningTokens ?? 0) + (last.reasoningTokens ?? 0),
  };
  totals.set(turn.threadId, total);
  const format = (usage: TokenUsage) => ({
    totalTokens: usage.totalTokens,
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cacheReadTokens,
    cacheWriteInputTokens: usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
    reasoningOutputTokens: usage.reasoningTokens ?? 0,
  });
  send({
    method: "thread/tokenUsage/updated",
    params: {
      threadId: turn.threadId,
      turnId: turn.turnId,
      tokenUsage: {
        total: format(total),
        last: format(last),
        modelContextWindow: null,
      },
    },
    emittedAtMs: now,
  });
};
