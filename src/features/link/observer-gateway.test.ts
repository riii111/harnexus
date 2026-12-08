import { describe, expect, test } from "bun:test";

import { createObserverGateway } from "./observer-gateway.ts";

const ask = async (line: string, enabled = true) =>
  JSON.parse(
    await createObserverGateway({ isEnabled: async () => enabled }).handle(
      line,
    ),
  ) as Record<string, unknown>;

describe("observer gateway", () => {
  test("answers the capabilities query with no operation", async () => {
    const answer = await ask('{"version":1,"query":"capabilities"}');

    expect(answer).toEqual({ version: 1, outcome: "done", operations: [] });
  });

  test.each([
    {
      name: "a call socket tool",
      line: '{"version":1,"threadId":"t","tool":"create_thread","arguments":{}}',
    },
    {
      name: "a message to a thread",
      line: '{"threadId":"t","tool":"send_message_to_thread","arguments":{"threadId":"p","prompt":"x"}}',
    },
    {
      name: "an autonomy event",
      line: '{"version":1,"threadId":"t","tool":"autonomy_event","arguments":{}}',
    },
    {
      name: "a query carrying a tool",
      line: '{"version":1,"query":"capabilities","tool":"create_thread"}',
    },
    { name: "another version", line: '{"version":2,"query":"capabilities"}' },
    { name: "text that is not JSON", line: "ping" },
  ])("refuses $name as invalid", async ({ line }) => {
    const answer = await ask(line);

    expect(answer.outcome).toBe("invalid");
  });

  test("answers nothing but not_sent once the inbox is switched off", async () => {
    const answer = await ask('{"version":1,"query":"capabilities"}', false);

    expect(answer).toEqual({
      outcome: "not_sent",
      message: "the observer inbox is off",
    });
  });
});
