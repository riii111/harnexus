import { join } from "node:path";

import type {
  LocalAgentRunStatus,
  Run,
  SDKAgent,
  TokenUsage,
} from "@cursor/sdk";
import { Result } from "better-result";

import {
  closeCursor,
  type CursorRunState,
  type createCursorAgents,
  nextCursorMessage,
  sendCursor,
  streamCursor,
  waitCursor,
} from "../../../infra/cursor/agent.boundary.ts";
import { sameCursorIdentity } from "../../../infra/cursor/identity.ts";
import {
  cursorModels,
  selectCursorModel,
} from "../../../infra/cursor/models.ts";
import {
  type CursorErrorDetail,
  validateCursorModels,
} from "../../../infra/cursor/sdk.boundary.ts";
import type { cursorSession } from "../../../infra/cursor/session.ts";
import type { ThreadStore } from "../../../infra/thread-store.ts";
import { errorCode } from "../../../lib/error-code.ts";
import { readRegularTextFileIfExists } from "../../../lib/fs.boundary.ts";
import { ABORTED, waitForAbort } from "../../../lib/wait-for-abort.ts";
import type { createCodexLink } from "../../link/codex-link.ts";
import { isCursorModel } from "../model-target.ts";
import { readSkills } from "../skills/skill-attachments.ts";
import type { SideChatContext } from "../thread-values.ts";
import { RECOVERY_CONTEXT } from "../turn/recovery.view.ts";
import { createTurnRecords } from "../turn/turn-records.ts";
import type { RunningTurn, TurnRuntime } from "../turn/turn-runtime.ts";
import { cursorApprovals } from "./approvals.ts";
import type {
  CursorLogEvent,
  CursorOutcome,
  CursorStage,
} from "./diagnostics.ts";
import { cursorLink } from "./link.ts";
import { createRunDisplay } from "./run-display.ts";
import { cursorSteering } from "./steering.ts";

type CursorTag = "CursorFailed";
const STEER_UNCONFIRMED =
  "The Cursor additional instruction is unconfirmed; inspect the history before continuing.";
const NOT_STARTED =
  "Cursor accepted the message but the run never started, so nothing ran; it can be sent again.";
const STILL_QUEUED =
  "Cursor accepted the message but the run was still waiting to start; check its outcome before sending it again.";
const STAGES: CursorStage[] = [
  "preparing",
  "model_selected",
  "sent",
  "started",
  "result_received",
];
type ActiveCursorTurn = {
  turnId: string;
  abort: AbortController;
  steering: ReturnType<typeof cursorSteering>;
  pendingApprovals: number;
  link: ReturnType<typeof cursorLink>["turnLink"] | null;
};

type Deps = {
  session: ReturnType<typeof cursorSession>;
  agents: ReturnType<typeof createCursorAgents>;
  store: ThreadStore;
  sideChatOf?: (threadId: string) => SideChatContext | null;
  confirmSideChat?: (threadId: string) => Promise<boolean>;
  ownsThread?: (threadId: string) => Promise<boolean>;
  permissionMode?: "default" | "auto";
  links?: {
    open: (threadId: string) => {
      link: ReturnType<typeof createCodexLink>;
      close: () => void;
    };
    call: (line: string) => Promise<string>;
  };
  send: (message: object) => void;
  now?: () => number;
  log?: (event: CursorLogEvent) => void;
  inspectTimeoutMs?: number;
};

