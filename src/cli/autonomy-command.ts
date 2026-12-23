import { isAbsolute } from "node:path";

import { loadStatePath } from "../lib/config.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { readAutonomyRequest } from "./autonomy-request.boundary.ts";
import {
  callV1,
  deskCapabilities,
  EXIT,
  exitOf,
  reviewCapabilities,
} from "./call-client.ts";
import type { CommandRun } from "./harnexus-command.ts";

export const AUTONOMY_USAGE =
  "  harnexus autonomy start|stop|bind|recover|delegate|review-register|review-status|report-write|report-list|desk-register|desk-send|desk-status|desk-get < JSON\n  harnexus autonomy reservation-propose|reservation-cancel|reservation-status|reservation-get|reservation-permission < JSON\n  harnexus autonomy send --request /absolute/file.json\n  harnexus autonomy list|status [THREAD]|history [THREAD]|origin THREAD|review-capabilities|report-capabilities|desk-capabilities\n";

const failed = (outcome: string, message: string): CommandRun => ({
  code: exitOf(outcome),
  stdout: JSON.stringify({ outcome, message }) + "\n",
  stderr: "harnexus autonomy: " + message + "\n",
});

export const runAutonomy = async (
  argv: readonly string[],
  deps: {
    env: Record<string, string | undefined>;
    readStdin: () => Promise<string>;
  },
): Promise<CommandRun> => {
  const [op, target, ...extra] = argv;
  if (op === "send") {
    if (
      target !== "--request" ||
      extra.length !== 1 ||
      !isAbsolute(extra[0]!) ||
      !extra[0]!.endsWith(".json")
    )
      return failed("invalid", "send requires --request /absolute/file.json");
    const caller = deps.env.CODEX_THREAD_ID?.trim();
    if (!caller) return failed("invalid", "missing CODEX_THREAD_ID");
    const request = readAutonomyRequest(extra[0]!);
    if (request.isErr()) return failed("invalid", request.error.message);
    const input = parseJson(request.value).unwrapOr(null);

    if (
      !isObject(input) ||
      Object.keys(input).some(
        (key) => !["threadId", "prompt", "reviewId", "review"].includes(key),
      ) ||
      typeof input.threadId !== "string" ||
      typeof input.prompt !== "string" ||
      Object.hasOwn(input, "reviewId") !== Object.hasOwn(input, "review")
    )
      return failed("invalid", "invalid send request fields");
    const answer = await callV1(deps.env, {
      threadId: caller,
      tool: "autonomy_send",
      arguments: input,
    });
    return {
      code: exitOf(answer.outcome),
      stdout: JSON.stringify(answer) + "\n",
      stderr:
        answer.outcome === "done"
          ? ""
          : "harnexus autonomy: " + answer.outcome + "\n",
    };
  }

  const lookup = op === "status" || op === "history" || op === "origin";

  if (
    extra.length ||
    (op === "origin" && target === undefined) ||
    (!lookup && target !== undefined) ||
    !op ||
    ![
      "status",
      "history",
      "origin",
      "list",
      "start",
      "stop",
      "bind",
      "recover",
      "delegate",
      "review-register",
      "review-status",
      "report-write",
      "report-list",
      "report-capabilities",
      "review-capabilities",
      "desk-register",
      "desk-send",
      "desk-status",
      "desk-get",
      "desk-capabilities",
      "reservation-propose",
      "reservation-cancel",
      "reservation-status",
      "reservation-get",
      "reservation-permission",
    ].includes(op)
  )
    return failed("invalid", AUTONOMY_USAGE);

  if (op === "report-capabilities")
    return { code: EXIT.done, stdout: '{"reportProtocol":1}\n', stderr: "" };

  if (op === "desk-capabilities") {
    const answer = await deskCapabilities(deps.env);
    return "deskProtocol" in answer
      ? { code: EXIT.done, stdout: JSON.stringify(answer) + "\n", stderr: "" }
      : failed(answer.outcome, answer.message ?? "capability query failed");
  }

  if (op === "review-capabilities") {
    const answer = await reviewCapabilities(deps.env);
    return "reviewProtocol" in answer
      ? { code: EXIT.done, stdout: JSON.stringify(answer) + "\n", stderr: "" }
      : failed(answer.outcome, answer.message ?? "capability query failed");
  }

  const caller = deps.env.CODEX_THREAD_ID?.trim() || undefined;
  const input =
    lookup || op === "list"
      ? {}
      : parseJson(await deps.readStdin()).unwrapOr(null);
  if (!isObject(input))
    return failed("invalid", "expected one JSON object on stdin");

  const thread =
    target ??
    caller ??
    ((op === "review-status" ||
      op === "report-list" ||
      op === "desk-status" ||
      op === "desk-send" ||
      op === "desk-get") &&
    typeof input.parentThreadId === "string"
      ? input.parentThreadId
      : "");
  if (op !== "list" && !op.startsWith("reservation-") && thread.trim() === "")
    return failed("invalid", "missing CODEX_THREAD_ID or query target");

  if (op === "delegate" || op === "desk-send") {
    const answer = await callV1(deps.env, {
      threadId: thread,
      tool: op === "desk-send" ? "autonomy_desk" : "autonomy_" + op,
      arguments: input,
    });
    return {
      code: exitOf(answer.outcome),
      stdout: JSON.stringify(answer) + "\n",
      stderr:
        answer.outcome === "done"
          ? ""
          : "harnexus autonomy: " + answer.outcome + "\n",
    };
  }

  const path = loadStatePath(deps.env);
  if (path.isErr())
    return op === "reservation-permission"
      ? { code: EXIT.done, stdout: '{"decision":"unknown"}\n', stderr: "" }
      : failed("invalid", path.error.message);

  const { lifecycle, origin } = await import("../infra/autonomy.boundary.ts");
  const result =
    op === "origin"
      ? origin(path.value, thread)
      : lifecycle(path.value, op, thread, input);
  if (op === "reservation-permission" && !("value" in result))
    return { code: EXIT.done, stdout: '{"decision":"unknown"}\n', stderr: "" };
  return "value" in result
    ? {
        code: EXIT.done,
        stdout: JSON.stringify(result.value) + "\n",
        stderr: "",
      }
    : failed(result.outcome, result.message);
};
