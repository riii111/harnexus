import { dirname } from "node:path";

import { OBSERVER_PROTOCOL_VERSION } from "../features/link/observer-gateway.ts";
import {
  readObserverBeacon,
  readObserverSetting,
  requestObserver,
  writeObserverSetting,
} from "../infra/observer-inbox.boundary.ts";
import { loadStatePath } from "../lib/config.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { EXIT } from "./call-client.ts";
import type { CommandRun } from "./harnexus-command.ts";

export const OBSERVER_USAGE =
  "  harnexus observer enable|disable|status|probe\n";

const PROBE_TIMEOUT_MS = 10_000;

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

// Switches the observer inbox on or off for this state folder and checks that a command can reach it; no operation here creates or messages a thread.
export const runObserver = async (
  argv: readonly string[],
  deps: {
    env: Record<string, string | undefined>;
    probeTimeoutMs?: number;
  },
): Promise<CommandRun> => {
  const [op, ...extra] = argv;
  if (
    extra.length > 0 ||
    (op !== "enable" && op !== "disable" && op !== "status" && op !== "probe")
  )
    return failed("invalid", OBSERVER_USAGE.trim());
  const statePath = loadStatePath(deps.env);
  if (statePath.isErr()) return failed("invalid", statePath.error.message);
  const stateDir = dirname(statePath.value);

  if (op === "enable" || op === "disable") {
    const written = await writeObserverSetting(stateDir, op === "enable");
    if (written.isErr()) return failed("tool_error", written.error.message);
    return done({
      ...written.value,
      // A running bridge opens the inbox only at its start, while it refuses requests as soon as the inbox is switched off.
      ...(op === "enable" && {
        message: "quit the app and reopen it with harnexus open-app",
      }),
    });
  }

  const setting = await readObserverSetting(stateDir);
  if (setting.isErr()) return failed("tool_error", setting.error.message);
  const beacon = await readObserverBeacon(stateDir);
  if (beacon.isErr()) return failed("tool_error", beacon.error.message);
  const known = { ...setting.value, inbox: beacon.value?.inbox ?? null };
  if (op === "status") return done(known);
  if (!setting.value.enabled)
    return failed(
      "not_sent",
      "the observer inbox is off; run harnexus observer enable",
      known,
    );

  const answer = await requestObserver(
    stateDir,
    JSON.stringify({
      version: OBSERVER_PROTOCOL_VERSION,
      query: "capabilities",
    }),
    deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
  );
  if (answer.isErr()) {
    const { step, code, taken, message } = answer.error;
    return failed(taken ? "unknown" : "not_sent", message, {
      ...known,
      step,
      code,
    });
  }

  const offered = parseJson(answer.value).unwrapOr(null);
  if (!isObject(offered) || typeof offered.outcome !== "string")
    return failed("unknown", "the bridge answered without an outcome", known);
  if (offered.outcome === "not_sent")
    return failed("not_sent", String(offered.message), known);
  if (
    offered.outcome !== "done" ||
    offered.version !== OBSERVER_PROTOCOL_VERSION ||
    !Array.isArray(offered.operations)
  )
    return failed(
      "unsupported",
      `the bridge does not offer observer protocol ${OBSERVER_PROTOCOL_VERSION}; update harnexus and restart the app`,
      known,
    );
  return done({ ...known, operations: offered.operations as unknown[] });
};
