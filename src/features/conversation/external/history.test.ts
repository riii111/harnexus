import { describe, expect, test } from "bun:test";

import { buildHistory } from "../history/history.view.ts";
import { externalHistoryRecords } from "./history.ts";

describe("externalHistoryRecords", () => {
  test("keeps the adapter's user message and answer in the rebuilt chat history", () => {
    const threadId = "chat-1";
    const records = externalHistoryRecords(threadId, [
      {
        role: "user",
        text: "Is the review ready?",
        at: "2026-11-06T00:00:00Z",
      },
      {
        role: "assistant",
        text: "The review is ready.",
        at: "2026-11-06T00:00:01Z",
      },
    ]);

    const history = buildHistory(
      records,
      { threadId, cwd: "/fixture/work" },
      undefined,
      true,
    );

    expect(
      history.map(({ items }) => items.map(({ item }) => item)),
    ).toMatchObject([
      [
        {
          type: "userMessage",
          content: [{ type: "text", text: "Is the review ready?" }],
        },
        { type: "agentMessage", text: "The review is ready." },
      ],
    ]);
  });
  test("shows an external user message starting with Claude's local-command markup as entered", () => {
    const threadId = "chat-1";
    const text =
      "<command-name>deploy</command-name> looks wrong in the generated output.";
    const records = externalHistoryRecords(threadId, [
      { role: "user", text, at: "2026-11-06T00:00:00Z" },
      { role: "assistant", text: "I'll check it.", at: "2026-11-06T00:00:01Z" },
    ]);

    const history = buildHistory(
      records,
      { threadId, cwd: "/fixture/work" },
      undefined,
      true,
    );

    expect(
      history.map(({ items }) => items.map(({ item }) => item)),
    ).toMatchObject([
      [
        { type: "userMessage", content: [{ type: "text", text }] },
        { type: "agentMessage", text: "I'll check it." },
      ],
    ]);
  });
});
