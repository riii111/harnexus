import { lifecycle } from "../infra/autonomy.boundary.ts";
import { loadStatePath } from "../lib/config.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { callV1, EXIT, exitOf } from "./call-client.ts";
import type { CommandRun } from "./harnexus-command.ts";

export const AUTONOMY_USAGE =
  "  harnexus autonomy start|stop|bind|recover|event|acknowledge|continue|delegate < JSON\n  harnexus autonomy list|status [THREAD]|history [THREAD]\n";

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
  const lookup = op === "status" || op === "history";

  if (
    extra.length ||
    (!lookup && target !== undefined) ||
    !op ||
    ![
      "status",
      "history",
      "list",
      "start",
      "stop",
      "bind",
      "recover",
      "event",
      "acknowledge",
      "continue",
      "delegate",
    ].includes(op)
  )
    return failed("invalid", AUTONOMY_USAGE);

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

  if (
    op === "event" ||
    op === "acknowledge" ||
    op === "continue" ||
    op === "delegate"
  ) {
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

  const result = lifecycle(path.value, op, thread, input);
  return "value" in result
    ? {
        code: EXIT.done,
        stdout: JSON.stringify(result.value) + "\n",
        stderr: "",
      }
    : failed(result.outcome, result.message);
};
