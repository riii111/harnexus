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
) => {
  const live = new Map<string, { turnId: string; token: string }>();
  const observe = (method: string, params: unknown) => {
    if (!isObject(params) || typeof params.threadId !== "string") return;
    const thread = params.threadId;
    if (
      method === "turn/started" &&
      isObject(params.turn) &&
      typeof params.turn.id === "string"
    ) {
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

  return { observe, read };
};
