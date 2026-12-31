import { dirname } from "node:path";

import {
  OBSERVER_NAME,
  OBSERVER_PROTOCOL_VERSION,
  observerSource,
} from "../features/link/observer-gateway.ts";
import {
  readObserverBeacon,
  readObserverSetting,
  requestObserver,
  updateObserverSetting,
} from "../infra/observer-inbox.boundary.ts";
import { loadStatePath } from "../lib/config.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { EXIT, exitOf } from "./call-client.ts";
import { OBSERVER_USAGE } from "./command-usage.ts";
import type { CommandRun } from "./harnexus-command.ts";

const PROBE_TIMEOUT_MS = 10_000;
// Longer than the bridge's longest send, including loading the parent again, so the bridge answers first.
const EVENT_TIMEOUT_MS = 6 * 60_000;

const failed = (
  outcome: "invalid" | "tool_error" | "not_sent" | "unknown" | "unsupported",
  message: string,
  extra: object = {},
): CommandRun => ({
  code: EXIT[outcome],
  stdout: `${JSON.stringify({ outcome, message, ...extra })}\n`,
  stderr: `harnexus observer: ${message}\n`,
});

const done = (value: object): CommandRun => ({
  code: EXIT.done,
  stdout: `${JSON.stringify({ outcome: "done", ...value })}\n`,
  stderr: "",
});

const BARE = new Set(["enable", "disable", "status", "probe"]);
const NAMED = new Set([
  "register",
  "unregister",
  "parents",
  "event",
  "progress",
  "reconnect",
  "workers",
]);

// Sets up the observer inbox for this state folder and asks a running bridge through it.
export const runObserver = async (
  argv: readonly string[],
  deps: {
    env: Record<string, string | undefined>;
    readStdin?: () => Promise<string>;
    timeoutMs?: number;
  },
): Promise<CommandRun> => {
  const run = await runObserverCommand(argv, deps);
  if (argv[0] !== "progress" && argv[0] !== "reconnect") return run;
  const answer = parseJson(run.stdout).unwrapOr(null);
  if (isObject(answer) && answer.outcome === "done") {
    if (
      typeof answer.childThreadId === "string" &&
      typeof answer.turnId === "string" &&
      typeof answer.observedAt === "number" &&
      Number.isFinite(answer.observedAt) &&
      ["inProgress", "completed", "failed", "interrupted"].includes(
        String(answer.status),
      ) &&
      (answer.progressToken === null ||
        typeof answer.progressToken === "string") &&
      (argv[0] !== "reconnect" ||
        answer.resumeTrigger === null ||
        answer.resumeTrigger === "resume_interrupted_task")
    )
      return done({
        childThreadId: answer.childThreadId,
        observedAt: answer.observedAt,
        turnId: answer.turnId,
        status: answer.status,
        progressToken: answer.progressToken,
        ...(argv[0] === "reconnect" && { resumeTrigger: answer.resumeTrigger }),
      });
    return progressFailure("tool_error");
  }

  return progressFailure(
    isObject(answer) &&
      (answer.outcome === "rejected" || answer.outcome === "invalid")
      ? answer.outcome
      : "tool_error",
  );
};

const progressFailure = (
  outcome: "rejected" | "invalid" | "tool_error",
): CommandRun => ({
  code: EXIT[outcome],
  stdout: `${JSON.stringify({ outcome })}\n`,
  stderr: `harnexus observer: ${outcome}\n`,
});

