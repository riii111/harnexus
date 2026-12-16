import type { Run, SteerAckOutcome } from "@cursor/sdk";

import { cancelCursor } from "../../../infra/cursor/agent.boundary.ts";
import { cursorCall } from "../../../infra/cursor/sdk.boundary.ts";
import { ABORTED, waitForAbort } from "../../../lib/wait-for-abort.ts";
import type { Refusal } from "../thread-request.ts";
import type { CursorDiagnostic } from "./diagnostics.ts";

type Followup = { run: Run } | { text: string };

export const cursorSteering = (
  signal: AbortSignal,
  deadlineMs = 30000,
  onUnconfirmed: () => void = () => {},
  log: (kind: CursorDiagnostic) => void = () => {},
) => {
  let current: Run | null = null;
  let accepted = 0;
  let expired = false;
  let unconfirmed = false;
  let unsettled = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new AbortController();
  const runs = new Map<string, Run>();
  const cancelled = new Map<string, Promise<unknown>>();
  const completed = new Set<string>();
  const unreported = new Set<object>();
  let pending: Promise<{ text: string; outcome: SteerAckOutcome | null }>[] =
    [];

  const cancel = (run: Run) => {
    const key = runKey(run);
    if (cancelled.has(key) || completed.has(key)) return;
    cancelled.set(key, cancelCursor(run));
  };

  const stop = () => {
    unreported.forEach(() => log("steer_unconfirmed"));
    unreported.clear();
    expired = true;
    current = null;
    clearTimeout(timer);
    timeout.abort();
    for (const run of runs.values()) cancel(run);
  };

  const setRun = (run: Run) => {
    const key = runKey(run);
    if (completed.has(key)) return;
    if (!runs.has(key)) runs.set(key, run);
    current = run;
    if (signal.aborted || expired) cancel(run);
  };

  const accept = (text: string): Refusal | null => {
    const run = current;
    if (run === null || signal.aborted || expired || run.steer === undefined)
      return "steer_not_sent";
    if (accepted >= 62) return "too_many_steers";
    accepted++;
    unsettled++;
    const tracking = {};
    unreported.add(tracking);
    const steer = run.steer;
    const result = cursorCall(() => steer.call(run, text));
    pending.push(
      result.then((value) => {
        const report = unreported.delete(tracking);
        unsettled--;
        if (unsettled === 0) clearTimeout(timer);
        const raw = value.isOk() ? value.value : null;
        const outcome =
          raw === "complete_delivered" || raw === "revert_to_followup"
            ? raw
            : raw &&
                typeof raw === "object" &&
                raw.outcome === "queued" &&
                raw.run &&
                typeof raw.run.id === "string" &&
                raw.run.id !== "" &&
                raw.run.agentId === run.agentId &&
                typeof raw.run.cancel === "function" &&
                typeof raw.run.stream === "function" &&
                typeof raw.run.wait === "function"
              ? raw
              : null;
        if (typeof outcome === "object" && outcome !== null && outcome.run) {
          const key = runKey(outcome.run);
          if (!completed.has(key)) {
            if (!runs.has(key)) runs.set(key, outcome.run);
            if (signal.aborted || expired) cancel(outcome.run);
          }
        }

        if (outcome === null) {
          if (report) log("steer_unconfirmed");
          unconfirmed = true;
          stop();
          onUnconfirmed();
        }

        if (report && outcome !== null && (expired || signal.aborted))
          log("steer_unconfirmed");
        else if (report && outcome !== null) {
          if (outcome === "complete_delivered") log("steer_delivered");
          else if (outcome === "revert_to_followup") log("steer_followup");
          else log("steer_queued");
        }

        return { text, outcome };
      }),
    );
    return null;
  };

  const endRun = () => {
    if (current === null) return;
    const key = runKey(current);
    runs.delete(key);
    completed.add(key);
    current = null;
    if (unsettled > 0) {
      timer = setTimeout(() => {
        unconfirmed = true;
        stop();
        onUnconfirmed();
      }, deadlineMs);
    }
  };

  const afterRun = async (): Promise<Followup[] | null> => {
    endRun();
    const waiting = pending;
    pending = [];
    if (waiting.length === 0) return [];
    const settled =
      unsettled === 0
        ? await Promise.all(waiting)
        : await waitForAbort(
            Promise.all(waiting),
            AbortSignal.any([signal, timeout.signal]),
          );
    if (settled === ABORTED) {
      stop();
      return null;
    }

    const followups: Followup[] = [];
    for (const { text, outcome } of settled) {
      if (outcome === "complete_delivered") continue;
      if (outcome === "revert_to_followup") followups.push({ text });
      else if (outcome && typeof outcome === "object" && outcome.run) {
        followups.push({ run: outcome.run });
      } else {
        stop();
        return null;
      }
    }

    return followups;
  };

  return {
    setRun,
    endRun,
    accept,
    afterRun,
    stop,
    // Resolves once a cancel this steering sent for the run has settled, at once when it sent none.
    cancellation: async (run: Run) => {
      await cancelled.get(runKey(run));
    },
    hasUnconfirmed: () => unconfirmed || unsettled > 0,
    steered: () => accepted > 0,
  };
};

const runKey = (run: Run) => JSON.stringify([run.agentId, run.id]);
