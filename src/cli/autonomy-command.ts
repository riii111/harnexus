import { loadStatePath } from "../lib/config.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { callV1, EXIT, exitOf } from "./call-client.ts";
import type { CommandRun } from "./harnexus-command.ts";

export const AUTONOMY_USAGE =
  "  harnexus autonomy start|stop|bind|recover|event|continue|delegate|review-register|review-status < JSON\n  harnexus autonomy list|status [THREAD]|history [THREAD]|origin THREAD|review-capabilities\n";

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
      "event",
      "continue",
      "delegate",
      "review-register",
      "review-status",
      "review-capabilities",
    ].includes(op)
  )
    return failed("invalid", AUTONOMY_USAGE);

  if (op === "review-capabilities")
    return { code: EXIT.done, stdout: '{"reviewProtocol":1}\n', stderr: "" };

  const caller = deps.env.CODEX_THREAD_ID;
  const thread = target ?? caller ?? "";
  if (op !== "list" && thread.trim() === "")
    return failed("invalid", "missing CODEX_THREAD_ID or query target");

  const input =
    lookup || op === "list"
      ? {}
      : parseJson(await deps.readStdin()).unwrapOr(null);
  if (!isObject(input))
    return failed("invalid", "expected one JSON object on stdin");

  if (op === "event" || op === "continue" || op === "delegate") {
    const answer = await callV1(deps.env, {
      threadId: thread,
      tool: "autonomy_" + op,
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
  if (path.isErr()) return failed("invalid", path.error.message);

  const { lifecycle, origin } = await import("../infra/autonomy.boundary.ts");
  const result =
    op === "origin"
      ? origin(path.value, thread)
      : lifecycle(path.value, op, thread, input);
  return "value" in result
    ? {
        code: EXIT.done,
        stdout: JSON.stringify(result.value) + "\n",
        stderr: "",
      }
    : failed(result.outcome, result.message);
};
