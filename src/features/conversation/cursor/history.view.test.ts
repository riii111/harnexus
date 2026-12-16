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
    const events = [
      sdkEvent({ type: "request", request_id: "request" }),
      sdkEvent({ type: "status", status: "RUNNING" }),
      sdkEvent({ type: "thinking", text: "private thought" }),
      ...["a", "bcd", "e", "fg"].map((text) =>
        sdkEvent({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text }] },
        }),
      ),
      sdkEvent({ type: "usage", usage: {} }),
      sdkEvent({ type: "status", status: "FINISHED" }),
    ];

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
      { text: "afterend", phase: "final_answer" },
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

  test("preserves a valid user event as a boundary without displaying its text", () => {
    const run = {
      runId: "run-a",
      agentId: "agent",
      turnNumber: 1,
      status: "finished",
      createdAt: 1000,
      updatedAt: 2000,
    } as LocalAgentRunDocument;
    const answer = (text: string) =>
      sdkEvent({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text }] },
      });
    const events = [
      answer("before"),
      sdkEvent({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: "hidden input" }],
        },
      }),
      answer("after"),
    ];
    const history = cursorHistory([{ run, events }], {
      threadId: "thread",
      cwd: "/work",
    });
    const messages = history.turns[0]!.items.map(({ item }) => item).filter(
      (item) => item.type === "agentMessage",
    );
    expect(
      messages.slice(0, 2).map(({ text, phase }) => ({ text, phase })),
    ).toEqual([
      { text: "before", phase: "commentary" },
      { text: "after", phase: "final_answer" },
    ]);
    expect(JSON.stringify(history)).not.toContain("hidden input");
  });

  test.each([
    {
      name: "a run still waiting to start",
      run: { status: "queued" },
      events: [],
      message:
        "The Cursor run was still waiting to start; check its outcome before sending it again.",
    },
    {
      name: "a run that failed before it started",
      run: { status: "error", error: "[model_unavailable] secret detail" },
      events: [],
      message:
        "The Cursor run ended before it started, so nothing ran. Cursor reported model_unavailable.",
    },
    {
      name: "a run that failed after it started",
      run: { status: "error", startedAt: 1500, error: "no code here" },
      events: [],
      message:
        "The Cursor run failed after it started; some changes may already have been applied.",
    },
    {
      name: "a run that expired after an event",
      run: { status: "expired" },
      events: [sdkEvent({ type: "status", status: "RUNNING" })],
      message:
        "The Cursor run expired after it started; some changes may already have been applied.",
    },
    {
      name: "a run left running without a start time",
      run: { status: "running" },
      events: [],
      message:
        "The Cursor run did not report a result; some changes may already have been applied.",
    },
    {
      name: "a run left running",
      run: { status: "running", startedAt: 1500 },
      events: [],
      message:
        "The Cursor run did not report a result; some changes may already have been applied.",
    },
  ])("tells whether $name ran", ({ run, events, message }) => {
    const history = cursorHistory(
      [
        {
          run: {
            runId: "run-a",
            agentId: "agent",
            turnNumber: 1,
            createdAt: 1000,
            updatedAt: 2000,
            ...run,
          } as LocalAgentRunDocument,
          events,
        },
      ],
      { threadId: "thread", cwd: "/work" },
    );
    const turn = history.turns[0]!.turn;
    expect(turn.status).toBe("failed");
    expect(turn.error?.message).toBe(message);
    expect(JSON.stringify(history)).not.toContain("secret");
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

  test.each([
    {
      name: "an invalid assistant after the complete answer",
      before: "abcdefg",
      after: "",
      invalid: { type: "assistant", message: null },
    },
    {
      name: "an invalid assistant between fragments",
      before: "abcd",
      after: "fg",
      invalid: { type: "assistant", message: null },
    },
    {
      name: "an invalid tool after the complete answer",
      before: "abcdefg",
      after: "",
      invalid: { type: "tool_call" },
    },
    {
      name: "an invalid tool between fragments",
      before: "abcd",
      after: "fg",
      invalid: { type: "tool_call" },
    },
    {
      name: "an invalid user after the complete answer",
      before: "abcdefg",
      after: "",
      invalid: { type: "user", message: null },
    },
    {
      name: "an invalid user between fragments",
      before: "abcd",
      after: "fg",
      invalid: { type: "user", message: null },
    },
  ])("uses the saved result once with $name", ({ before, after, invalid }) => {
    const run = {
      runId: "run-a",
      agentId: "agent",
      turnNumber: 1,
      status: "finished",
      result: "abcdefg",
      createdAt: 1000,
      updatedAt: 2000,
    } as LocalAgentRunDocument;
    const answer = (text: string) =>
      sdkEvent({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text }] },
      });
    const events = [answer(before), sdkEvent(invalid), answer(after)];
    const history = cursorHistory([{ run, events }], {
      threadId: "thread",
      cwd: "/work",
    });
    const answers = history.turns[0]!.items.map(({ item }) => item)
      .filter((item) => item.type === "agentMessage")
      .filter((item) => !item.text.startsWith("Cursor input"));
    expect(
      answers.map((item) => ({ text: item.text, phase: item.phase })),
    ).toEqual([{ text: "abcdefg", phase: "final_answer" }]);
  });

  test("skips an invalid message type without losing the rest of history", () => {
    const run = {
      runId: "run-a",
      agentId: "agent",
      turnNumber: 1,
      status: "finished",
      result: "answer",
      createdAt: 1000,
      updatedAt: 2000,
    } as LocalAgentRunDocument;
    const event = sdkEvent({ type: { toString: null } });
    const history = cursorHistory([{ run, events: [event] }], {
      threadId: "thread",
      cwd: "/work",
    });
    expect(JSON.stringify(history)).toContain("answer");
    expect(history.incomplete).toBe(1);
  });
});

const sdkEvent = (message: object) =>
  ({
    runId: "run-a",
    eventType: "run_stream_event",
    createdAt: 1100,
    payload: {
      schemaVersion: 1,
      type: "sdk_message",
      agentId: "agent",
      runId: "run-a",
      message: { agent_id: "agent", run_id: "run-a", ...message },
    },
  }) as LocalAgentRunEventDocument;