const runObserverCommand = async (
  argv: readonly string[],
  deps: {
    env: Record<string, string | undefined>;
    readStdin?: () => Promise<string>;
    timeoutMs?: number;
  },
): Promise<CommandRun> => {
  const [op = "", name, ...extra] = argv;
  if (
    extra.length > 0 ||
    !(BARE.has(op) ? name === undefined : NAMED.has(op) && name !== undefined)
  )
    return failed("invalid", OBSERVER_USAGE.trim());
  if (name !== undefined && !OBSERVER_NAME.safeParse(name).success)
    return failed(
      "invalid",
      "an observer name is 1 to 64 letters, digits, dots, hyphens or underscores",
    );
  const statePath = loadStatePath(deps.env);
  if (statePath.isErr()) return failed("invalid", statePath.error.message);
  const stateDir = dirname(statePath.value);

  if (op === "enable" || op === "disable") {
    const written = await updateObserverSetting(stateDir, (setting) => ({
      ...setting,
      enabled: op === "enable",
    }));
    if (written.isErr()) return failed("tool_error", written.error.message);
    return done({
      enabled: written.value.enabled,
      // A running bridge opens the inbox only at its start, while it refuses requests as soon as the inbox is switched off.
      ...(op === "enable" && {
        message: "quit the app and reopen it with harnexus open-app",
      }),
    });
  }

  if (name !== undefined && (op === "register" || op === "unregister")) {
    const written = await updateObserverSetting(stateDir, (setting) => ({
      ...setting,
      observers: [
        ...setting.observers.filter((known) => known !== name),
        ...(op === "register" ? [name] : []),
      ],
    }));
    if (written.isErr()) return failed("tool_error", written.error.message);
    return done({ ...written.value, sourceThreadId: observerSource(name) });
  }

  const setting = await readObserverSetting(stateDir);
  if (setting.isErr()) return failed("tool_error", setting.error.message);
  const beacon = await readObserverBeacon(stateDir);
  if (beacon.isErr()) return failed("tool_error", beacon.error.message);
  const { enabled, observers } = setting.value;
  const known = { enabled, inbox: beacon.value?.inbox ?? null };
  if (op === "status") return done({ ...known, observers });
  if (!enabled && (op === "progress" || op === "reconnect"))
    return progressFailure("rejected");
  if (!enabled)
    return failed(
      "not_sent",
      "the observer inbox is off; run harnexus observer enable",
      known,
    );

  if (op === "probe") {
    const offered = await ask(
      stateDir,
      { query: "capabilities" },
      deps.timeoutMs ?? PROBE_TIMEOUT_MS,
      known,
    );
    if ("run" in offered) return offered.run;
    if (offered.answer.outcome === "not_sent")
      return failed("not_sent", String(offered.answer.message), known);
    if (
      offered.answer.outcome !== "done" ||
      offered.answer.version !== OBSERVER_PROTOCOL_VERSION ||
      !Array.isArray(offered.answer.operations)
    )
      return failed(
        "unsupported",
        `the bridge does not offer observer protocol ${OBSERVER_PROTOCOL_VERSION}; update harnexus and restart the app`,
        known,
      );
    return done({ ...known, operations: offered.answer.operations });
  }

  if (op === "parents")
    return answered(
      await ask(
        stateDir,
        { observer: name, operation: "parents" },
        deps.timeoutMs ?? PROBE_TIMEOUT_MS,
        known,
      ),
    );

  const event = parseJson((await deps.readStdin?.()) ?? "").unwrapOr(null);
  if (!isObject(event))
    return failed("invalid", "expected one JSON object on stdin");
  const asked = await ask(
    stateDir,
    {
      observer: name,
      operation: op,
      arguments: event,
    },
    deps.timeoutMs ?? EVENT_TIMEOUT_MS,
    known,
  );
  if (
    (op === "progress" || op === "reconnect") &&
    "answer" in asked &&
    asked.answer.outcome === "not_sent"
  )
    return progressFailure("rejected");
  return answered(asked);
};

type Asked = { answer: Record<string, unknown> } | { run: CommandRun };

const ask = async (
  stateDir: string,
  request: object,
  timeoutMs: number,
  known: object,
): Promise<Asked> => {
  const line = await requestObserver(
    stateDir,
    JSON.stringify({ version: OBSERVER_PROTOCOL_VERSION, ...request }),
    timeoutMs,
  );
  if (line.isErr()) {
    const { step, code, taken, message } = line.error;
    // A request no bridge took had no effect, while one taken and not answered in time may have, so only the first may be sent again.
    return {
      run: failed(taken ? "unknown" : "not_sent", message, {
        ...known,
        step,
        code,
      }),
    };
  }

  const answer = parseJson(line.value).unwrapOr(null);
  if (!isObject(answer) || typeof answer.outcome !== "string")
    return {
      run: failed("unknown", "the bridge answered without an outcome", known),
    };
  return { answer };
};

const answered = (asked: Asked): CommandRun => {
  if ("run" in asked) return asked.run;
  const { version: _version, ...answer } = asked.answer;
  return {
    code: exitOf(answer.outcome),
    stdout: `${JSON.stringify(answer)}\n`,
    stderr:
      answer.outcome === "done"
        ? ""
        : `harnexus observer: ${String(answer.outcome)}${typeof answer.message === "string" ? `: ${answer.message}` : ""}\n`,
  };
};
