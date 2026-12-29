import { dirname, isAbsolute } from "node:path";

import { z } from "zod";

import {
  OBSERVER_NAME,
  observerSource,
} from "../features/link/observer-gateway.ts";
import { readObserverSetting } from "../infra/observer-inbox.boundary.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { readAutonomyRequest } from "./autonomy-request.boundary.ts";

const policy = z.strictObject({
  observer: OBSERVER_NAME,
  root: z.string().refine(isAbsolute),
  owner: z.string().regex(/^[a-zA-Z0-9-]+$/),
});

export const observerForStart = async (state: string, cwd: string) => {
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
