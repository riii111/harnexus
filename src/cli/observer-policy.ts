import { dirname, isAbsolute, join } from "node:path";

import { z } from "zod";

import {
  OBSERVER_NAME,
  observerSource,
} from "../features/link/observer-gateway.ts";
import { readObserverSetting } from "../infra/observer-inbox.boundary.ts";
import { loadCodexHome } from "../lib/config.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { readCommandOutput } from "../lib/process.boundary.ts";
import { readAutonomyRequest } from "./autonomy-request.boundary.ts";

const policy = z.strictObject({
  observer: OBSERVER_NAME,
  root: z.string().refine(isAbsolute),
  codexHome: z.string().refine(isAbsolute),
  owner: z.string().regex(/^[a-zA-Z0-9-]+$/),
});

export const observerForStart = async (
  state: string,
  cwd: string,
  env: Record<string, string | undefined>,
) => {
  const file = readAutonomyRequest(state + ".observer.json");
  if (file.isErr()) return;
  const rule = policy.safeParse(parseJson(file.value).unwrapOr(null)).data;
  if (
    !rule ||
    dirname(cwd) !== rule.root ||
    cwd === rule.root ||
    (env.CODEX_HOME !== undefined && !isAbsolute(env.CODEX_HOME)) ||
    loadCodexHome(env) !== rule.codexHome ||
    env.GIT_DIR ||
    env.GIT_WORK_TREE ||
    env.GIT_COMMON_DIR
  )
    return;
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

  if (!(await matchesCheckout(cwd, owned))) return;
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

const matchesCheckout = async (
  cwd: string,
  owned: (name: string) => boolean,
) => {
  const git = (...args: string[]) =>
    readCommandOutput("git", ["-C", cwd, ...args], 2000);
  const paths = await git("rev-parse", "--show-toplevel", "--absolute-git-dir");
  if (paths.isErr() || paths.value !== `${cwd}\n${join(cwd, ".git")}\n`)
    return false;
  const remotes = await git("remote", "-v");
  if (remotes.isErr()) return false;
  const lines = remotes.value.trimEnd().split("\n");
  return (
    lines.some(
      (line) => line.startsWith("origin\t") && line.endsWith(" (fetch)"),
    ) &&
    lines.every((line) => {
      const match =
        /^[^\s]+\t(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^\s]+) \((?:fetch|push)\)$/.exec(
          line,
        );
      return match !== null && owned(match[1]!.replace(/\.git$/, ""));
    })
  );
};
