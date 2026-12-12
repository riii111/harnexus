import { join } from "node:path";

import type { SDKAgent, SDKMessage, TokenUsage } from "@cursor/sdk";
import { Result } from "better-result";

import {
  closeCursor,
  type createCursorAgents,
  nextCursorMessage,
  sendCursor,
  streamCursor,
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
import { readRegularTextFileIfExists } from "../../../lib/fs.boundary.ts";
import { ABORTED, waitForAbort } from "../../../lib/wait-for-abort.ts";
import type { createCodexLink } from "../../link/codex-link.ts";
import { readSkills } from "../skills/skill-attachments.ts";
import { RECOVERY_CONTEXT } from "../turn/recovery.view.ts";
import { createTurnRecords } from "../turn/turn-records.ts";
import type { RunningTurn, TurnRuntime } from "../turn/turn-runtime.ts";
import {
  finishTextDelta,
  renderNotice,
  renderTextDelta,
  renderToolProgress,
} from "../turn/turn.view.ts";
import { cursorApprovals, cursorLinkApproval } from "./approvals.ts";
import type { CursorLogEvent } from "./diagnostics.ts";
import { cursorLink } from "./link.ts";
import { cursorSteering } from "./steering.ts";

type CursorTag = "CursorFailed";
const STEER_UNCONFIRMED =
  "The Cursor additional instruction is unconfirmed; inspect the history before continuing.";
type Live = {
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
};

export const createCursorRuntime = <Tag extends string>(
  inner: TurnRuntime<Tag>,
  {
    session,
    agents,
    store,
    send,
    ownsThread = async () => true,
    permissionMode = "auto",
    links,
    now = Date.now,
    log = () => {},
  }: Deps,
): TurnRuntime<Tag | CursorTag> => {
  type Turn = RunningTurn<Tag | CursorTag>;
  const live = new Map<string, Live>();
  const records = createTurnRecords();
  const totals = new Map<string, TokenUsage>();
  const isCursor = (turn: Turn) =>
    turn.model.startsWith("cursor-") || turn.record.cursor !== undefined;
  const stop = (held: Live) => {
    held.abort.abort();
    held.link?.stopWrites();
    held.steering.stop();
  };

  const fail = (turn: Turn, message: string) => {
    if (turn.recovering)
      log({ event: "cursor_diagnostic", kind: "recovery_unconfirmed" });
    turn.fail({ _tag: "CursorFailed", message });
  };

  const run = async (turn: Turn) => {
    if (!isCursor(turn)) return inner.run(turn as RunningTurn<Tag>);
    const abort = new AbortController();
    const held: Live = {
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
    let agent: SDKAgent | null = null;
    let closeLink: (() => void) | undefined;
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

      if (turn.recovering) {
        log({ event: "cursor_diagnostic", kind: "recovery_started" });
        const available = prior
          ? await agents.ownsAgent(prior.agentId, turn.record.worktree)
          : null;
        if (available === null || available.isErr() || !available.value) {
          turn.markOutcomeUnknown();
          fail(
            turn,
            "Cursor recovery cannot be verified; inspect the previous result before continuing.",
          );
          return;
        }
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
        cwd: turn.record.worktree,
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
              approve: cursorLinkApproval({
                turn: approvalTurn,
                signal: held.abort.signal,
              }),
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
        fail(turn, "The Cursor conversation could not be opened.");
        return;
      }

      agent = opened.value;
      if (
        !agent.agentId ||
        agent.agentId.startsWith("bc-") ||
        (prior && agent.agentId !== prior.agentId)
      ) {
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

      const instructions = await readRegularTextFileIfExists(
        join(turn.record.worktree, "AGENTS.md"),
      );
      if (instructions.isErr()) {
        fail(turn, "The workspace instructions could not be read.");
        return;
      }

      const skills = await readSkills(turn.input.text);
      const text = [
        turn.input.text,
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

      if (turn.recovering) {
        const available = await agents.canResume(
          agent.agentId,
          turn.record.worktree,
        );
        if (available.isErr() || !available.value) {
          turn.markOutcomeUnknown();
          fail(
            turn,
            "Cursor recovery cannot be verified; inspect the previous result before continuing.",
          );
          return;
        }
      }

      if (held.abort.signal.aborted) {
        if (turn.recovering) turn.markOutcomeUnknown();
        turn.finish({ status: "interrupted" }, null);
        return;
      }

      const started = await sendCursor(agent, text, selected.selection, mode);
      if (started.isErr()) {
        turn.markOutcomeUnknown();
        fail(
          turn,
          "The Cursor message may have been sent; check its outcome before continuing.",
        );
        return;
      }

      if (
        started.value.agentId !== agent.agentId ||
        typeof started.value.id !== "string" ||
        started.value.id === ""
      ) {
        stop(held);
        turn.markOutcomeUnknown();
        fail(turn, "The Cursor run could not be matched to this conversation.");
        return;
      }

      held.steering.setRun(started.value);
      if (held.abort.signal.aborted) stop(held);

      const matched =
        typeof started.value.id === "string" && started.value.id !== ""
          ? await agents.hasRun(
              agent.agentId,
              turn.record.worktree,
              started.value.id,
            )
          : null;
      if (matched !== null && matched.isOk() && matched.value)
        records.note(turn.threadId, turn.turnId, started.value.id);
      else if (turn.recovering) {
        stop(held);
        turn.markOutcomeUnknown();
        fail(turn, "The Cursor run could not be matched to its history.");
        return;
      }

      const followupQueue: (
        | { run: typeof started.value }
        | { text: string }
      )[] = [{ run: started.value }];
      const seenRuns = new Set([started.value.id]);
      while (followupQueue.length > 0) {
        const nextRun = followupQueue.shift();
        if (nextRun === undefined) break;
        if (held.abort.signal.aborted && "text" in nextRun) {
          turn.markOutcomeUnknown();
          fail(
            turn,
            "The Cursor result is unknown; check it before continuing.",
          );
          return;
        }

        if ("text" in nextRun && held.link?.hasUnsettledWrite()) {
          turn.markOutcomeUnknown();
          stop(held);
          fail(
            turn,
            "A Cursor thread write is unconfirmed; inspect its outcome before continuing.",
          );
          return;
        }

        const next =
          "run" in nextRun
            ? Result.ok(nextRun.run)
            : await sendCursor(agent, nextRun.text, selected.selection, mode);
        if (next.isErr()) {
          turn.markOutcomeUnknown();
          stop(held);
          fail(
            turn,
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
          turn.markOutcomeUnknown();
          fail(
            turn,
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
        let thinking = false;
        let usage: TokenUsage | undefined;
        let reportedModel: string | undefined;
        let deltaText = "";
        const openedStream = await streamCursor(current);
        if (openedStream.isErr()) {
          turn.markOutcomeUnknown();
          stop(held);
          fail(
            turn,
            held.steering.hasUnconfirmed()
              ? STEER_UNCONFIRMED
              : "The Cursor stream could not be opened; check its outcome before continuing.",
          );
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
            turn.markOutcomeUnknown();
            stop(held);
            fail(
              turn,
              held.steering.hasUnconfirmed()
                ? STEER_UNCONFIRMED
                : "The Cursor stream ended unexpectedly; check its outcome before continuing.",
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
            if (text) {
              deltaText += text;
              turn.apply(renderTextDelta(turn.state(), text, now()));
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
            if (deltaText) {
              turn.apply(finishTextDelta(turn.state(), "commentary", now()));
              deltaText = "";
            }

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
          else if (
            ![
              "system",
              "thinking",
              "summary",
              "user",
              "status",
              "request",
              "task",
            ].includes(message.type)
          )
            log({ event: "cursor_diagnostic", kind: "unknown_stream_item" });
        }

        const ended =
          terminal ?? (await waitForAbort(waiting, held.abort.signal));
        if (ended === ABORTED || ended.isErr()) {
          turn.markOutcomeUnknown();
          fail(
            turn,
            held.steering.hasUnconfirmed()
              ? STEER_UNCONFIRMED
              : "The Cursor result is unknown; check it before continuing.",
          );
          return;
        }

        const result = ended.value;
        const followups = await held.steering.afterRun();
        if (followups === null) {
          turn.markOutcomeUnknown();
          stop(held);
          fail(turn, STEER_UNCONFIRMED);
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
          turn.markOutcomeUnknown();
          stop(held);
          fail(turn, STEER_UNCONFIRMED);
          return;
        }

        if (deltaText) {
          turn.apply(
            finishTextDelta(
              turn.state(),
              followupQueue.length > 0 ? "commentary" : "final_answer",
              now(),
            ),
          );
        }

        if (!deltaText && result.result)
          turn.apply(
            renderNotice(
              turn.state(),
              result.result,
              followupQueue.length > 0 ? "commentary" : "final_answer",
              now(),
            ),
          );
        if (
          reportedModel &&
          !["auto", "auto-smart"].includes(selected.selection.id) &&
          reportedModel !== selected.selection.id
        )
          turn.apply(
            renderNotice(
              turn.state(),
              `Cursor reported a different model: ${reportedModel}`,
              "commentary",
              now(),
            ),
          );
        turn.apply(
          renderNotice(
            turn.state(),
            "The actual model used by Cursor is unknown.",
            "commentary",
            now(),
          ),
        );
        usage = result.usage ?? usage;
        if (usage) reportUsage(turn, usage, totals, send, now());
        if (followupQueue.length > 0) continue;
        if (result.status === "cancelled")
          turn.finish({ status: "interrupted" }, null);
        else if (result.status === "finished")
          turn.finish({ status: "completed" }, null);
        else {
          if (!isKnownTerminalFailure(result.error?.code)) {
            turn.markOutcomeUnknown();
            fail(
              turn,
              "The Cursor result is unknown; check it before continuing.",
            );
          } else {
            fail(turn, "The Cursor run failed.");
          }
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
      if (ended === "deleted") records.forget(threadId);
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
