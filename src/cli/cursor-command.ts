import { cursorSession } from "../infra/cursor/session.ts";
import { parseOptions } from "../lib/args.boundary.ts";
import type { CommandRun } from "./harnexus-command.ts";

export const runCursor = async (
  args: readonly string[],
  env: Record<string, string | undefined>,
): Promise<CommandRun> => {
  const [command, ...rest] = args;
  const session = cursorSession({ env });
  if (command === "login") {
    const options = parseOptions(rest, { "team-id": { type: "string" } });
    if (options.isErr()) return invalid();
    const value = options.value["team-id"];
    if (
      value !== undefined &&
      (typeof value !== "string" ||
        !/^[1-9][0-9]*$/.test(value) ||
        !Number.isSafeInteger(Number(value)))
    )
      return invalid();
    const result = await session.login(
      value === undefined ? null : Number(value),
    );
    return result.isErr()
      ? failure(result.error.kind)
      : { code: 0, stdout: "Cursor login saved.\n", stderr: "" };
  }

  if (command === "logout" && rest.length === 0) {
    const result = await session.logout();
    return result.isErr()
      ? failure(result.error.kind)
      : {
          code: 0,
          stdout:
            "Cursor login removed. Revoke the issued key in the official dashboard if needed.\n",
          stderr: "",
        };
  }

  if (command === "models" && rest.length === 1 && rest[0] === "--json") {
    const result = await session.models();
    return result.isErr()
      ? failure(result.error.kind)
      : { code: 0, stdout: `${JSON.stringify(result.value)}\n`, stderr: "" };
  }

  return invalid();
};

const invalid = (): CommandRun => ({
  code: 5,
  stdout: "",
  stderr:
    "usage: harnexus cursor login [--team-id ID] | models --json | logout\n",
});
const failure = (kind: string): CommandRun => ({
  code: 1,
  stdout: "",
  stderr: `harnexus cursor: ${kind}\n`,
});
