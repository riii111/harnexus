import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { ServerRequest } from "../../infra/codex/server-requests.ts";
import { isObject } from "../../lib/object.ts";

const page = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1),
        status: z.enum(["inProgress", "completed", "failed", "interrupted"]),
      }),
    )
    .min(1),
});

export const createObserverProgress = (
  request: ServerRequest,
  isBridgeThread: (threadId: string) => boolean,
  grants: (
    child: string,
  ) => readonly { parent: string; generation: string }[] = () => [],
) => {
  const live = new Map<string, { turnId: string; token: string }>();
  const pending = new Map<
    string,
    {
      requestId: string | number;
      grants: readonly { parent: string; generation: string }[];
      started?: string;
      accepted?: string;
    }
  >();
  const resumed = new Map<
    string,
    {
      turnId: string;
      grants: readonly { parent: string; generation: string }[];
    }
  >();
  const ambiguous = new Set<string>();
  let observationFull = false;
  const observe = (method: string, params: unknown) => {
    if (!isObject(params) || typeof params.threadId !== "string") return;
    const thread = params.threadId;
    if (method === "turn/start") {
      resumed.delete(thread);
      const overlapping = pending.has(thread);
      pending.delete(thread);
      if (overlapping) {
        if (ambiguous.size >= 1024) observationFull = true;
        else ambiguous.add(thread);
      }

      if (
        !observationFull &&
        !ambiguous.has(thread) &&
        params.bridge === false &&
        (typeof params.requestId === "string" ||
          typeof params.requestId === "number")
      ) {
        if (pending.size >= 1024) {
          observationFull = true;
          pending.clear();
          return;
        }

        pending.set(thread, {
          requestId: params.requestId,
          grants:
            params.turnTrigger === "resume_interrupted_task"
              ? grants(thread)
              : [],
        });
      }

      return;
    }

    const candidate = pending.get(thread);
    if (method === "turn/accepted" || method === "turn/rejected") {
      if (!candidate || params.requestId !== candidate.requestId) return;
      if (method === "turn/rejected" || typeof params.turnId !== "string") {
        pending.delete(thread);
        return;
      }

      candidate.accepted = params.turnId;
      match();
      return;
    }

    if (
      method === "turn/started" &&
      isObject(params.turn) &&
      typeof params.turn.id === "string"
    ) {
      resumed.delete(thread);
      if (candidate) {
        if (candidate.started && candidate.started !== params.turn.id) {
          pending.delete(thread);
          ambiguous.add(thread);
        } else {
          candidate.started = params.turn.id;
          match();
        }
      }

      if (live.size >= 1024) live.delete(live.keys().next().value ?? "");
      live.set(thread, { turnId: params.turn.id, token: randomUUID() });
      return;
    }

    const current = live.get(thread);
    if (!current) return;
    if (
      method === "turn/completed" &&
      isObject(params.turn) &&
      params.turn.id === current.turnId
    ) {
      live.delete(thread);
      return;
    }

    if (method.startsWith("item/") && params.turnId === current.turnId)
      current.token = randomUUID();

    function match() {
      if (!candidate?.started || !candidate.accepted) return;
      pending.delete(thread);
      if (candidate.started !== candidate.accepted) return;
      if (resumed.size >= 1024)
        resumed.delete(resumed.keys().next().value ?? "");
      resumed.set(thread, {
        turnId: candidate.started,
        grants: candidate.grants,
      });
    }
  };

  const read = async (childThreadId: string) => {
    if (isBridgeThread(childThreadId)) return { outcome: "tool_error" };
    const response = await request(
      "thread/turns/list",
      {
        threadId: childThreadId,
        limit: 1,
        sortDirection: "desc",
        itemsView: "summary",
      },
      { timeoutMs: 10_000 },
    );
    if (response.isErr()) return { outcome: "tool_error" };
    const parsed = page.safeParse(response.value);
    const turn = parsed.success ? parsed.data.data[0] : undefined;
    if (!turn) return { outcome: "tool_error" };
    const observed = live.get(childThreadId);
    if (
      observed &&
      (observed.turnId !== turn.id || turn.status !== "inProgress")
    )
      return { outcome: "tool_error" };
    return {
      outcome: "done",
      childThreadId,
      observedAt: Date.now(),
      turnId: turn.id,
      status: turn.status,
      progressToken:
        turn.status === "inProgress" && observed?.turnId === turn.id
          ? observed.token
          : null,
    };
  };

  const reconnect = async (
    child: string,
    parent: string,
    generation: string,
  ) => {
    const result = await read(child);
    if (result.outcome !== "done") return result;
    const evidence = resumed.get(child);
    return {
      ...result,
      resumeTrigger:
        evidence !== undefined &&
        evidence.turnId === result.turnId &&
        evidence.grants.some(
          (grant) => grant.parent === parent && grant.generation === generation,
        )
          ? "resume_interrupted_task"
          : null,
    };
  };

  return { observe, read, reconnect };
};
