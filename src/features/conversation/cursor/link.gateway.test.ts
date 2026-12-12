import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "better-result";

import { lifecycle } from "../../../infra/autonomy.boundary.ts";
import type { ServerRequest } from "../../../infra/codex/server-requests.ts";
import { createMemoryCronRecord } from "../../../infra/codex/testing/cron-record.ts";
import { createMemoryCloudLinks } from "../../../infra/testing/cloud-links.ts";
import { fencedTransport } from "../../link/autonomous-calls.ts";
import { createCallGateway } from "../../link/call-gateway.ts";
import { createCodexLink } from "../../link/codex-link.ts";
import { createDelegationWatch } from "../../link/delegations.ts";
import { cursorLink } from "./link.ts";

describe("cursorLink autonomous delivery", () => {
  test("keeps concurrent caller IDs distinct and rejects a stale generation without sending", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cursor-link-"));
    try {
      const path = join(dir, "threads.json");
      const started = lifecycle(path, "start", "parent", {
        purpose: "test",
        scope: "test",
        repositories: ["demo"],
      });
      expect("value" in started).toBe(true);
      if (!("value" in started)) return;
      const generation = (started.value as { generation: string }).generation;
      for (const source of ["worker-a", "worker-b"]) {
        expect(
          lifecycle(path, "bind", "parent", {
            generation,
            sourceThreadId: source,
          }),
        ).toHaveProperty("value");
      }

      const forwarded: unknown[] = [];
      const rawRequest: ServerRequest = async (_method, params, options) => {
        let sent = false;
        const send = () => {
          sent = true;
          forwarded.push(params);
        };

        if (options.guardWrite) options.guardWrite(send);
        else send();
        return sent
          ? Result.ok({ content: [{ type: "text", text: "sent" }] })
          : Result.err({
              _tag: "ServerRequestNotSent",
              message: "refused",
            } as never);
      };

      const request = fencedTransport(rawRequest);
      const delegations = createDelegationWatch();
      const links = new Map<string, ReturnType<typeof createCodexLink>>();
      const openLink = (callerThreadId: string) =>
        createCodexLink({
          callerThreadId,
          store: { get: () => ({}) },
          request,
          delegations,
          codexHome: dir,
          cronRecord: createMemoryCronRecord(),
        });
      const gateway = createCallGateway({
        autonomyStatePath: path,
        isClaudeThread: () => false,
        isCursorThread: (id) => links.has(id),
        sessionLink: (id) => links.get(id),
        openLink,
        request,
        delegations,
        cloudLinks: createMemoryCloudLinks(),
      });
      const worker = (threadId: string) => {
        const link = openLink(threadId);
        links.set(threadId, link);
        return cursorLink({
          threadId,
          mode: "default",
          link,
          call: gateway.handle,
          approve: async () => true,
        });
      };

      const a = worker("worker-a");
      const b = worker("worker-b");
      const input = {
        threadId: "parent",
        generation,
        eventId: "event-a",
        prompt: "done",
      };
      const results = await Promise.all([
        a.tools.autonomy_event!.execute(input, {}),
        b.tools.autonomy_event!.execute({ ...input, eventId: "event-b" }, {}),
      ]);
      expect(
        results.map((result) => JSON.parse(result as string).outcome),
      ).toEqual(["done", "done"]);
      expect(
        forwarded
          .map((value) => (value as { threadId: string }).threadId)
          .sort(),
      ).toEqual(["worker-a", "worker-b"]);
      lifecycle(path, "stop", "parent", { generation });
      const stale = await a.tools.autonomy_event!.execute(
        { ...input, eventId: "stale" },
        {},
      );
      expect(JSON.parse(stale as string).outcome).toBe("rejected");
      expect(forwarded).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
