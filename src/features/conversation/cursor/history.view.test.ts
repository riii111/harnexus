import { describe, expect, test } from "bun:test";

import type {
  LocalAgentRunDocument,
  LocalAgentRunEventDocument,
} from "@cursor/sdk";

import { cursorHistory } from "./history.view.ts";

describe("Cursor history", () => {
  test("joins streamed answer fragments into one final answer", () => {
    const run = {
      runId: "run-a",
      agentId: "agent",
      turnNumber: 1,
      status: "finished",
      result: "abcdefg",
      createdAt: 1000,
      updatedAt: 2000,
    } as LocalAgentRunDocument;
    const events = ["a", "bcd", "e", "fg"].map(
      (text) =>
        ({
          runId: "run-a",
          eventType: "run_stream_event",
          createdAt: 1100,
          payload: {
            schemaVersion: 1,
            type: "sdk_message",
            agentId: "agent",
            runId: "run-a",
            message: {
              type: "assistant",
              agent_id: "agent",
              run_id: "run-a",
              message: { role: "assistant", content: [{ type: "text", text }] },
            },
          },
        }) as LocalAgentRunEventDocument,
    );

    const history = cursorHistory([{ run, events }], {
      threadId: "thread",
      cwd: "/work",
    });
    const messages = history.turns[0]!.items.map(({ item }) => item)
      .filter((item) => item.type === "agentMessage")
      .filter(
        (item) =>
          item.text !==
          "Cursor input is unavailable; some history or its outcome may also be unavailable.",
      );
    expect(messages.map(({ text, phase }) => ({ text, phase }))).toEqual([
      { text: "abcdefg", phase: "final_answer" },
    ]);
    expect(history.incomplete).toBe(1);
  });

  test("omits user events without a proven original input and rejects other runs", () => {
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
            agent_id: "agent",
            run_id: runId,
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
    expect(JSON.stringify(history)).not.toContain("visible");
    expect(JSON.stringify(history)).not.toContain("wrong run");
    expect(JSON.stringify(history)).toContain("Cursor input is unavailable");
    expect(history.incomplete).toBe(1);
  });

  test("preserves tool and run boundaries while hiding internal messages", () => {
    const run = (runId: string, turnNumber: number) =>
      ({
        runId,
        agentId: "agent",
        turnNumber,
        status: "finished",
        createdAt: 1000,
        updatedAt: 2000,
      }) as LocalAgentRunDocument;
    const event = (runId: string, message: object) =>
      ({
        runId,
        eventType: "run_stream_event",
        createdAt: 1100,
        payload: {
          schemaVersion: 1,
          type: "sdk_message",
          agentId: "agent",
          runId,
          message: { agent_id: "agent", run_id: runId, ...message },
        },
      }) as LocalAgentRunEventDocument;
    const answer = (text: string) => ({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
    const first = run("first", 1);
    const second = run("second", 2);
    const history = cursorHistory(
      [
        { run: second, events: [event("second", answer("next"))] },
        {
          run: first,
          events: [
            event("first", answer("before")),
            event("first", { type: "thinking", text: "private thought" }),
            event("first", {
              type: "tool_call",
              name: "read",
              call_id: "tool",
              status: "completed",
              result: "private output",
            }),
            event("first", answer("after")),
            event("first", { ...answer("wrong identity"), run_id: "other" }),
            event("first", answer("end")),
          ],
        },
      ],
      { threadId: "thread", cwd: "/work" },
    );
    const firstItems = history.turns[0]!.items.map(({ item }) => item);
    expect(
      firstItems
        .filter((item) => item.type === "agentMessage")
        .map(({ text, phase }) => ({ text, phase })),
    ).toEqual([
      { text: "before", phase: "commentary" },
      { text: "after", phase: "commentary" },
      { text: "end", phase: "final_answer" },
      {
        text: "Cursor input is unavailable; some history or its outcome may also be unavailable.",
        phase: "commentary",
      },
    ]);
    expect(firstItems.some((item) => item.type === "mcpToolCall")).toBe(true);
    expect(history.turns.map(({ turn }) => turn.id)).toEqual([
      "harnexus-history-first",
      "harnexus-history-second",
    ]);
    expect(JSON.stringify(history)).not.toContain("private thought");
    expect(JSON.stringify(history)).not.toContain("private output");
    expect(JSON.stringify(history)).not.toContain("wrong identity");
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
    expect(JSON.stringify(history)).toContain("Cursor input is unavailable");
  });

  test("keeps partial text as commentary when a run is unfinished", () => {
    const run = {
      runId: "run-a",
      agentId: "agent",
      turnNumber: 1,
      status: "running",
      createdAt: 1000,
      updatedAt: 2000,
    } as LocalAgentRunDocument;
    const event = {
      runId: "run-a",
      eventType: "run_stream_event",
      createdAt: 1100,
      payload: {
        schemaVersion: 1,
        type: "sdk_message",
        agentId: "agent",
        runId: "run-a",
        message: {
          type: "assistant",
          agent_id: "agent",
          run_id: "run-a",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "partial" }],
          },
        },
      },
    } as LocalAgentRunEventDocument;
    const history = cursorHistory([{ run, events: [event] }], {
      threadId: "thread",
      cwd: "/work",
    });
    const messages = history.turns[0]!.items.map(({ item }) => item).filter(
      (item) => item.type === "agentMessage",
    );
    expect(messages[0]).toMatchObject({ text: "partial", phase: "commentary" });
    expect(history.turns[0]!.turn.status).toBe("failed");
    expect(history.incomplete).toBe(1);
  });
});
