import type { Run, SteerAckOutcome } from "@cursor/sdk";

import { cancelCursor } from "../../../infra/cursor/agent.boundary.ts";
import { cursorCall } from "../../../infra/cursor/sdk.boundary.ts";
import { ABORTED, waitForAbort } from "../../../lib/wait-for-abort.ts";
import type { Refusal } from "../thread-request.ts";

type Followup = { run: Run } | { text: string };

export const cursorSteering = (
  signal: AbortSignal,
  deadlineMs = 30000,
  onUnconfirmed: () => void = () => {},
) => {
  let current: Run | null = null;
  let accepted = 0;
  let expired = false;
  let unsettled = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new AbortController();
  const runs = new Set<Run>();
  const cancelled = new Set<Run>();
  let pending: Promise<{ text: string; outcome: SteerAckOutcome | null }>[] =
    [];

  const cancel = (run: Run) => {
    if (cancelled.has(run)) return;
    cancelled.add(run);
    void cancelCursor(run);
  };

  const stop = () => {
    expired = true;
    current = null;
    clearTimeout(timer);
    timeout.abort();
    for (const run of runs) cancel(run);
  };

  const setRun = (run: Run) => {
    runs.add(run);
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
    const steer = run.steer;
    const result = cursorCall(() => steer.call(run, text));
    pending.push(
      result.then((value) => {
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
          runs.add(outcome.run);
          if (signal.aborted || expired) cancel(outcome.run);
        }

        if (outcome === null) {
          stop();
          onUnconfirmed();
        }

        return { text, outcome };
      }),
    );
    return null;
  };

  const endRun = () => {
    if (current === null) return;
    runs.delete(current);
    current = null;
    if (unsettled > 0) {
      timer = setTimeout(() => {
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
    const settled = await waitForAbort(
      Promise.all(waiting),
      AbortSignal.any([signal, timeout.signal]),
    );
    if (settled === ABORTED) {
      stop();
      return null;
    }

    const followups: Followup[] = [];
    const seen = new Set<string>();
    for (const { text, outcome } of settled) {
      if (outcome === "complete_delivered") continue;
      if (outcome === "revert_to_followup") followups.push({ text });
      else if (outcome && typeof outcome === "object" && outcome.run) {
        if (!seen.has(outcome.run.id)) followups.push({ run: outcome.run });
        seen.add(outcome.run.id);
      } else {
        stop();
        return null;
      }
    }

    return followups;
  };

  return { setRun, endRun, accept, afterRun, stop };
};
