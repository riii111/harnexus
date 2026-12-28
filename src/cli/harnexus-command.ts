import { homedir } from "node:os";
import { join } from "node:path";

import {
  launcherOptions,
  profileEnvironment,
  profileOption,
} from "../infra/setup/profile.ts";
import { parseOptions } from "../lib/args.boundary.ts";
import { readRegularTextFile } from "../lib/fs.boundary.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";
import { runCommand } from "../lib/process.boundary.ts";
import { AUTONOMY_USAGE, runAutonomy } from "./autonomy-command.ts";
import { type ClientAnswer, callV1, EXIT, exitOf } from "./call-client.ts";
import { OBSERVER_USAGE, STATE_USAGE } from "./command-usage.ts";

export type CommandRun = { code: number; stdout: string; stderr: string };

type Deps = {
  env: Record<string, string | undefined>;
  cwd: string;
  readStdin: () => Promise<string>;
};

const NAME = "harnexus";

const USAGE = `usage:
  ${NAME} open-app [--standard | --profile NAME]
  ${NAME} profile add NAME [--color blue|green|purple|orange]
  ${NAME} doctor
  ${NAME} feedback [--since TIME] [--until TIME]
  ${NAME} cloud (--link SESSION_OR_URL | --prompt-file FILE) [--project PROJECT_ID] [--title TITLE] [--model MODEL] [--thinking THINKING]
  ${NAME} cursor login [--team-id ID] | models --json | logout
  ${NAME} call [--profile NAME] < REQUEST_JSON
${AUTONOMY_USAGE}${OBSERVER_USAGE}${STATE_USAGE}`;

// Exit statuses follow the call outcome, so 2 (never sent, safe to send again) is told apart from 3 (unknown, never send again).
export const runHarnexus = async (
  argv: readonly string[],
  deps: Deps,
): Promise<CommandRun> => {
  const [command, ...rest] = argv;
  if (command === "-h" || command === "--help")
    return { code: 0, stdout: USAGE, stderr: "" };
  if (command === "profile") {
    const options = launcherOptions(rest);
    if (!options)
      return usageError(
        "expected profile add NAME [--color blue|green|purple|orange] (use 1-24 lowercase letters, digits or hyphens, starting with a letter)",
      );
    const { name, color } = options;
    const home = homedir();
    const installed = await runCommand(
      "/usr/bin/swift",
      [
        join(import.meta.dir, "../infra/setup/install.swift"),
        join(home, "Applications", "Harnexus"),
        process.execPath,
        join(import.meta.dir, "harnexus.ts"),
        name,
        color,
        profileEnvironment(home, name).CODEX_ELECTRON_USER_DATA_PATH,
      ],
      deps.env,
      120000,
    );
    return installed.isOk()
      ? {
          code: installed.value.status,
          stdout: installed.value.stdout,
          stderr: installed.value.stderr,
        }
      : {
          code: 1,
          stdout: "",
          stderr: `harnexus: ${installed.error.message}\n`,
        };
  }

  if (command === "cursor") {
    const { runCursor } = await import("./cursor-command.ts");
    return runCursor(rest, deps.env);
  }

  if (command === "cloud") return cloud(rest, deps);
  if (command === "call") return call(rest, deps);
  if (command === "autonomy") return runAutonomy(rest, deps);
  if (command === "observer") {
    const { runObserver } = await import("./observer-command.ts");
    return runObserver(rest, deps);
  }

  if (command === "state") {
    const { runState } = await import("./state-command.ts");
    return runState(rest, deps);
  }

  return usageError("expected a subcommand; see harnexus --help");
};

const usageError = (message: string): CommandRun => ({
  code: EXIT.invalid,
  stdout: "",
  stderr: `${USAGE}${NAME}: ${message}\n`,
});

const answered = (answer: ClientAnswer, command: string): CommandRun => ({
  code: exitOf(answer.outcome),
  stdout: `${JSON.stringify(answer)}\n`,
  stderr:
    answer.outcome === "done"
      ? ""
      : `${NAME} ${command}: ${answer.outcome}${typeof answer.message === "string" ? `: ${answer.message}` : ""}\n`,
});

const callerOf = (env: Record<string, string | undefined>) => {
  const value = env.CODEX_THREAD_ID;
  return value === undefined || value === "" ? null : value;
};

// Sends one call socket request read from stdin; the thread defaults to the one the command runs in.
const call = async (args: readonly string[], deps: Deps) => {
  const name = profileOption(args);
  if (args.length && !name) return usageError("expected --profile NAME");
  const env = name
    ? { ...deps.env, ...profileEnvironment(homedir(), name) }
    : deps.env;
  const parsed = parseJson((await deps.readStdin()).trim()).unwrapOr(null);
  if (!isObject(parsed) || typeof parsed.tool !== "string")
    return usageError('expected {"tool","arguments"[,"threadId"]} on stdin');
  const threadId =
    typeof parsed.threadId === "string" ? parsed.threadId : callerOf(deps.env);
  if (threadId === null)
    return usageError("CODEX_THREAD_ID is not set and no threadId was given");
  const toolArgs = parsed.arguments ?? {};
  if (!isObject(toolArgs)) return usageError("arguments must be an object");
  return answered(
    await callV1(
      env,
      {
        threadId,
        tool: parsed.tool,
        arguments: toolArgs,
      },
      name,
    ),
    "call",
  );
};

// Opens a chat for a Cloud session, new or already started; it never switches the chat it runs in.
const cloud = async (args: readonly string[], deps: Deps) => {
  const options = parseOptions(args, {
    link: { type: "string" },
    "prompt-file": { type: "string" },
    project: { type: "string" },
    title: { type: "string" },
    model: { type: "string" },
    thinking: { type: "string" },
    help: { type: "boolean", short: "h" },
  });
  if (options.isErr()) return usageError(options.error.message);
  const values = options.value;
  if (values.help === true) return { code: 0, stdout: USAGE, stderr: "" };
  const text = (key: string) =>
    typeof values[key] === "string" ? values[key] : undefined;
  const link = text("link");
  const promptFile = text("prompt-file");
  if ((link === undefined) === (promptFile === undefined))
    return usageError("exactly one of --link and --prompt-file is required");
  const caller = callerOf(deps.env);
  if (caller === null)
    return usageError(`CODEX_THREAD_ID is not set; run ${NAME} from a thread`);
  let prompt: string | undefined;
  if (promptFile !== undefined) {
    const read = await readRegularTextFile(promptFile);
    if (read.isErr()) return usageError(read.error.message);
    if (read.value.trim() === "") return usageError("the prompt file is empty");
    prompt = read.value;
  }

  const answer = await callV1(deps.env, {
    threadId: caller,
    tool: "cloud_open",
    arguments: {
      cwd: deps.cwd,
      ...(link !== undefined && { link }),
      ...(prompt !== undefined && { prompt }),
      ...(text("project") !== undefined && { projectId: text("project") }),
      ...(text("title") !== undefined && { title: text("title") }),
      ...(text("model") !== undefined && { model: text("model") }),
      ...(text("thinking") !== undefined && { thinking: text("thinking") }),
    },
  });
  // A chat opened is printed as its result alone, so a script reads threadId and cloudSessionId at the top level.
  if (answer.outcome === "done" && isObject(answer.result))
    return {
      code: EXIT.done,
      stdout: `${JSON.stringify(answer.result)}\n`,
      stderr: "",
    };
  return answered(answer, "cloud");
};