export const createCursorRuntime = <Tag extends string>(
  inner: TurnRuntime<Tag>,
  {
    session,
    agents,
    store,
    sideChatOf = () => null,
    confirmSideChat = async () => true,
    send,
    ownsThread = async () => true,
    permissionMode = "auto",
    links,
    now = Date.now,
    log = () => {},
    inspectTimeoutMs = 5000,
  }: Deps,
): TurnRuntime<Tag | CursorTag> => {
  type Turn = RunningTurn<Tag | CursorTag>;
  const live = new Map<string, ActiveCursorTurn>();
  const records = createTurnRecords();
  const totals = new Map<string, TokenUsage>();
  const isCursor = (turn: Turn) =>
    isCursorModel(turn.model) || turn.record.cursor !== undefined;
  const stop = (held: ActiveCursorTurn) => {
    held.abort.abort();
    held.link?.stopWrites();
    held.steering.stop();
  };

  const run = async (turn: Turn) => {
    if (!isCursor(turn)) return inner.run(turn as RunningTurn<Tag>);
    const abort = new AbortController();
    const held: ActiveCursorTurn = {
      turnId: turn.turnId,
      abort,
      steering: cursorSteering(
        abort.signal,
        30000,
        () => stop(held),
        (kind) => log({ event: "cursor_diagnostic", kind }),
      ),
      pendingApprovals: 0,
      link: null,
    };
    live.set(turn.threadId, held);
    let stage: CursorStage = "preparing";
    let streamed = false;
    let unknown = false;
    const reach = (next: Exclude<CursorStage, "preparing">) => {
      if (STAGES.indexOf(next) <= STAGES.indexOf(stage)) return;
      stage = next;
      log({ event: "cursor_turn", step: next });
    };

    const markUnknown = () => {
      unknown = true;
      turn.markOutcomeUnknown();
    };

    const fail = (
      message: string,
      {
        error = null,
        code = null,
        state = null,
        outcome = unknown ? "unknown" : "failed",
      }: {
        error?: CursorErrorDetail | null | undefined;
        code?: string | null;
        state?: CursorRunState | null;
        outcome?: CursorOutcome;
      } = {},
    ) => {
      if (turn.recovering)
        log({ event: "cursor_diagnostic", kind: "recovery_unconfirmed" });
      const reported = code ?? error?.code ?? state?.code ?? null;
      log({
        event: "cursor_turn",
        step: "failed",
        stage,
        outcome,
        runStatus: state?.status ?? null,
        error: error?.name ?? null,
        code: reported,
        httpStatus: error?.status ?? null,
      });
      turn.fail({
        _tag: "CursorFailed",
        message:
          reported === null
            ? message
            : `${message} Cursor reported ${reported}.`,
      });
    };

    let agent: SDKAgent | null = null;
    let closeLink: (() => void) | undefined;
    try {
      if (
        turn.compaction ||
        turn.input.images.length ||
        turn.input.tabCandidates.length
      ) {
        fail("Cursor currently accepts text input only.");
        return;
      }

      if (turn.state().interrupting) stop(held);
      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      if (!(await ownsThread(turn.threadId))) {
        fail("The thread's conversation ownership cannot be confirmed.");
        return;
      }

      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const context = await session.forTurn(agents.preloadModules);
      if (context.isErr()) {
        fail("Cursor login is unavailable or has changed.", {
          error: context.error.detail,
        });
        return;
      }

      const { options, identity, catalog: listed } = context.value;
      const prior = turn.record.cursor;
      if (prior && !sameCursorIdentity(prior, identity)) {
        fail("This Cursor conversation belongs to a different login or team.");
        return;
      }

      if (turn.recovering) {
        log({ event: "cursor_diagnostic", kind: "recovery_started" });
        const available = prior
          ? await agents.ownsAgent(prior.agentId, turn.record.worktree)
          : null;
        if (available === null || available.isErr() || !available.value) {
          markUnknown();
          fail(
            "Cursor recovery cannot be verified; inspect the previous result before continuing.",
          );
          return;
        }
      }

      if (listed === null) {
        fail("Cursor models are unavailable.");
        return;
      }

      const catalog = listed.isOk()
        ? validateCursorModels(listed.value)
        : listed;
      if (catalog.isErr()) {
        fail("Cursor models are unavailable.", {
          error: catalog.error.detail,
        });
        return;
      }

      const effort =
        turn.input.effort === "medium" &&
        cursorModels(catalog.value).find((model) => model.id === turn.model)
          ?.efforts.length === 0
          ? undefined
          : (turn.input.effort ?? undefined);
      const selected = selectCursorModel(catalog.value, turn.model, effort);
      if (selected.selection === null) {
        fail("The selected Cursor model or effort is unavailable.");
        return;
      }

      reach("model_selected");

      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const approvalTurn = {
        ...turn,
        ask: async (
          method: string,
          params: Record<string, unknown>,
          signal: AbortSignal,
        ) => {
          held.pendingApprovals++;
          try {
            return await turn.ask(method, params, signal);
          } finally {
            held.pendingApprovals--;
          }
        },
      };
      const approval = cursorApprovals({
        turn: approvalTurn,
        mode: turn.input.permissionMode,
        permissionMode,
        signal: held.abort.signal,
        log: (kind) => log({ event: "cursor_diagnostic", kind }),
      });
      const mode = approval.mode;
      const openedLink = links?.open(turn.threadId);
      closeLink = openedLink?.close;
      const bridgeLink =
        openedLink === undefined || links === undefined
          ? undefined
          : cursorLink({
              threadId: turn.threadId,
              mode: turn.input.permissionMode,
              link: openedLink.link,
              call: links.call,
              isOpen: turn.isOpen,
              turnSignal: held.abort.signal,
            });
      if (bridgeLink !== undefined) {
        held.link = bridgeLink.turnLink;
        turn.useLink(bridgeLink.turnLink);
      }

      const opened = await agents.open({
        credentials: options,
        model: selected.selection,
        cwd: turn.record.worktree,
        mode,
        agentId: prior?.agentId ?? null,
        approval,
        ...(bridgeLink !== undefined && { customTools: bridgeLink.tools }),
      });
      if (opened.isErr()) {
        fail("The Cursor conversation could not be opened.", {
          error: opened.error.detail,
        });
        return;
      }

      agent = opened.value;
      if (
        !agent.agentId ||
        agent.agentId.startsWith("bc-") ||
        (prior && agent.agentId !== prior.agentId)
      ) {
        fail("Cursor returned an invalid local conversation identifier.");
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
            "The Cursor conversation could not be saved or is already in use.",
          );
        return;
      }

      const instructions = await readRegularTextFileIfExists(
        join(turn.record.worktree, "AGENTS.md"),
      );
      if (instructions.isErr()) {
        fail("The workspace instructions could not be read.");
        return;
      }

      const skills = await readSkills(turn.input.text);
      const sideChat = sideChatOf(turn.threadId);
      let reference = sideChat?.reference ?? null;
      if (reference !== null && prior !== undefined) {
        const history = await agents.history(
          prior.agentId,
          turn.record.worktree,
          "runs",
        );
        if (history.isErr()) {
          fail("The Cursor conversation history could not be verified.");
          return;
        }

        if (history.value.length > 0) reference = null;
      }

      const text = [
        turn.input.text,
        ...(sideChat?.instructions == null ? [] : [sideChat.instructions]),
        ...(reference === null ? [] : [reference]),
        ...(turn.recovering
          ? [RECOVERY_CONTEXT.replace("Claude", "Cursor")]
          : []),
        ...(instructions.value === null
          ? []
          : [
              `<workspace_instructions>\n${instructions.value}\n</workspace_instructions>`,
            ]),
        ...skills.skills.map((skill) => skill.block),
      ].join("\n\n");
      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const rechecked = await session.withSession(async (value) =>
        Result.ok(value.identity),
      );
      if (rechecked.isErr() || !sameCursorIdentity(rechecked.value, identity)) {
        fail("The Cursor login changed before the message was sent.");
        return;
      }

      if (held.abort.signal.aborted) {
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      if (turn.recovering) {
        const available = await agents.canResume(
          agent.agentId,
          turn.record.worktree,
        );
        if (available.isErr() || !available.value) {
          markUnknown();
          fail(
            "Cursor recovery cannot be verified; inspect the previous result before continuing.",
          );
          return;
        }
      }

      if (held.abort.signal.aborted) {
        if (turn.recovering) markUnknown();
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const started = await sendCursor(agent, text, selected.selection, mode);
      if (started.isErr()) {
        markUnknown();
        fail(
          "The Cursor message may have been sent; check its outcome before continuing.",
          { error: started.error.detail },
        );
        return;
      }

      reach("sent");

      if (
        started.value.agentId !== agent.agentId ||
        typeof started.value.id !== "string" ||
        started.value.id === ""
      ) {
        stop(held);
        markUnknown();
        fail("The Cursor run could not be matched to this conversation.");
        return;
      }

      held.steering.setRun(started.value);
      if (!(await confirmSideChat(turn.threadId))) {
        stop(held);
        markUnknown();
        fail(
          "The Cursor message was sent but its side chat state could not be saved.",
        );
        return;
      }

      if (held.abort.signal.aborted) stop(held);

      const matched = await agents.hasRun(
        agent.agentId,
        turn.record.worktree,
        started.value.id,
      );
      if (matched.isOk() && matched.value)
        records.note(turn.threadId, turn.turnId, started.value.id);
      else if (turn.recovering) {
        stop(held);
        markUnknown();
        fail("The Cursor run could not be matched to its history.");
        return;
      }

      const firstRun = started.value;
      // Only a plain first run that nothing else touched can be told apart as never started, since a steer, a follow-up or a recovery could have run in its place.
      const inspect = async (current: Run, interrupted: boolean) => {
        if (
          agent === null ||
          interrupted ||
          turn.recovering ||
          current !== firstRun ||
          streamed ||
          followupQueue.length > 0 ||
          held.steering.steered() ||
          held.steering.hasUnconfirmed() ||
          held.link?.hasUnsettledWrite()
        )
          return null;
        stop(held);
        const { agentId } = agent;
        const state = await waitForAbort(
          held.steering
            .cancellation(current)
            .then(() =>
              agents.runState(agentId, turn.record.worktree, current.id),
            ),
          AbortSignal.timeout(inspectTimeoutMs),
        );
        return state !== ABORTED && state.isOk() ? state.value : null;
      };

      // A failed run that the store shows ended without starting ran nothing, so the turn fails plainly and the message can be sent again; otherwise its outcome stays unknown.
      const failRun = async (
        current: Run,
        message: string,
        {
          error = null,
          code = null,
          interrupted = held.abort.signal.aborted,
        }: {
          error?: CursorErrorDetail | null | undefined;
          code?: string | null;
          interrupted?: boolean;
        } = {},
      ) => {
        const state = await inspect(current, interrupted);
        if (state !== null && !state.started && ENDED.has(state.status)) {
          fail(NOT_STARTED, { error, code, state, outcome: "not_started" });
          return;
        }

        markUnknown();
        const queued =
          state !== null && !state.started && state.status === "queued";
        fail(queued ? STILL_QUEUED : message, {
          error,
          code,
          state,
          ...(queued && { outcome: "queued" as const }),
        });
      };

      const followupQueue: (
        | { run: typeof started.value }
        | { text: string }
      )[] = [{ run: started.value }];
      const seenRuns = new Set([started.value.id]);
      while (followupQueue.length > 0) {
        const nextRun = followupQueue.shift();
        if (nextRun === undefined) break;
        if (held.abort.signal.aborted && "text" in nextRun) {
          markUnknown();
          fail("The Cursor result is unknown; check it before continuing.");
          return;
        }

        if ("text" in nextRun && held.link?.hasUnsettledWrite()) {
          markUnknown();
          stop(held);
          fail(
            "A Cursor thread write is unconfirmed; inspect its outcome before continuing.",
          );
          return;
        }

        const next =
          "run" in nextRun
            ? Result.ok(nextRun.run)
            : await sendCursor(agent, nextRun.text, selected.selection, mode);
        if (next.isErr()) {
          markUnknown();
          stop(held);
          fail(
            "The Cursor follow-up may have been sent; check its outcome before continuing.",
          );
          return;
        }

        const current = next.value;
        if (
          current.agentId !== agent.agentId ||
          typeof current.id !== "string" ||
          current.id === "" ||
          ("text" in nextRun && seenRuns.has(current.id))
        ) {
          stop(held);
          markUnknown();
          fail(
            "The Cursor follow-up could not be matched to a new run; inspect the history before continuing.",
          );
          return;
        }

        seenRuns.add(current.id);
        held.steering.setRun(current);
        if (held.abort.signal.aborted) stop(held);
        const waiting = waitCursor(current);
        let terminal: Awaited<ReturnType<typeof waitCursor>> | undefined;
        void waiting.then((result) => {
          terminal = result;
          if (result.isErr()) stop(held);
          else held.steering.endRun();
        });
        const display = createRunDisplay(turn, selected.selection.id, now, log);
        const openedStream = await streamCursor(current);
        if (openedStream.isErr()) {
          if (held.steering.hasUnconfirmed()) {
            markUnknown();
            stop(held);
            fail(STEER_UNCONFIRMED, { error: openedStream.error.detail });
          } else {
            const interrupted = held.abort.signal.aborted;
            stop(held);
            await failRun(
              current,
              "The Cursor stream could not be opened; check its outcome before continuing.",
              { error: openedStream.error.detail, interrupted },
            );
          }

          return;
        }

        const stream = openedStream.value;
        while (true) {
          const next = await waitForAbort(
            nextCursorMessage(stream),
            held.abort.signal,
          );
          if (next === ABORTED) break;
          if (next.isErr()) {
            if (held.steering.hasUnconfirmed()) {
              markUnknown();
              stop(held);
              fail(STEER_UNCONFIRMED, { error: next.error.detail });
            } else {
              const interrupted = held.abort.signal.aborted;
              stop(held);
              await failRun(
                current,
                "The Cursor stream ended unexpectedly; check its outcome before continuing.",
                { error: next.error.detail, interrupted },
              );
            }

            return;
          }

          if (next.value.done) break;
          streamed = true;
          reach("started");
          if (turn.isOpen()) display.show(next.value.value);
        }

        const ended =
          terminal ?? (await waitForAbort(waiting, held.abort.signal));
        if (
          ended === ABORTED ||
          (ended.isErr() && held.steering.hasUnconfirmed())
        ) {
          markUnknown();
          fail(
            held.steering.hasUnconfirmed()
              ? STEER_UNCONFIRMED
              : "The Cursor result is unknown; check it before continuing.",
            {
              error:
                ended !== ABORTED && ended.isErr() ? ended.error.detail : null,
            },
          );
          return;
        }

        if (ended.isErr()) {
          await failRun(
            current,
            "The Cursor result is unknown; check it before continuing.",
            { error: ended.error.detail },
          );
          return;
        }

        reach("result_received");
        const result = ended.value;
        const followups = await held.steering.afterRun();
        if (followups === null) {
          markUnknown();
          stop(held);
          fail(STEER_UNCONFIRMED);
          return;
        }

        if (result.status === "finished" && !held.abort.signal.aborted) {
          for (const followup of followups) {
            if ("run" in followup) {
              if (seenRuns.has(followup.run.id)) continue;
              seenRuns.add(followup.run.id);
            }

            followupQueue.push(followup);
          }
        } else if (followups.length > 0 || followupQueue.length > 0) {
          markUnknown();
          stop(held);
          fail(STEER_UNCONFIRMED);
          return;
        }

        const usage = display.finish(
          result,
          followupQueue.length > 0 ? "commentary" : "final_answer",
        );
        if (usage) reportUsage(turn, usage, totals, send, now());
        if (followupQueue.length > 0) continue;
        if (result.status === "cancelled")
          turn.finish({ status: "interrupted" }, null);
        else if (result.status === "finished")
          turn.finish({ status: "completed" }, null);
        else if (isKnownTerminalFailure(result.error?.code)) {
          fail("The Cursor run failed.", {
            code: errorCode(result.error?.code),
          });
        } else {
          await failRun(
            current,
            "The Cursor result is unknown; check it before continuing.",
            { code: errorCode(result.error?.code) },
          );
        }
      }
    } finally {
      held.abort.abort();
      held.link?.finishTurn();
      closeLink?.();
      if (live.get(turn.threadId) === held) live.delete(turn.threadId);
      if (agent !== null) await closeCursor(agent);
    }
  };

  return {
    ...inner,
    recordOf: (threadId, turnId) =>
      records.recordOf(threadId, turnId) ?? inner.recordOf(threadId, turnId),
    forgetThread: (threadId, ended) => {
      if (ended === "deleted") {
        records.forget(threadId);
        totals.delete(threadId);
      }

      inner.forgetThread(threadId, ended);
    },
    run,
    steer: (turn, input) => {
      if (!isCursor(turn)) return inner.steer(turn as RunningTurn<Tag>, input);
      const held = live.get(turn.threadId);
      if (held === undefined || held.turnId !== turn.turnId)
        return Promise.resolve("no_running_turn");
      if (held.pendingApprovals > 0)
        return Promise.resolve("approvals_not_steerable");
      if (
        input.images.length > 0 ||
        turn.state().interrupting ||
        !turn.isOpen()
      )
        return Promise.resolve("steer_not_sent");
      return Promise.resolve(held.steering.accept(input.text));
    },
    interrupt: (turn, repeated) => {
      const held = live.get(turn.threadId);
      if (held?.turnId === turn.turnId) {
        if (!held.abort.signal.aborted)
          log({ event: "cursor_diagnostic", kind: "stop_requested" });
        stop(held);
      } else if (!isCursor(turn))
        inner.interrupt(turn as RunningTurn<Tag>, repeated);
    },
    closeAll: () => {
      for (const held of live.values()) stop(held);
      void agents.dispose();
      inner.closeAll();
    },
  };
};

const ENDED: ReadonlySet<LocalAgentRunStatus> = new Set([
  "cancelled",
  "error",
  "expired",
]);

const isKnownTerminalFailure = (code: string | undefined) =>
  code === "run_limit_reached" ||
  code === "structured_output_not_json" ||
  code === "structured_output_schema_mismatch";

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
