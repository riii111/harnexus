import { dirname, isAbsolute } from "node:path";

import { z } from "zod";

import {
  OBSERVER_NAME,
  observerSource,
} from "../features/link/observer-gateway.ts";
import { readObserverSetting } from "../infra/observer-inbox.boundary.ts";
import { loadStatePath } from "../lib/config.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { readAutonomyRequest } from "./autonomy-request.boundary.ts";
import { callV1, EXIT, exitOf, reviewCapabilities } from "./call-client.ts";
import type { CommandRun } from "./harnexus-command.ts";

export const AUTONOMY_USAGE =
  "  harnexus autonomy start|stop|bind|recover|delegate|review-register|review-status|report-write|report-list < JSON\n  harnexus autonomy send --request /absolute/file.json\n  harnexus autonomy list|status [THREAD]|history [THREAD]|origin THREAD|review-capabilities|report-capabilities\n";

const failed = (outcome: string, message: string): CommandRun => ({
  code: exitOf(outcome),
  stdout: JSON.stringify({ outcome, message }) + "\n",
  stderr: "harnexus autonomy: " + message + "\n",
});

export const runAutonomy = async (
  argv: readonly string[],
  deps: {
    cwd: string;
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
    ].includes(op)
  )
    return failed("invalid", AUTONOMY_USAGE);

  if (op === "report-capabilities")
    return { code: EXIT.done, stdout: '{"reportProtocol":1}\n', stderr: "" };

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
    ((op === "review-status" || op === "report-list") &&
    typeof input.parentThreadId === "string"
      ? input.parentThreadId
      : "");
  if (op !== "list" && thread.trim() === "")
    return failed("invalid", "missing CODEX_THREAD_ID or query target");

  if (op === "delegate") {
    const answer = await callV1(deps.env, {
      threadId: thread,
      tool: "autonomy_delegate",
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
      : lifecycle(
          path.value,
          op,
          thread,
          input,
          op === "start"
            ? await observerForStart(path.value, deps.cwd)
            : undefined,
        );
  return "value" in result
    ? {
        code: EXIT.done,
        stdout: JSON.stringify(result.value) + "\n",
        stderr: "",
      }
    : failed(result.outcome, result.message);
};

const policy = z.strictObject({
  observer: OBSERVER_NAME,
  root: z.string().refine(isAbsolute),
  owner: z.string().regex(/^[a-zA-Z0-9-]+$/),
});

const observerForStart = async (state: string, cwd: string) => {
  const file = readAutonomyRequest(state + ".observer.json");
  if (file.isErr()) return;
  const rule = policy.safeParse(parseJson(file.value).unwrapOr(null)).data;
  if (!rule || dirname(cwd) !== rule.root || cwd === rule.root) return;
  const setting = await readObserverSetting(dirname(state));
  if (
    setting.isErr() ||
    !setting.value.enabled ||
    !setting.value.observers.includes(rule.observer)
  )
    return;

  const owned = (name: string) => {
    const [owner, repo, extra] = name.split("/");
    return (
      owner === rule.owner &&
      extra === undefined &&
      repo !== undefined &&
      repo !== "." &&
      repo !== ".." &&
      /^[a-zA-Z0-9_.-]+$/.test(repo)
    );
  };

  return (repositories: string[], issues: string[]) =>
    repositories.length > 0 &&
    repositories.every(owned) &&
    issues.every(
      (issue) =>
        /#[1-9][0-9]*$/.test(issue) &&
        owned(issue.slice(0, issue.lastIndexOf("#"))),
    )
      ? observerSource(rule.observer)
      : undefined;
};
