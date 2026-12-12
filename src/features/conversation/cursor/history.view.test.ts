import { describe, expect, test } from "bun:test";

import type {
  LocalAgentRunDocument,
  LocalAgentRunEventDocument,
} from "@cursor/sdk";

import { cursorHistory } from "./history.view.ts";

describe("Cursor history", () => {
  test("uses run IDs as history IDs and displays only events belonging to that run", () => {
    const run = {
      runId: "run-a",
      agentId: "agent",
      turnNumber: 1,
      status: "finished",
      createdAt: 1000,
      updatedAt: 2000,
    } as LocalAgentRunDocument;
    const event = (runId: string, text: string) =>
      ({
        runId: "run-a",
        eventType: "run_stream_event",
        createdAt: 1100,
        payload: {
          schemaVersion: 1,
          type: "sdk_message",
          agentId: "agent",
          runId,
          message: {
            type: "user",
            message: { role: "user", content: [{ type: "text", text }] },
          },
        },
      }) as LocalAgentRunEventDocument;
    const history = cursorHistory(
      [
        {
          run,
          events: [event("run-a", "visible"), event("run-b", "wrong run")],
        },
      ],
      { threadId: "thread", cwd: "/work" },
    );
    expect(history.turns.map((entry) => entry.turn.id)).toEqual([
      "harnexus-history-run-a",
    ]);
    expect(JSON.stringify(history)).toContain("visible");
    expect(JSON.stringify(history)).not.toContain("wrong run");
    expect(JSON.stringify(history)).toContain("history is unavailable");
    expect(history.incomplete).toBe(1);
  });

  test("marks a missing run stream rather than inventing the prompt", () => {
    const run = {
      runId: "run-a",
      agentId: "agent",
      turnNumber: 1,
      status: "finished",
      result: "answer",
      createdAt: 1000,
      updatedAt: 2000,
    } as LocalAgentRunDocument;
    const history = cursorHistory([{ run, events: [] }], {
      threadId: "thread",
      cwd: "/work",
    });
    expect(JSON.stringify(history)).toContain("answer");
    expect(JSON.stringify(history)).toContain("history is unavailable");
  });
});
