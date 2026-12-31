import { describe, expect, test } from "bun:test";

import { createObserverGateway } from "./observer-gateway.ts";

const rig = (enabled = true) => {
  const calls: unknown[][] = [];
  const gateway = createObserverGateway({
    readSetting: async () => ({ enabled, observers: ["dot"] }),
    parents: (source) => {
      calls.push(["parents", source]);
      return { value: [{ threadId: "parent" }] };
    },
    deliver: async (...args) => {
      calls.push(["deliver", ...args]);
      return { outcome: "done", acknowledgement: "tool_only" };
    },
  });
  const ask = async (line: string) =>
    JSON.parse(await gateway.handle(line)) as Record<string, unknown>;
  return { calls, ask };
};

const event = {
  threadId: "parent",
  generation: "g1",
  eventId: "e1",
  prompt: "found",
};

describe("observer gateway", () => {
  test("answers the capabilities query with supported operations", async () => {
    const answer = await rig().ask('{"version":2,"query":"capabilities"}');

    expect(answer).toEqual({
      version: 2,
      outcome: "done",
      operations: ["parents", "event", "progress", "workers", "reconnect"],
    });
  });

  test("lists the parents of the registered observer's source", async () => {
    const { ask, calls } = rig();

    const answer = await ask(
      '{"version":2,"observer":"dot","operation":"parents"}',
    );

    expect(answer).toEqual({
      version: 2,
      outcome: "done",
      parents: [{ threadId: "parent" }],
    });
    expect(calls).toEqual([["parents", "observer:dot"]]);
  });

  test("delivers the registered observer's event under its source", async () => {
    const { ask, calls } = rig();

    const answer = await ask(
      JSON.stringify({
        version: 2,
        observer: "dot",
        operation: "event",
        arguments: event,
      }),
    );

    expect(answer).toEqual({
      version: 2,
      outcome: "done",
      acknowledgement: "tool_only",
    });
    expect(calls).toEqual([["deliver", "observer:dot", event]]);
  });

  test("refuses an observer that is not registered without asking for parents or delivering", async () => {
    const { ask, calls } = rig();

    const answer = await ask(
      '{"version":2,"observer":"other","operation":"parents"}',
    );

    expect(answer).toMatchObject({ outcome: "rejected" });
    expect(calls).toEqual([]);
  });

  test.each([
    {
      name: "a call socket tool",
      line: '{"version":2,"threadId":"t","tool":"create_thread","arguments":{}}',
    },
    {
      name: "a query carrying a tool",
      line: '{"version":2,"query":"capabilities","tool":"create_thread"}',
    },
    { name: "another version", line: '{"version":1,"query":"capabilities"}' },
    { name: "text that is not JSON", line: "ping" },
    {
      name: "an event naming a parentThreadId",
      line: JSON.stringify({
        version: 2,
        observer: "dot",
        operation: "event",
        arguments: { ...event, parentThreadId: "parent" },
      }),
    },
    {
      name: "an operation the inbox does not offer",
      line: '{"version":2,"observer":"dot","operation":"create_thread"}',
    },
  ])("refuses $name as invalid", async ({ line }) => {
    const { ask, calls } = rig();

    const answer = await ask(line);

    expect(answer.outcome).toBe("invalid");
    expect(calls).toEqual([]);
  });

  test("answers nothing but not_sent once the inbox is switched off", async () => {
    const { ask, calls } = rig(false);

    const answer = await ask(
      '{"version":2,"observer":"dot","operation":"parents"}',
    );

    expect(answer).toEqual({
      outcome: "not_sent",
      message: "the observer inbox is off",
    });
    expect(calls).toEqual([]);
  });
});
