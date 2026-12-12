import { describe, expect, test } from "bun:test";

import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { Result } from "better-result";

import {
  CloudCopyFailed,
  CloudSendRejected,
  CloudSendUnknown,
} from "../../../../infra/claude/cloud.ts";
import type { AppNotification } from "../../../../infra/codex/protocol/messages.ts";
import type {
  CloudLink,
  ThreadRecord,
} from "../../../../infra/thread-store.ts";
import { createGate } from "../../testing/harness.ts";
import {
  prompt,
  reply,
  text,
  thinking,
  toolResult,
  toolUse,
} from "../../testing/session-record.ts";
import { refusalMessage } from "../../thread-request.ts";
import type {
  RunningTurn,
  TurnInput,
  TurnRuntime,
} from "../../turn/turn-runtime.ts";
import {
  markInterrupting,
  type Rendered,
  renderTurnStarted,
  type TurnOutcome,
  type TurnState,
} from "../../turn/turn.view.ts";
import {
  type CloudDeps,
  createCloudRuntime,
  serializeCloudEvent,
} from "./runtime.ts";

const CLOUD_ID = "session_01NfjPqrX1AK5RmKyV182VYD";

// The skill the user set to mean /cloud, linked the way the app links a picked skill in the message it sends.
const CLOUD_SKILL = "start-in-cloud";
const CLOUD_SKILL_LINK = `[$${CLOUD_SKILL}](/home/me/.agents/skills/${CLOUD_SKILL}/SKILL.md)`;

type CloudEvent = Parameters<typeof serializeCloudEvent>[0];

type SendAnswer = Result<void, CloudSendRejected | CloudSendUnknown>;

describe("createCloudRuntime observations", () => {
  test("tells of the copy a chat was linked with as linked and of each later copy as continued, with where the app was shown", async () => {
    const env = setup({
      copies: [
        [prompt("p1", "hello"), endReply("r1", "hi")],
        [prompt("p1", "hello"), endReply("r1", "hi"), prompt("p2", "more")],
      ],
    });

    env.runtime.listen(() => true);
    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    await env.tick();

    expect(env.observed).toEqual([
      {
        sessionId: CLOUD_ID,
        parentThreadId: "thread-1",
        phase: "linked",
        shownBefore: null,
        records: ["p1", "r1"],
      },
      {
        sessionId: CLOUD_ID,
        parentThreadId: "thread-1",
        phase: "continued",
        shownBefore: "r1",
        records: ["p1", "r1", "p2"],
      },
    ]);
  });

  test("hands the tool output a session read to the observer and opens no chat for it", async () => {
    const output = JSON.stringify({
      status: "completed",
      runner: "0199-runner",
      answer: "結果: 完了",
    });
    const env = setup({
      copies: [
        [
          prompt("p1", "run the task"),
          reply("a1", "m1", toolUse("t1", "Bash", {}), "tool_use"),
          toolResult("u1", "t1", output),
          endReply("a2", "finished"),
        ],
      ],
      link: { sessionId: CLOUD_ID, shown: null },
    });

    await env.runtime.run(env.turn("run the task").running);
    await env.tick();

    expect(env.children).toEqual([]);
    expect(env.observed.at(-1)?.records).toContain("u1");
  });

  test("copies the chat of a session sent to for an outside conversation soon", async () => {
    const env = linked({ copies: [], shown: null });

    const sent = await env.runtime.sendToSession(CLOUD_ID, "ask", "/work/tree");

    expect(sent.isOk()).toBe(true);
    expect(env.sends).toEqual([{ cloud: CLOUD_ID, text: "ask" }]);
    expect(env.planned.at(-1)).toBe(10_000);
  });
});

describe("createCloudRuntime deleted threads", () => {
  test("stops copying a deleted thread's session and frees it for another thread", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);

    env.runtime.forgetThread("thread-1", "deleted");
    await settle();
    await env.tick();

    expect(env.copyCalls).toBe(0);
    expect(env.cloudOf("thread-1")).toBeNull();
    expect(env.owners.has(CLOUD_ID)).toBe(false);
    expect(env.discarded).toContain("copy-0");
  });

  test("keeps the link of an archived thread so unarchiving it shows the same session", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);

    env.archived.add("thread-1");
    env.runtime.forgetThread("thread-1", "archived");
    await env.tick();

    expect(env.cloudOf("thread-1")?.sessionId).toBe(CLOUD_ID);
    expect(env.owners.get(CLOUD_ID)).toBe("thread-1");
    expect(env.discarded).toEqual([]);
  });
});

describe("createCloudRuntime archived threads", () => {
  test("keeps copying halted after the thread is archived and unarchived", async () => {
    const env = linked({ copies: [[prompt("p1", "first")]], shown: null });
    env.copyStop = "ran_model";
    env.runtime.listen(() => false);

    await env.tick();
    expect(env.copyCalls).toBe(1);
    env.markArchived("thread-1", true);
    env.runtime.forgetThread("thread-1", "archived");
    await env.tick();
    env.markArchived("thread-1", false);
    await env.tick();

    expect(env.copyCalls).toBe(1);
  });

  test("neither copies a session nor opens a turn for an archived thread", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi"), endReply("r1", "ok"), prompt("p2", "more")],
      ],
      shown: "r1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    env.archived.add("thread-1");

    await env.tick();

    expect(env.copyCalls).toBe(0);
    expect(env.ownStarts).toEqual([]);
  });

  test("copies the session again and shows what it did once the thread is unarchived", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi"), endReply("r1", "ok"), prompt("p2", "more")],
      ],
      shown: "r1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    env.archived.add("thread-1");
    await env.tick();

    env.archived.delete("thread-1");
    await env.tick();

    expect(env.copyCalls).toBe(1);
    expect(env.ownStarts).toEqual(["thread-1"]);
  });

  test("drops a copy made while the thread was being archived and opens no turn for it", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi"), endReply("r1", "ok"), prompt("p2", "more")],
      ],
      shown: "r1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    env.duringCopy = async () => {
      env.archived.add("thread-1");
    };

    await env.tick();

    expect(env.copyCalls).toBe(1);
    expect(env.ownStarts).toEqual([]);
    expect(env.discarded).toEqual(["copy-1"]);
    expect(env.sessionIds.get("thread-1")).toBe("copy-0");
  });

  test("skips a thread archived while the threads before it in the same round were copied", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.clouds.set("thread-2", { sessionId: "session_02", shown: "r1" });
    env.runtime.listen(() => true);
    env.duringCopy = async () => {
      env.archived.add("thread-2");
    };

    await env.tick();

    expect(env.copyCalls).toBe(1);
  });

  test("shows nothing of a reply copied after its thread was archived", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "late reply")]],
      shown: null,
    });
    env.duringCopy = async () => {
      env.archived.add("thread-1");
    };

    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "interrupted" });
    expect(turn.texts()).toEqual([]);
    expect(env.sessionIds.get("thread-1")).toBe("copy-0");
    expect(env.discarded).toContain("copy-1");
  });

  test("shows nothing in a turn of Claude's own that opened before its thread was archived", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "late reply")]],
      shown: null,
    });
    env.duringCopy = async () => {
      env.archived.add("thread-1");
    };

    const turn = env.turn("", { startedBy: "claude" });

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts()).toEqual([]);
    expect(env.discarded).toContain("copy-1");
  });

  test("tells nothing of a question the session asked when the thread was archived while the copy was saved", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), askQuestion("a1", "q1")]],
      shown: null,
    });
    env.duringSave = () => {
      env.archived.add("thread-1");
    };

    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "interrupted" });
    expect(turn.texts()).toEqual([]);
  });

  test("tells nothing in a turn of Claude's own when the thread was archived while the copy was saved", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), askQuestion("a1", "q1")]],
      shown: null,
    });
    env.duringSave = () => {
      env.archived.add("thread-1");
    };

    const turn = env.turn("", { startedBy: "claude" });

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts()).toEqual([]);
  });

  test("tells nothing of its link in a turn of Claude's own opened before the thread was archived", async () => {
    const env = linked({ copies: [[prompt("p1", "hi")]], shown: null });
    env.copyStop = "ran_model";
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    await env.tick();
    expect(env.ownStarts).toEqual(["thread-1"]);
    env.archived.add("thread-1");
    const turn = env.turn("", { startedBy: "claude" });

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts()).toEqual([]);
  });

  test("drops the copy held for a turn of Claude's own that ended without showing it", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi"), endReply("r1", "ok"), prompt("p2", "more")],
      ],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    await env.tick();
    env.archived.add("thread-1");

    env.runtime.threadIdle("thread-1");

    expect(env.discarded).toContain("copy-1");
  });

  test("sends no history of a session linked when the thread was archived while the history was read, and keeps the link and the pick", async () => {
    const env = setup({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
    });
    env.duringReplay = async () => {
      env.markArchived("thread-1", true);
    };

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);

    expect(env.sent).toEqual([]);
    expect(env.picked).toEqual([]);
    expect(env.cloudOf("thread-1")?.sessionId).toBe(CLOUD_ID);
  });

  test("opens no chat and tells no outside conversation of a copy made while its thread was being archived", async () => {
    const env = linked({
      copies: [
        [
          prompt("p0", "earlier"),
          endReply("r0", "ok"),
          prompt("p1", "start a worker"),
          reply(
            "a1",
            "m1",
            toolUse("t1", "mcp__claude-code-remote__create_session", {}),
            "tool_use",
          ),
          toolResult(
            "u1",
            "t1",
            JSON.stringify({
              ccr: { id: "session_01ChildFixtureSession000", title: "worker" },
            }),
          ),
          endReply("a2", "started"),
        ],
      ],
      shown: "r0",
    });
    env.runtime.listen(() => true);
    env.duringCopy = async () => {
      env.archived.add("thread-1");
    };

    await env.tick();

    expect(env.copyCalls).toBe(1);
    expect(env.children).toEqual([]);
    expect(env.observed).toEqual([]);
  });

  test("leaves a thread archived while the server's list was being read as archived", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    env.serverArchived = new Set();
    env.duringArchiveList = async () => {
      env.markArchived("thread-1", true);
    };

    await env.tick();

    expect(env.archived.has("thread-1")).toBe(true);
    expect(env.copyCalls).toBe(0);
  });

  test("leaves a thread unarchived while the server's list was being read as copied", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    env.archived.add("thread-1");
    env.serverArchived = new Set(["thread-1"]);
    env.duringArchiveList = async () => {
      env.markArchived("thread-1", false);
    };

    await env.tick();

    expect(env.archived.has("thread-1")).toBe(false);
    expect(env.copyCalls).toBe(1);
  });

  test("keeps the thread archived when the server lists it, without copying its session", async () => {
    const env = linked({ copies: [[prompt("p1", "hi")]], shown: "p1" });
    env.runtime.listen(() => true);
    env.serverArchived = new Set(["thread-1"]);

    await env.tick();

    expect(env.archived.has("thread-1")).toBe(true);
    expect(env.copyCalls).toBe(0);
    expect(env.events).toContainEqual({
      event: "claude_cloud",
      step: "archive_synced",
      archived: 1,
      unarchived: 0,
    });
  });

  test("resumes a thread the server no longer lists as archived", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    env.archived.add("thread-1");
    env.serverArchived = new Set();

    await env.tick();

    expect(env.archived.has("thread-1")).toBe(false);
    expect(env.copyCalls).toBe(1);
  });

  test("copies nothing until the server has listed its archived threads, then goes on", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    env.archiveListFailure = "ServerRequestNotSent";
    await env.tick();
    expect(env.copyCalls).toBe(0);
    expect(env.events).toContainEqual({
      event: "claude_cloud",
      step: "archive_sync_failed",
      error: "ServerRequestNotSent",
    });

    env.archiveListFailure = null;
    await env.tick();

    expect(env.copyCalls).toBe(1);
  });

  test("goes on with the archived threads it last read when the server cannot list them again", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    await env.tick();
    env.clock += 6 * 60_000;
    env.archiveListFailure = "ServerRequestUnanswered";

    await env.tick();

    expect(env.archiveListCalls).toBe(2);
    expect(env.copyCalls).toBe(2);
  });

  test("reads the server's archived threads again only after they have gone stale", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    await env.tick();
    await env.runtime.sendToSession(CLOUD_ID, "ask", "/work/tree");

    await env.tick();
    expect(env.archiveListCalls).toBe(1);
    await env.tick();

    expect(env.archiveListCalls).toBe(2);
  });
});

describe("createCloudRuntime child sessions", () => {
  const CHILD = "session_01ChildFixtureSession000";
  const started = (id: string) =>
    JSON.stringify({ ccr: { id, title: "worker" } });

  test("opens a chat for a session the linked one started after the app was shown, once", async () => {
    const env = linked({
      copies: [
        [
          prompt("p0", "earlier"),
          endReply("r0", "ok"),
          prompt("p1", "start a worker"),
          reply(
            "a1",
            "m1",
            toolUse("t1", "mcp__claude-code-remote__create_session", {}),
            "tool_use",
          ),
          toolResult("u1", "t1", started(CHILD)),
          endReply("a2", "started"),
        ],
      ],
      shown: "r0",
    });
    const turn = env.turn("start a worker");

    await env.runtime.run(turn.running);
    await env.tick();

    expect(env.children).toEqual([
      { parent: "thread-1", child: { sessionId: CHILD, title: "worker" } },
    ]);
  });

  test("opens nothing for the sessions a session started before /cloud linked it", async () => {
    const env = setup({
      copies: [
        [
          reply(
            "a1",
            "m1",
            toolUse("t1", "mcp__claude-code-remote__create_session", {}),
            "tool_use",
          ),
          toolResult("u1", "t1", started(CHILD)),
          endReply("a2", "started"),
        ],
      ],
    });
    const turn = env.turn(`/cloud ${CLOUD_ID}`);

    await env.runtime.run(turn.running);
    await env.tick();

    expect(env.links).toHaveLength(1);
    expect(env.children).toEqual([]);
  });

  test("tries a chat the app did not open again on a later copy", async () => {
    const env = linked({
      copies: [
        [
          prompt("p0", "earlier"),
          endReply("r0", "ok"),
          reply(
            "a1",
            "m1",
            toolUse("t1", "mcp__claude-code-remote__create_session", {}),
            "tool_use",
          ),
          toolResult("u1", "t1", started(CHILD)),
          endReply("a2", "started"),
        ],
      ],
      shown: "r0",
    });
    env.childOutcomes.push("not_sent");
    env.runtime.listen(() => true);

    await env.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await env.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(env.children.map((opened) => opened.child.sessionId)).toEqual([
      CHILD,
      CHILD,
    ]);
  });

  test.each([
    { name: "not sent", outcome: "not_sent", tries: 2 },
    { name: "without a project", outcome: "no_project", tries: 2 },
    { name: "of unknown result", outcome: "unknown", tries: 1 },
  ])(
    "tries a chat the app answered $name again only when none may exist, after a turn moved the shown position past it",
    async ({ outcome, tries }) => {
      const env = linked({
        copies: [
          [
            prompt("p0", "earlier"),
            endReply("r0", "ok"),
            prompt("p1", "start a worker"),
            reply(
              "a1",
              "m1",
              toolUse("t1", "mcp__claude-code-remote__create_session", {}),
              "tool_use",
            ),
            toolResult("u1", "t1", started(CHILD)),
            endReply("a2", "started"),
          ],
        ],
        shown: "r0",
      });
      env.childOutcomes.push(outcome);
      env.runtime.listen(() => true);

      await env.runtime.run(env.turn("start a worker").running);
      await settle();
      expect(env.cloudOf("thread-1")?.shown).toBe("a2");
      await env.tick();
      await settle();
      await env.tick();
      await settle();

      expect(env.children.map((opened) => opened.child.sessionId)).toEqual(
        Array(tries).fill(CHILD),
      );
    },
  );

  test("leaves a session started before the app was shown to the user", async () => {
    const env = linked({
      copies: [
        [
          reply(
            "a1",
            "m1",
            toolUse("t1", "mcp__claude-code-remote__create_session", {}),
            "tool_use",
          ),
          toolResult("u1", "t1", started(CHILD)),
          endReply("a2", "started"),
          prompt("p1", "hi"),
          endReply("a3", "hello"),
        ],
      ],
      shown: "a2",
    });
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(env.children).toEqual([]);
  });
});

describe("createCloudRuntime /cloud", () => {
  test("links an empty thread to the session, then replays its conversation after the reply", async () => {
    const env = setup({
      copies: [[prompt("p1", "hello"), endReply("r1", "hi")]],
    });
    const turn = env.turn(`/cloud https://claude.ai/code/${CLOUD_ID}?from=cli`);

    await env.runtime.run(turn.running);

    expect(env.links).toEqual([
      {
        threadId: "thread-1",
        cloud: { sessionId: CLOUD_ID, shown: "r1" },
        copy: "copy-1",
      },
    ]);
    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts().at(-1)).toContain("now shows the Cloud session.");
    expect(env.sent).toEqual([{ replayOf: "copy-1" }]);
    expect(env.picked).toEqual(["thread-1"]);
    expect(env.events).toContainEqual({
      event: "claude_cloud",
      step: "linked",
    });
  });

  test("starts a Cloud session for a request typed after /cloud in the chat's folder, then links the chat to it", async () => {
    const env = setup({ copies: [[]] });
    const turn = env.turn("/cloud README の誤字を直して\nPR は作らない");

    await env.runtime.run(turn.running);
    await settle();

    expect(env.started).toEqual([
      { request: "README の誤字を直して\nPR は作らない", cwd: "/work/tree" },
    ]);
    expect(env.links.map((link) => link.cloud.sessionId)).toEqual([CLOUD_ID]);
    expect(env.renames.map((renamed) => renamed.name)).toEqual([
      "☁️ README の誤字",
    ]);
    expect(turn.texts().at(-1)).toContain("now shows the Cloud session");
    expect(env.innerRuns).toEqual([]);
  });

  test("starts a Cloud session for a request sent with the set /cloud skill in an empty chat, without the skill's link and without Claude", async () => {
    const env = setup({ copies: [[]] });
    const turn = env.turn(
      `${CLOUD_SKILL_LINK} README の誤字を直して\nPR は作らない`,
    );

    await env.runtime.run(turn.running);
    await settle();

    expect(env.started).toEqual([
      { request: "README の誤字を直して\nPR は作らない", cwd: "/work/tree" },
    ]);
    expect(env.links.map((link) => link.cloud.sessionId)).toEqual([CLOUD_ID]);
    expect(env.renames.map((renamed) => renamed.name)).toEqual([
      "☁️ README の誤字",
    ]);
    expect(env.innerRuns).toEqual([]);
  });

  test.each([
    { name: "id", argument: CLOUD_ID },
    { name: "URL", argument: `https://claude.ai/code/${CLOUD_ID}` },
  ])(
    "links an empty chat to the session whose $name is sent with the set /cloud skill",
    async ({ argument }) => {
      const env = setup({
        copies: [[prompt("p1", "hello"), endReply("r1", "hi")]],
      });

      await env.runtime.run(
        env.turn(`${CLOUD_SKILL_LINK} ${argument}`).running,
      );

      expect(env.started).toEqual([]);
      expect(env.links.map((link) => link.cloud.sessionId)).toEqual([CLOUD_ID]);
      expect(env.innerRuns).toEqual([]);
    },
  );

  test("passes a skill on to Claude when no skill is set as /cloud, as by default", async () => {
    const env = setup({ copies: [], cloudSkills: [] });

    await env.runtime.run(
      env.turn(`${CLOUD_SKILL_LINK} README の誤字を直して`).running,
    );

    expect(env.started).toEqual([]);
    expect(env.links).toEqual([]);
    expect(env.innerRuns).toEqual(["turn-1"]);
  });

  test("refuses the set /cloud skill sent alone in an empty chat as it refuses /cloud alone", async () => {
    const env = setup({ copies: [] });
    const turn = env.turn(`${CLOUD_SKILL_LINK}\n`);

    await env.runtime.run(turn.running);

    expect(env.started).toEqual([]);
    expect(env.innerRuns).toEqual([]);
    expect(turn.texts().at(-1)).toContain("Send /cloud followed by");
  });

  test.each([
    {
      name: "the set /cloud skill in a chat that holds a conversation",
      text: `${CLOUD_SKILL_LINK} README の誤字を直して`,
      held: true,
    },
    {
      name: "another skill in an empty chat",
      text: "[$fix-typos](/skills/fix-typos/SKILL.md) README の誤字を直して",
      held: false,
    },
  ])(
    "passes $name on to Claude, starting no session",
    async ({ text, held }) => {
      const env = setup({ copies: [] });
      if (held) env.sessionIds.set("thread-1", "local-1");

      await env.runtime.run(env.turn(text).running);

      expect(env.started).toEqual([]);
      expect(env.links).toEqual([]);
      expect(env.innerRuns).toEqual(["turn-1"]);
    },
  );

  test("says when the Cloud session for a request could not start", async () => {
    const env = setup({ copies: [] });
    env.startAnswer = Result.err({ message: "Not logged in" });
    const turn = env.turn("/cloud README の誤字を直して");

    await env.runtime.run(turn.running);

    expect(turn.texts().at(-1)).toContain(
      "could not be started: Not logged in",
    );
    expect(env.links).toEqual([]);
  });

  test("refuses a link that names no session, rather than starting one for it", async () => {
    const env = setup({ copies: [] });
    const turn = env.turn("/cloud https://example.com/x");

    await env.runtime.run(turn.running);

    expect(env.started).toEqual([]);
    expect(turn.texts().at(-1)).toContain("Send /cloud followed by");
  });

  test.each([
    {
      name: "a request another chat sent",
      text: "/cloud do it",
      options: { delegatedBy: "create_thread" as const },
      held: false,
    },
    {
      name: "a message typed in a chat that holds a conversation",
      text: "/cloud also update the docs",
      options: {},
      held: true,
    },
  ])(
    "passes $name on as a message, starting no session",
    async ({ text, options, held }) => {
      const env = setup({ copies: [] });
      if (held) env.sessionIds.set("thread-1", "local-1");
      const turn = env.turn(text, options);

      await env.runtime.run(turn.running);

      expect(env.started).toEqual([]);
      expect(env.innerRuns).toEqual(["turn-1"]);
    },
  );

  test("starts no session for a request with images, which a Cloud session cannot take", async () => {
    const env = setup({ copies: [] });
    const turn = env.turn("/cloud 添付のデザインを実装して", {
      images: [{ path: "/tmp/design.png" }],
    });

    await env.runtime.run(turn.running);

    expect(env.started).toEqual([]);
    expect(turn.failure?._tag).toBe("CloudInputUnsupported");
  });

  test("names the session it started when the chat cannot show it, so it can be linked later", async () => {
    const env = setup({ copies: [] });
    env.copyFailure = "teleport failed";
    const turn = env.turn("/cloud README の誤字を直して");

    await env.runtime.run(turn.running);

    expect(turn.texts().at(-1)).toContain(`/cloud ${CLOUD_ID}`);
    expect(env.links).toEqual([]);
  });

  test("links a chat another chat opened with /cloud as its first message", async () => {
    const env = setup({
      copies: [[prompt("p1", "hello"), endReply("r1", "hi")]],
    });
    const turn = env.turn(`/cloud ${CLOUD_ID}`, {
      delegatedBy: "create_thread",
    });

    await env.runtime.run(turn.running);

    expect(env.links.map((link) => link.cloud.sessionId)).toEqual([CLOUD_ID]);
    expect(env.innerRuns).toEqual([]);
    expect(env.renames).toEqual([]);
  });

  test("marks a chat linked by a typed /cloud as Cloud, named after the session's first prompt", async () => {
    const env = setup({
      copies: [[prompt("p1", "README を\n  要約して"), endReply("r1", "hi")]],
    });

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    await settle();

    expect(env.renames).toEqual([
      { threadId: "thread-1", name: "☁️ README を 要約して" },
    ]);
  });

  test.each([
    {
      name: "a long first prompt is cut",
      copy: [prompt("p1", "x".repeat(80)), endReply("r1", "hi")],
      expected: `☁️ ${"x".repeat(59)}…`,
    },
    {
      name: "an emoji sits where a long first prompt is cut",
      copy: [
        prompt("p1", `${"x".repeat(58)}👨‍👩‍👧${"y".repeat(20)}`),
        endReply("r1", "hi"),
      ],
      expected: `☁️ ${"x".repeat(58)}👨‍👩‍👧…`,
    },
    {
      name: "a session with no prompt yet is named by its id",
      copy: [],
      expected: `☁️ ${CLOUD_ID}`,
    },
  ])("names a marked chat when $name", async ({ copy, expected }) => {
    const env = setup({ copies: [[...copy]] });

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    await settle();

    expect(env.renames.map((renamed) => renamed.name)).toEqual([expected]);
  });

  test("keeps the link and logs when the app does not rename the chat", async () => {
    const env = setup({
      copies: [[prompt("p1", "hello"), endReply("r1", "hi")]],
    });
    env.renameFails = true;

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    await settle();

    expect(env.links.map((link) => link.cloud.sessionId)).toEqual([CLOUD_ID]);
    expect(env.events).toContainEqual({
      event: "claude_cloud",
      step: "thread_not_renamed",
      error: "AppRequestFailed",
    });
  });

  test("links a chat another chat opened when the app also sends the prompt as the message's text", async () => {
    const env = setup({
      copies: [[prompt("p1", "hello"), endReply("r1", "hi")]],
    });
    const turn = env.turn(`/cloud ${CLOUD_ID}`, {
      delegatedBy: "create_thread",
    });
    turn.running.input = {
      ...turn.running.input,
      items: [{ type: "text", text: `/cloud ${CLOUD_ID}`, text_elements: [] }],
      text: `${turn.running.input.text}\n/cloud ${CLOUD_ID}`,
    };

    await env.runtime.run(turn.running);

    expect(env.links.map((link) => link.cloud.sessionId)).toEqual([CLOUD_ID]);
    expect(env.innerRuns).toEqual([]);
  });

  test("links a chat another chat opened when its prompt arrives as <prompt>", async () => {
    const env = setup({
      copies: [[prompt("p1", "hello"), endReply("r1", "hi")]],
    });
    const turn = env.turn(`/cloud ${CLOUD_ID}`, {
      delegatedBy: "create_thread",
    });
    const wrapped = `<codex_delegation>\n  <source_thread_id>th-codex</source_thread_id>\n  <prompt>/cloud ${CLOUD_ID}</prompt>\n</codex_delegation>`;
    turn.running.input = {
      ...turn.running.input,
      toolOutput: {
        name: "create_thread",
        namespace: "codex_app",
        output: wrapped,
      },
      text: wrapped,
    };

    await env.runtime.run(turn.running);

    expect(env.links.map((link) => link.cloud.sessionId)).toEqual([CLOUD_ID]);
  });

  test("passes a /cloud another chat sent to an open chat to Claude", async () => {
    const env = setup({ copies: [] });
    const turn = env.turn(`/cloud ${CLOUD_ID}`, {
      delegatedBy: "send_message_to_thread",
    });

    await env.runtime.run(turn.running);

    expect(env.links).toEqual([]);
    expect(env.innerRuns).toEqual(["turn-1"]);
  });

  test.each([
    {
      name: "a session id that is malformed",
      text: "/cloud session_nope",
      prepare: () => {},
      expected: "Send /cloud followed by",
    },
    {
      name: "a thread that already holds a conversation",
      text: `/cloud ${CLOUD_ID}`,
      prepare: (env: Env) => {
        env.sessionIds.set("thread-1", "local-1");
      },
      expected: "already holds a conversation",
    },
    {
      name: "a session another thread shows",
      text: `/cloud ${CLOUD_ID}`,
      prepare: (env: Env) => {
        env.owners.set(CLOUD_ID, "thread-9");
      },
      expected: "already shown in another thread",
    },
  ])("refuses $name without copying", async ({ text, prepare, expected }) => {
    const env = setup({ copies: [[prompt("p1", "hello")]] });
    prepare(env);
    const turn = env.turn(text);

    await env.runtime.run(turn.running);

    expect(turn.texts().at(-1)).toContain(expected);
    expect(env.copyCalls).toBe(0);
    expect(env.links).toEqual([]);
  });

  test("removes the copy when the link cannot be saved", async () => {
    const env = setup({ copies: [[prompt("p1", "hello")]] });
    env.linkFails = true;

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);

    expect(env.discarded).toEqual(["copy-1"]);
    expect(env.sent).toEqual([]);
  });

  test("tells why a session could not be copied and leaves the thread unlinked", async () => {
    const env = setup({ copies: [] });
    env.copyFailure = "Session not found";
    const turn = env.turn(`/cloud ${CLOUD_ID}`);

    await env.runtime.run(turn.running);

    expect(turn.texts().at(-1)).toContain(
      "could not be copied: Session not found",
    );
    expect(env.links).toEqual([]);
  });
});

describe("createCloudRuntime turns", () => {
  test("sends the message and shows the reply until Claude ends its turn", async () => {
    const env = linked({
      copies: [
        [prompt("p0", "earlier"), endReply("r0", "ok")],
        [
          prompt("p0", "earlier"),
          endReply("r0", "ok"),
          prompt("p1", "fix the test"),
          reply(
            "a1",
            "m1",
            toolUse("t1", "Bash", { command: "bun test" }),
            "tool_use",
          ),
        ],
        [
          prompt("p0", "earlier"),
          endReply("r0", "ok"),
          prompt("p1", "fix the test"),
          reply(
            "a1",
            "m1",
            toolUse("t1", "Bash", { command: "bun test" }),
            "tool_use",
          ),
          toolResult("t1r", "t1", "1 pass"),
          endReply("a2", "fixed it"),
        ],
      ],
      shown: "r0",
    });
    const turn = env.turn("fix the test");

    await env.runtime.run(turn.running);

    expect(env.sends).toEqual([{ cloud: CLOUD_ID, text: "fix the test" }]);
    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts()).toEqual(["fixed it"]);
    expect(env.events).toContainEqual({
      event: "claude_cloud",
      step: "sent",
      ms: 0,
    });
    expect(turn.itemTypes()).toContain("commandExecution");
    expect(env.runtime.recordOf("thread-1", "turn-1")).toBe("p1");
    expect(env.cloudOf("thread-1")).toEqual({
      sessionId: CLOUD_ID,
      shown: "a2",
    });
    expect(env.sessionIds.get("thread-1")).toBe("copy-3");
    // copy-4 was started before the reply's copy ended and is removed unread.
    expect([...env.discarded].sort()).toEqual([
      "copy-0",
      "copy-1",
      "copy-2",
      "copy-4",
    ]);
  });

  test("finds its prompt only after where the app was shown, so an earlier same text is not taken", async () => {
    const env = linked({
      copies: [
        [
          prompt("p0", "continue"),
          endReply("r0", "old answer"),
          prompt("p1", "continue"),
          endReply("r1", "new answer"),
        ],
      ],
      shown: "r0",
    });
    const turn = env.turn("continue");

    await env.runtime.run(turn.running);

    expect(turn.texts()).toEqual(["new answer"]);
    expect(env.runtime.recordOf("thread-1", "turn-1")).toBe("p1");
  });

  test("forgets the record a finished turn named once the thread is archived", async () => {
    const env = linked({
      copies: [[prompt("p1", "continue"), endReply("a1", "done")]],
      shown: null,
    });
    await env.runtime.run(env.turn("continue").running);
    expect(env.runtime.recordOf("thread-1", "turn-1")).toBe("p1");

    env.runtime.forgetThread("thread-1", "archived");

    expect(env.runtime.recordOf("thread-1", "turn-1")).toBeNull();
  });

  test("shows what the session did since the app was last shown, such as a reply running when the chat was linked", async () => {
    const env = linked({
      copies: [
        [
          prompt("p0", "summarize"),
          endReply("a0", "summary"),
          prompt("p1", "how is it"),
          endReply("a1", "fine"),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("how is it");

    await env.runtime.run(turn.running);

    expect(turn.userTexts()).toEqual(["summarize"]);
    expect(turn.texts()).toEqual(["summary", "fine"]);
  });

  test("resolves every picked skill in Cloud and recognizes the sent prompt", async () => {
    const sent =
      "$format-report (read ~/.claude/skills/format-report/SKILL.md) $check-report (read ~/.claude/skills/check-report/SKILL.md) work";
    const env = linked({
      copies: [[prompt("p1", sent), endReply("a1", "done")]],
      shown: null,
    });
    const turn = env.turn(
      "[$format-report](/local/skills/format-report/SKILL.md) [$check-report](/local/skills/check-report/SKILL.md) work",
    );

    await env.runtime.run(turn.running);

    expect(env.sends.map((item) => item.text)).toEqual([sent]);
    expect(turn.userTexts()).toEqual([]);
    expect(turn.texts()).toEqual(["done"]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test("waits for the reply's text when a copy marks its thinking as the end of the turn", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi"), reply("a1", "m1", thinking("hmm"), "end_turn")],
        [
          prompt("p1", "hi"),
          reply("a1", "m1", thinking("hmm"), "end_turn"),
          endReply("a2", "hello"),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.texts()).toEqual(["hello"]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test("recognizes a picked skill sent as a steer", async () => {
    const sent =
      "$format-report (read ~/.claude/skills/format-report/SKILL.md) work";
    const env = linked({
      copies: [
        [prompt("p1", "first"), endReply("a1", "one")],
        [
          prompt("p1", "first"),
          endReply("a1", "one"),
          prompt("p2", sent),
          endReply("a2", "done"),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("first");
    const steered = createGate();
    env.wait = () => steered.promise;
    const running = env.runtime.run(turn.running);
    await env.untilSent(1);

    const refusal = await env.runtime.steer(turn.running, {
      text: "[$format-report](/local/skills/format-report/SKILL.md) work",
      images: [],
    });
    steered.open();
    await running;

    expect(refusal).toBeNull();
    expect(env.sends.map((item) => item.text)).toEqual(["first", sent]);
    expect(turn.userTexts()).toEqual([]);
    expect(turn.texts()).toEqual(["one", "done"]);
  });

  test("waits for a message sent while it runs and shows a prompt typed elsewhere", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "first"), endReply("a1", "one")],
        [
          prompt("p1", "first"),
          endReply("a1", "one"),
          prompt("p2", "second"),
          prompt("p3", "typed on claude.ai"),
          endReply("a2", "two"),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("first");
    const steered = createGate();
    env.wait = () => steered.promise;
    const running = env.runtime.run(turn.running);
    await env.untilSent(1);

    const refusal = await env.runtime.steer(turn.running, {
      text: "second",
      images: [],
    });
    steered.open();
    await running;

    expect(refusal).toBeNull();
    expect(env.sends.map((sent) => sent.text)).toEqual(["first", "second"]);
    expect(turn.texts()).toEqual(["one", "two"]);
    expect(turn.userTexts()).toEqual(["typed on claude.ai"]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test.each([
    {
      name: "a refused send fails the turn",
      answer: Result.err(new CloudSendRejected({ message: "archived" })),
      tag: "CloudSendRejected",
      unknown: false,
    },
    {
      name: "a send that may have landed marks the outcome unknown",
      answer: Result.err(new CloudSendUnknown({ message: "timeout" })),
      tag: "CloudSendUnknown",
      unknown: true,
    },
  ])("$name without copying", async ({ answer, tag, unknown }) => {
    const env = linked({ copies: [], shown: null });
    env.sendAnswer = answer;
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.failure?._tag).toBe(tag);
    expect(turn.outcomeUnknown).toBe(unknown);
    expect(env.copyCalls).toBe(0);
  });

  test.each([
    { name: "an image", images: [{ path: "/tmp/a.png" }], compaction: false },
    { name: "a compaction", images: [], compaction: true },
  ])("refuses $name before sending", async ({ images, compaction }) => {
    const env = linked({ copies: [], shown: null });
    const turn = env.turn("hi", { images, compaction });

    await env.runtime.run(turn.running);

    expect(turn.failure?._tag).toBe("CloudInputUnsupported");
    expect(env.sends).toEqual([]);
  });

  test.each([
    {
      name: "the turn is stopped",
      stop: (env: Env, turn: FakeTurn) =>
        env.runtime.interrupt(turn.running, false),
    },
    { name: "the bridge closes", stop: (env: Env) => env.runtime.closeAll() },
  ])(
    "stops waiting when $name and says the session keeps working",
    async ({ stop }) => {
      const env = linked({ copies: [], shown: null });
      env.wait = (woken) => woken;
      const turn = env.turn("hi");
      const running = env.runtime.run(turn.running);
      await env.untilSent(1);

      stop(env, turn);
      await running;

      expect(turn.outcome).toEqual({ status: "interrupted" });
      expect(turn.texts().at(-1)).toContain("keeps working");
      expect(env.copyCalls).toBe(0);
    },
  );

  test("does not send a turn stopped while it waited to start", async () => {
    const env = linked({ copies: [], shown: null });
    const turn = env.turn("hi");
    turn.stop();

    await env.runtime.run(turn.running);

    expect(env.sends).toEqual([]);
    expect(turn.outcome).toEqual({ status: "interrupted" });
  });

  test("stops after the send when the turn was stopped while sending", async () => {
    const env = linked({ copies: [], shown: null });
    const turn = env.turn("hi");
    env.duringSend = async () => {
      turn.stop();
    };

    await env.runtime.run(turn.running);

    expect(env.sends.map((sent) => sent.text)).toEqual(["hi"]);
    expect(turn.outcome).toEqual({ status: "interrupted" });
    expect(env.copyCalls).toBe(0);
  });

  test("keeps waiting for a message whose send has not answered when the first reply ends", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "first"), endReply("a1", "one")],
        [prompt("p1", "first"), endReply("a1", "one")],
        [
          prompt("p1", "first"),
          endReply("a1", "one"),
          prompt("p2", "second"),
          endReply("a2", "two"),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("first");
    let answerSecond = () => {};
    const steered = createGate();
    env.wait = () => steered.promise;
    const running = env.runtime.run(turn.running);
    await env.untilSent(1);
    env.duringSend = (text) =>
      text === "second"
        ? new Promise<void>((resolve) => {
            answerSecond = resolve;
          })
        : Promise.resolve();

    const steering = env.runtime.steer(turn.running, {
      text: "second",
      images: [],
    });
    steered.open();
    await env.untilCopied(2);
    expect(turn.outcome).toBeNull();
    answerSecond();
    await steering;
    await running;

    expect(turn.texts()).toEqual(["one", "two"]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test.each<{
    name: string;
    answer: SendAnswer;
    expected: {
      refusal: Awaited<ReturnType<Env["runtime"]["steer"]>>;
      unknown: boolean;
      texts: string[];
    };
  }>([
    {
      name: "a message that may have reached the session",
      answer: Result.err(new CloudSendUnknown({ message: "timeout" })),
      expected: {
        refusal: null,
        unknown: true,
        texts: [refusalMessage("cloud_send_unknown"), "one"],
      },
    },
    {
      name: "a message the session refused",
      answer: Result.err(new CloudSendRejected({ message: "archived" })),
      expected: { refusal: "cloud_not_sent", unknown: false, texts: ["one"] },
    },
  ])(
    "settles $name as its send went and stops waiting for it",
    async ({ answer, expected }) => {
      const env = linked({
        copies: [[prompt("p1", "first"), endReply("a1", "one")]],
        shown: null,
      });
      const turn = env.turn("first");
      const steered = createGate();
      env.wait = () => steered.promise;
      const running = env.runtime.run(turn.running);
      await env.untilSent(1);
      env.sendQueue.push(answer);

      const refusal = await env.runtime.steer(turn.running, {
        text: "second",
        images: [],
      });
      steered.open();
      await running;

      expect({
        refusal,
        unknown: turn.outcomeUnknown,
        texts: turn.texts(),
      }).toEqual(expected);
      expect(turn.outcome).toEqual({ status: "completed" });
    },
  );

  test("keeps the previous copy while the new one could not be saved", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("a1", "ok")]],
      shown: null,
    });
    env.saveFails = true;
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(env.discarded).toEqual([]);
  });

  test("ends the wait at the limit saying the session's state cannot be told, with the tool it last ran, and leaves later replies to the idle copies", async () => {
    const env = linked({
      copies: [
        [
          prompt("p1", "long job"),
          reply("a1", "m1", toolUse("t1", "Bash", {}), "tool_use"),
        ],
      ],
      shown: null,
      waitLimitMs: 0,
    });
    const turn = env.turn("long job");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts().at(-1)).toContain(
      "cannot tell what the Cloud session is doing",
    );
    expect(turn.texts().at(-1)).toContain("last running `Bash`");
  });

  test("ends the turn once the session asks a question, showing it and how to answer", async () => {
    const env = linked({
      copies: [[prompt("p1", "fix it"), askQuestion("a1", "q1")]],
      shown: null,
    });
    const turn = env.turn("fix it");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts().at(-1)).toContain(
      "**Pick**: Which one?\n- first\n- second",
    );
    expect(turn.texts().at(-1)).toContain("Reply here to answer");
    expect(env.events).toContainEqual({
      event: "claude_cloud",
      step: "handed_back",
      state: "awaiting_input",
    });
  });

  test("takes a message sent while the session waits on its question as the answer, then follows the reply", async () => {
    const asked = [prompt("p1", "fix it"), askQuestion("a1", "q1")];
    const env = linked({
      copies: [
        asked,
        [
          ...asked,
          toolResult(
            "r1",
            "q1",
            'The user answered: "Which one?"="second". Read the answers carefully.',
          ),
          endReply("a2", "went with the second"),
        ],
      ],
      shown: "a1",
    });
    const turn = env.turn("second");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts()).toEqual(["went with the second"]);
  });

  test("ends a turn the session was stopped in on claude.ai as interrupted", async () => {
    const env = linked({
      copies: [
        [
          prompt("p1", "fix it"),
          reply("a1", "m1", toolUse("t1", "Bash", {}), "tool_use"),
          prompt("i1", "[Request interrupted by user]"),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("fix it");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "interrupted" });
    expect(turn.texts().at(-1)).toContain("stopped on claude.ai");
  });

  test("fails a turn the session ended on an API error, after showing the error", async () => {
    const env = linked({
      copies: [[prompt("p1", "fix it"), apiError("e1")]],
      shown: null,
    });
    const turn = env.turn("fix it");

    await env.runtime.run(turn.running);

    expect(turn.texts()).toEqual(["Login expired · Please run /login"]);
    expect(turn.failure?._tag).toBe("CloudSessionErrored");
    expect(turn.outcome).toBeNull();
  });

  test("after the first copy, starts a copy every 1.5 seconds for 20 seconds, then waits 3 seconds between copies until a minute, then 10 seconds", async () => {
    const env = linked({
      copies: [
        [
          prompt("p1", "long job"),
          reply("a1", "m1", text("working"), "tool_use"),
        ],
      ],
      shown: null,
      waitLimitMs: 90_000,
    });
    // Copies take no time here, so the waits alone show when each copy starts.
    env.copyMs = 0;
    const turn = env.turn("long job");

    await env.runtime.run(turn.running);

    // A copy that ends at once still leaves 1.5 seconds before the next one starts.
    expect(env.waits).toEqual([
      0,
      ...Array<number>(14).fill(1_500),
      ...Array<number>(13).fill(3_000),
      ...Array<number>(3).fill(10_000),
    ]);
  });

  test("fails once copies have kept failing for 20 seconds, saying the message was delivered", async () => {
    const env = linked({ copies: [], shown: null });
    env.copyFailure = "network down";
    env.copyMs = 0;
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.failure?._tag).toBe("CloudCopyFailed");
    expect(turn.failure?.message).toContain("reached the Cloud session");
    // No copy has worked, so none overlap; each waits 3 seconds, and the first at least 20 seconds after the first failure ends the turn.
    expect(env.clock - 1_000).toBe(21_000);
    expect(env.waits).toEqual([0, ...Array<number>(7).fill(3_000)]);
  });

  test("shows a copy as soon as it ends while an older one still runs, then drops the older one", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi")],
        [prompt("p1", "hi")],
        [prompt("p1", "hi"), endReply("a1", "ok")],
      ],
      shown: null,
    });
    let release = () => {};
    env.duringCopy = (call) =>
      call === 2
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.texts()).toEqual(["ok"]);
    expect(turn.outcome).toEqual({ status: "completed" });
    expect(env.sessionIds.get("thread-1")).toBe("copy-3");
    release();
    await env.untilDiscarded("copy-2");
  });

  test("keeps 1.5 seconds between copy starts while an older copy still runs", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi")],
        [prompt("p1", "hi")],
        [prompt("p1", "hi")],
        [prompt("p1", "hi"), endReply("a1", "ok")],
      ],
      shown: null,
    });
    env.copyMs = 0;
    // A wait ends after a copy that ends at once, so the copy is read before the next one is due.
    env.wait = () => new Promise((resolve) => setTimeout(resolve, 0));
    const starts: number[] = [];
    let release = () => {};
    env.duringCopy = (call) => {
      starts.push(env.clock);
      return call === 2
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
    };

    const turn = env.turn("hi");

    await env.runtime.run(turn.running);
    release();

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(
      starts.slice(1).map((at, index) => at - (starts[index] ?? 0)),
    ).toEqual([1_500, 1_500, 1_500]);
  });

  test("drops a copy that ends after a newer one was shown, while the turn goes on", async () => {
    const working = reply("a1", "m1", text("working"), "tool_use");
    const more = reply("a2", "m2", text("more"), "tool_use");
    const env = linked({
      copies: [
        [prompt("p1", "hi"), working],
        [prompt("p1", "hi")],
        [prompt("p1", "hi"), working, more],
        [prompt("p1", "hi"), working, more, endReply("a3", "done")],
      ],
      shown: null,
    });
    let release = () => {};
    env.duringCopy = (call) => {
      if (call === 2)
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      // The older copy ends while the newest one still runs.
      if (call === 4) {
        release();
        return new Promise<void>((resolve) => setTimeout(resolve, 5));
      }

      return Promise.resolve();
    };

    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.texts()).toEqual(["working", "more", "done"]);
    expect(turn.userTexts()).toEqual([]);
    expect(env.discarded).toContain("copy-2");
  });

  test("takes a compacted session from a copy that does not overlap", async () => {
    const env = linked({
      copies: [[], [prompt("p1", "hi"), endReply("a1", "ok")]],
      shown: "gone",
    });
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.texts()).toEqual(["ok"]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test("drops an overlapping copy that lacks what was already shown", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "hi"), reply("a1", "m1", text("working"), "tool_use")],
        [prompt("p1", "hi"), reply("a1", "m1", text("working"), "tool_use")],
        [prompt("p1", "hi")],
        [
          prompt("p1", "hi"),
          reply("a1", "m1", text("working"), "tool_use"),
          endReply("a2", "done"),
        ],
      ],
      shown: null,
    });
    let release = () => {};
    env.duringCopy = (call) =>
      call === 2
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);
    release();
    await env.untilDiscarded("copy-2");

    expect(turn.texts()).toEqual(["working", "done"]);
    expect(turn.outcome).toEqual({ status: "completed" });
    expect(env.discarded).toContain("copy-3");
    expect(env.cloudOf("thread-1")?.shown).toBe("a2");
  });

  test.each([
    {
      name: "did not report its turns",
      stopped: "unchecked" as const,
      step: "copy_unchecked",
    },
    {
      name: "ran a model turn",
      stopped: "ran_model" as const,
      step: "copy_ran_model",
    },
  ])("stops copying a thread whose copy $name", async ({ stopped, step }) => {
    const env = linked({ copies: [[prompt("p1", "hi")]], shown: null });
    env.copyStop = stopped;
    const turn = env.turn("hi");

    await env.runtime.run(turn.running);

    expect(turn.failure?._tag).toBe("CloudCopyFailed");
    expect(env.copyCalls).toBe(1);
    expect(env.events).toContainEqual({ event: "claude_cloud", step });
  });

  test("keeps copying soon after a reply, so what the session does next by itself appears without the idle wait", async () => {
    const at = "2026-11-01T00:00:00Z";
    const replied = [prompt("p1", "hi", at), endReply("a1", "waiting")];
    const env = linked({
      copies: [
        replied,
        [
          ...replied,
          prompt("p2", "background task done", at),
          reply("a2", "m2", text("LGTM"), "end_turn", at),
        ],
      ],
      shown: null,
    });
    env.clock = Date.parse(at);
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    await env.runtime.run(env.turn("hi").running);

    await env.tick();

    expect(env.planned.slice(0, 2)).toEqual([15_000, 10_000]);
    expect(env.ownStarts).toEqual(["thread-1"]);
  });

  test("waits the idle wait, without copying, once a thread is halted", async () => {
    const env = linked({ copies: [[prompt("p1", "hi")]], shown: null });
    env.copyStop = "ran_model";
    env.runtime.listen(() => true);
    await env.runtime.run(env.turn("hi").running);

    await env.tick();
    await env.tick();

    expect(env.copyCalls).toBe(1);
    expect(env.planned).toEqual([15_000, 300_000, 300_000]);
  });

  test("waits for a message sent while the finished reply's copy was saved", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "first"), endReply("a1", "one")],
        [
          prompt("p1", "first"),
          endReply("a1", "one"),
          prompt("p2", "second"),
          endReply("a2", "two"),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("first");
    let steered: Promise<unknown> = Promise.resolve();
    env.duringSave = () => {
      env.duringSave = () => {};
      steered = env.runtime.steer(turn.running, { text: "second", images: [] });
    };

    await env.runtime.run(turn.running);
    await steered;

    expect(env.sends.map((sent) => sent.text)).toEqual(["first", "second"]);
    expect(turn.texts()).toEqual(["one", "two"]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test("passes a thread with no Cloud session to the runtime it wraps", async () => {
    const env = setup({ copies: [] });
    const turn = env.turn("hello");

    await env.runtime.run(turn.running);

    expect(env.innerRuns).toEqual(["turn-1"]);
    expect(env.sends).toEqual([]);
  });
});

describe("createCloudRuntime idle copies", () => {
  test("opens a turn of Claude's own for what the session did while no turn waited", async () => {
    const env = linked({
      copies: [
        [
          prompt("p1", "first"),
          endReply("a1", "one"),
          endReply("a2", "more on its own"),
        ],
      ],
      shown: "a1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.texts()).toEqual(["more on its own"]);
    expect(turn.outcome).toEqual({ status: "completed" });
    expect(env.cloudOf("thread-1")?.shown).toBe("a2");
    expect(env.copyCalls).toBe(1);
  });

  test("ends Claude's own turn when the session waits for a message it scheduled, saying it goes on by itself, then shows what it does once the message comes", async () => {
    const SEND_LATER = "mcp__claude-code-remote__send_later";
    const waiting = [
      prompt("p1", "first"),
      endReply("a1", "one"),
      reply(
        "a2",
        "m2",
        toolUse("t1", SEND_LATER, { delay_minutes: 30, message: "check CI" }),
        "tool_use",
        "2026-11-01T00:00:00Z",
      ),
      toolResult("r1", "t1", '{"trigger_id":"trig_01Abc"}'),
      endReply("a3", "will check later"),
    ];
    const env = linked({
      copies: [
        waiting,
        waiting,
        [
          ...waiting,
          prompt("p2", "check CI", "2026-11-01T00:30:00Z"),
          endReply("a5", "CI passed"),
        ],
      ],
      shown: "a1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    const ownTurn = async () => {
      await env.tick();
      const turn = env.turn("", { startedBy: "claude" });
      await env.runtime.run(turn.running);
      return turn;
    };

    const scheduled = await ownTurn();
    await env.tick();
    const waitedWhileScheduled = env.planned.at(-1);
    const resumed = await ownTurn();

    expect(scheduled.texts()).toEqual([
      "will check later",
      expect.stringContaining("will go on by itself"),
    ]);
    expect(scheduled.outcome).toEqual({ status: "completed" });
    expect(env.ownStarts).toEqual(["thread-1", "thread-1"]);
    expect(resumed.userTexts()).toEqual(["check CI"]);
    expect(resumed.texts()).toEqual(["CI passed"]);
    expect(env.cloudOf("thread-1")?.shown).toBe("a5");
    expect(waitedWhileScheduled).toBe(30_000);
  });

  test("says once that a tool call with no result for a minute may wait for permission on claude.ai, then follows its result", async () => {
    const calling = [
      prompt("p1", "add the repo"),
      reply(
        "a1",
        "m1",
        toolUse("t1", "mcp__claude-code-remote__add_repo", {}),
        "tool_use",
        new Date(0).toISOString(),
      ),
    ];
    const env = linked({
      copies: [
        calling,
        calling,
        calling,
        [...calling, toolResult("r1", "t1", "added"), endReply("a2", "done")],
      ],
      shown: null,
    });
    env.clock = 60_000;
    const turn = env.turn("add the repo");

    await env.runtime.run(turn.running);

    expect(turn.texts()).toEqual([
      expect.stringContaining(
        "`mcp__claude-code-remote__add_repo` has shown no result for a while",
      ),
      "done",
    ]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test("ends a turn sent from the app when the session left work to go on with by itself", async () => {
    const env = linked({
      copies: [
        [
          prompt("p1", "review it"),
          reply(
            "a1",
            "m1",
            toolUse("t1", "Bash", { run_in_background: true }),
            "tool_use",
          ),
          toolResult(
            "r1",
            "t1",
            "Command running in background with ID: b42t71ybw. Output is being written to: /tmp/b42t71ybw.output.",
          ),
          endReply("a2", "Asked Codex."),
        ],
      ],
      shown: null,
    });
    const turn = env.turn("review it");

    await env.runtime.run(turn.running);

    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts()).toEqual([
      "Asked Codex.",
      expect.stringContaining("will go on by itself"),
    ]);
  });

  test("follows a session linked while it is in its turn with a turn of Claude's own, and not again once the user stops it", async () => {
    const working = [
      prompt("p1", "first"),
      reply(
        "a2",
        "m2",
        toolUse("t1", "Bash", { command: "bun test" }),
        "tool_use",
      ),
    ];
    const env = linked({ copies: [working], shown: "a2" });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    const running = env.runtime.run(turn.running);
    await env.untilCopied(2);
    env.runtime.interrupt(turn.running, false);
    await running;
    await env.tick();

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.outcome).toEqual({ status: "interrupted" });
  });

  test("leaves a session that replied after starting a worker done, since the worker tells it of its work itself", async () => {
    const env = linked({
      copies: [
        [
          prompt("p1", "first"),
          reply(
            "a2",
            "m2",
            toolUse("t1", "mcp__claude-code-remote__create_session", {}),
            "tool_use",
          ),
          toolResult(
            "r1",
            "t1",
            JSON.stringify({ ccr: { id: "session_01ChildFixtureSession000" } }),
          ),
          endReply("a3", "started a worker"),
        ],
      ],
      shown: "a3",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();

    expect(env.ownStarts).toEqual([]);
  });

  test("keeps the copy it reads when nothing is new", async () => {
    const env = linked({
      copies: [[prompt("p1", "first"), endReply("a1", "one")]],
      shown: "a1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();

    expect(env.ownStarts).toEqual([]);
    expect(env.sessionIds.get("thread-1")).toBe("copy-0");
    expect(env.discarded).toEqual(["copy-1"]);
  });

  test("copies a session soon after linking it while its first turn runs, then again while it keeps working", async () => {
    const now = Date.parse("2026-11-01T00:00:00Z");
    const env = setup({
      copies: [
        [],
        [
          prompt("p1", "summarize", "2026-11-01T00:00:00Z"),
          reply(
            "a1",
            "m1",
            thinking("hmm"),
            "end_turn",
            "2026-11-01T00:00:01Z",
          ),
        ],
        [
          prompt("p1", "summarize", "2026-11-01T00:00:00Z"),
          reply(
            "a1",
            "m1",
            thinking("hmm"),
            "end_turn",
            "2026-11-01T00:00:01Z",
          ),
          endReply("a2", "summary"),
        ],
      ],
    });
    env.clock = now;
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    await env.tick();
    await env.tick();

    expect(env.planned).toEqual([15_000, 3_000, 10_000, 300_000]);
  });

  test("copies a session every 3 seconds while it has no records yet after linking it, as one whose container is still starting", async () => {
    const env = setup({ copies: [[]] });
    env.runtime.listen(() => true);

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    await env.tick();
    await env.tick();

    expect(env.planned).toEqual([15_000, 3_000, 3_000, 3_000]);
  });

  test("copies a session that still has no records 3 minutes after linking it every 10 seconds", async () => {
    const env = setup({ copies: [[]] });
    env.runtime.listen(() => true);

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    await env.tick();
    env.clock += 3 * 60_000;
    await env.tick();
    await env.tick();

    expect(env.planned).toEqual([15_000, 3_000, 3_000, 10_000, 10_000]);
  });

  test("starts a Cloud session and copies it 3 seconds after linking, as one whose container is still starting", async () => {
    const env = setup({ copies: [[]] });
    env.runtime.listen(() => true);

    await env.runtime.run(env.turn("/cloud README の誤字を直して").running);

    expect(env.planned).toEqual([15_000, 3_000]);
  });

  test("copies a session linked while its turn runs 10 seconds later, as before, since only a session with no records is copied every 3 seconds", async () => {
    const at = "2026-11-01T00:00:00Z";
    const env = setup({
      copies: [
        [
          prompt("p1", "summarize", at),
          reply("a1", "m1", thinking("hmm"), "end_turn", at),
        ],
      ],
    });
    env.clock = Date.parse(at);
    env.runtime.listen(() => true);

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);

    expect(env.planned).toEqual([15_000, 10_000]);
  });

  test("copies a session soon after linking it when a copy fails, without the 3 second wait, and after the idle wait once linking is long past", async () => {
    const env = setup({ copies: [[]] });
    env.runtime.listen(() => true);

    await env.runtime.run(env.turn(`/cloud ${CLOUD_ID}`).running);
    env.copyFailure = "teleport failed";
    await env.tick();
    env.clock += 10 * 60_000;
    await env.tick();

    expect(env.planned).toEqual([15_000, 3_000, 10_000, 300_000]);
  });

  test("copies soon only the thread whose session is working, and the others after the idle wait", async () => {
    const at = "2026-11-01T00:00:00Z";
    const working = [
      prompt("p1", "summarize", at),
      reply("a1", "m1", thinking("hmm"), "end_turn", at),
    ];
    const idle = [prompt("p2", "hi", at), endReply("r2", "ok")];
    const env = linked({ copies: [working, idle, working], shown: "a1" });
    env.clouds.set("thread-2", { sessionId: "session_01Other", shown: "r2" });
    env.sessionIds.set("thread-2", "copy-0b");
    env.clock = Date.parse(at);
    env.runtime.listen(() => true);

    await env.tick();
    await env.tick();

    // Both are copied first, then only the working one 10 seconds later.
    expect(env.copyCalls).toBe(3);
    expect(env.planned).toEqual([15_000, 10_000, 10_000]);
  });

  test("plans an earlier tick when a message is sent while an idle copy runs", async () => {
    const env = linked({
      copies: [[prompt("p1", "hi"), endReply("r1", "ok")]],
      shown: "r1",
    });
    env.runtime.listen(() => true);
    let release = () => {};
    env.duringCopy = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });

    const ticking = env.tick();
    await env.untilCopied(1);
    const sent = await env.runtime.sendToSession(CLOUD_ID, "ask", "/work/tree");
    release();
    await ticking;

    expect(sent.isOk()).toBe(true);
    expect(env.planned).toEqual([15_000, 10_000]);
  });

  test("drops an idle copy made while a turn ran and ended", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "first"), endReply("a1", "one"), endReply("o1", "bg")],
        [
          prompt("p1", "first"),
          endReply("a1", "one"),
          endReply("o1", "bg"),
          prompt("p2", "second"),
          endReply("a2", "two"),
        ],
      ],
      shown: "a1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    let release = () => {};
    env.duringCopy = (call) =>
      call === 1
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();

    const idle = env.tick();
    await env.untilCopied(1);
    const turn = env.turn("second");
    await env.runtime.run(turn.running);
    release();
    await idle;

    // The reply the idle copy held is shown by the turn, ahead of its own.
    expect(turn.texts()).toEqual(["bg", "two"]);
    expect(env.ownStarts).toEqual([]);
    expect(env.sessionIds.get("thread-1")).toBe("copy-2");
    expect(env.cloudOf("thread-1")?.shown).toBe("a2");
    expect(env.discarded).toContain("copy-1");
  });

  test("shows what a copy Claude compacted holds, since all of it came after the app was shown", async () => {
    const env = linked({
      copies: [[prompt("p9", "go on"), endReply("a9", "after")]],
      shown: "gone",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.userTexts()).toEqual(["go on"]);
    expect(turn.texts()).toEqual(["after"]);
    expect(env.cloudOf("thread-1")?.shown).toBe("a9");
    expect(env.events).toContainEqual({
      event: "claude_cloud",
      step: "compacted",
    });
  });

  test("shows a question the session asked while no turn waited in a turn of Claude's own that ends, and opens no turn for it again", async () => {
    const env = linked({
      copies: [
        [prompt("p1", "first"), endReply("a1", "one"), askQuestion("a2", "q1")],
      ],
      shown: "a1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);
    await env.tick();

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.outcome).toEqual({ status: "completed" });
    expect(turn.texts().at(-1)).toContain("Which one?");
    expect(env.cloudOf("thread-1")?.shown).toBe("a2");
    expect(env.copyCalls).toBe(2);
  });

  test("shows a question the chat was not shown before a restart once, then opens no turn for it again", async () => {
    const env = linked({
      copies: [[prompt("p1", "first"), askQuestion("a1", "q1")]],
      shown: "a1",
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);
    await env.tick();

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.texts().at(-1)).toContain("Which one?");
  });

  test("shows what arrives beside a question already shown without asking it again, and asks a new question", async () => {
    const asked = [prompt("p1", "first"), askQuestion("a1", "q1")];
    const beside = [
      ...asked,
      reply("a2", "m-a2", toolUse("t1", "Bash", { command: "ls" }), "tool_use"),
      toolResult("r1", "t1", "ok"),
    ];
    const env = linked({
      copies: [asked, beside, [...beside, askQuestion("a3", "q2")]],
      shown: "a1",
    });
    env.runtime.listen(() => true);
    const ownTurn = async () => {
      await env.tick();
      const turn = env.turn("", { startedBy: "claude" });
      await env.runtime.run(turn.running);
      return turn;
    };

    const first = await ownTurn();
    const second = await ownTurn();
    const third = await ownTurn();

    expect(first.texts().at(-1)).toContain("Which one?");
    expect(second.itemTypes()).toContain("commandExecution");
    expect(second.texts()).toEqual([]);
    expect(third.texts().at(-1)).toContain("Which one?");
  });

  test("opens no turn for a question a turn sent from the app already showed", async () => {
    const env = linked({
      copies: [[prompt("p1", "fix it"), askQuestion("a1", "q1")]],
      shown: null,
    });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });
    const turn = env.turn("fix it");

    await env.runtime.run(turn.running);
    await env.tick();

    expect(turn.texts().at(-1)).toContain("Which one?");
    expect(env.ownStarts).toEqual([]);
  });

  test("does not wake linked chats for prolonged copy failures, but still shows new results after recovery", async () => {
    const fresh = [
      prompt("p1", "first"),
      endReply("a1", "one"),
      endReply("a2", "new result"),
    ];
    const unchanged = [prompt("p2", "second"), endReply("b1", "two")];
    const env = linked({
      copies: [[], [], [], [], fresh, unchanged],
      shown: "a1",
    });
    env.clouds.set("thread-2", { sessionId: "session_01Other", shown: "b1" });
    env.sessionIds.set("thread-2", "copy-0b");
    env.copyFailure = "network down";
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    env.clock += 10 * 60_000;
    await env.tick();

    expect(env.copyCalls).toBe(4);
    expect(env.ownStarts).toEqual([]);

    env.copyFailure = null;
    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.texts()).toEqual(["new result"]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test("tells the chat once when the session has stayed empty for ten minutes", async () => {
    const env = linked({ copies: [[]], shown: null });
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    expect(env.ownStarts).toEqual([]);
    env.clock += 10 * 60_000;
    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);
    env.clock += 10 * 60_000;
    await env.tick();

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.texts()).toEqual([
      expect.stringContaining("has shown nothing yet"),
    ]);
    expect(turn.outcome).toEqual({ status: "completed" });
  });

  test("tells the chat once that copies stopped when an idle copy may have run a model turn", async () => {
    const env = linked({ copies: [[prompt("p1", "first")]], shown: null });
    env.copyStop = "ran_model";
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return true;
    });

    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);
    await env.tick();

    expect(env.ownStarts).toEqual(["thread-1"]);
    expect(turn.texts()).toEqual([
      expect.stringContaining("stopped copying this Cloud session"),
    ]);
  });

  test("tells the chat that copies stopped on a later copy when the chat could not take the turn at first", async () => {
    const env = linked({ copies: [[prompt("p1", "first")]], shown: null });
    env.copyStop = "ran_model";
    let accepts = false;
    env.runtime.listen((threadId) => {
      env.ownStarts.push(threadId);
      return accepts;
    });

    await env.tick();
    accepts = true;
    await env.tick();
    const turn = env.turn("", { startedBy: "claude" });
    await env.runtime.run(turn.running);
    await env.tick();

    expect(env.ownStarts).toEqual(["thread-1", "thread-1"]);
    expect(turn.texts()).toEqual([
      expect.stringContaining("stopped copying this Cloud session"),
    ]);
  });

  test("leaves a thread with a running turn alone", async () => {
    const env = linked({ copies: [[prompt("p1", "x")]], shown: null });
    env.runtime.listen(() => true);
    env.runtime.threadBusy("thread-1");

    await env.tick();

    expect(env.copyCalls).toBe(0);
  });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const endReply = (uuid: string, value: string) =>
  reply(uuid, `m-${uuid}`, text(value), "end_turn");

const askQuestion = (uuid: string, id: string) =>
  reply(
    uuid,
    `m-${uuid}`,
    toolUse(id, "AskUserQuestion", {
      questions: [
        {
          question: "Which one?",
          header: "Pick",
          multiSelect: false,
          options: [{ label: "first" }, { label: "second" }],
        },
      ],
    }),
    "tool_use",
  );

// Claude Code writes an API error as a reply from no model, which the SDK hands over without its error flag.
const apiError = (uuid: string): SessionMessage => {
  const record = reply(
    uuid,
    `m-${uuid}`,
    text("Login expired · Please run /login"),
    "stop_sequence",
  );
  return {
    ...record,
    message: { ...(record.message as object), model: "<synthetic>" },
  };
};

type Env = ReturnType<typeof setup>;

type FakeTurn = ReturnType<typeof fakeTurn>;

const setup = ({
  copies,
  waitLimitMs,
  link,
  cloudSkills = [CLOUD_SKILL],
}: {
  copies: SessionMessage[][];
  waitLimitMs?: number;
  link?: CloudLink;
  cloudSkills?: readonly string[];
}) => {
  const sessionIds = new Map<string, string | null>();
  const clouds = new Map<string, CloudLink>();
  const archived = new Set<string>();
  const revisions = new Map<string, number>();
  const owners = new Map<string, string>();
  const links: { threadId: string; cloud: CloudLink; copy: string }[] = [];
  const picked: string[] = [];
  const sends: { cloud: string; text: string }[] = [];
  const sent: object[] = [];
  const events: CloudEvent[] = [];
  const discarded: string[] = [];
  const innerRuns: string[] = [];
  const ownStarts: string[] = [];
  const contents = new Map<string, SessionMessage[]>();
  // Each idle copy planned, with the wait it was planned after.
  const ticks: { run: () => Promise<void>; ms: number }[] = [];
  let sendWaiters: (() => boolean)[] = [];
  let copyWaiters: (() => boolean)[] = [];
  let turns = 0;
  if (link !== undefined) {
    clouds.set("thread-1", link);
    owners.set(link.sessionId, "thread-1");
    sessionIds.set("thread-1", "copy-0");
  }

  const env = {
    sessionIds,
    owners,
    clouds,
    archived,
    // Archives or unarchives a thread as the app does, which a read of the server's list started earlier does not see.
    markArchived: (threadId: string, value: boolean) => {
      revisions.set(threadId, (revisions.get(threadId) ?? 0) + 1);
      if (value) archived.add(threadId);
      else archived.delete(threadId);
    },
    // Runs while the server's list is being read and is waited for before it answers.
    duringArchiveList: async () => {},
    // The threads the server holds as archived, which are the archived ones of the store unless a test sets others, and the tag of the failure it answers with instead.
    serverArchived: null as ReadonlySet<string> | null,
    archiveListFailure: null as string | null,
    archiveListCalls: 0,
    links,
    picked,
    sends,
    sent,
    events,
    discarded,
    innerRuns,
    ownStarts,
    copyCalls: 0,
    childOutcomes: [] as string[],
    observed: [] as {
      sessionId: string;
      parentThreadId: string;
      phase: string;
      shownBefore: string | null;
      records: string[];
    }[],
    // When each idle copy was planned for, in order.
    planned: [] as number[],
    renames: [] as { threadId: string; name: string }[],
    // The requests a /cloud started a session for, and the session each started, or a failure.
    started: [] as { request: string; cwd: string }[],
    startAnswer: Result.ok({
      sessionId: CLOUD_ID,
      title: "README の誤字" as string | null,
    }) as Result<
      { sessionId: string; title: string | null },
      { message: string }
    >,
    renameFails: false,
    // Runs while the history of a chat just linked is being read and is waited for before it answers.
    duringReplay: async () => {},
    children: [] as {
      parent: string;
      child: { sessionId: string; title: string | null };
    }[],
    // The clock moves by the waits between copies, which are kept in order, and by each copy.
    clock: 1_000,
    waits: [] as number[],
    copyMs: 2_500,
    // Runs while that copy is being made and is waited for before it ends.
    duringCopy: async (_call: number) => {},
    // Set to make every copy say it may have run a model turn.
    copyStop: null as "ran_model" | "unchecked" | null,
    copyFailure: null as string | null,
    saveFails: false,
    linkFails: false,
    // Runs while a copy is being saved.
    duringSave: () => {},
    sendAnswer: Result.ok() as SendAnswer,
    // Answers for the next sends in order, before sendAnswer.
    sendQueue: [] as SendAnswer[],
    // Runs when a send starts and is waited for before it answers.
    duringSend: async (_text: string) => {},
    cloudOf: (threadId: string) => clouds.get(threadId) ?? null,
    // The wait between copies; it ends at once unless a test holds it.
    wait: (_woken: Promise<void>): Promise<void> => Promise.resolve(),
    untilCopied: (count: number) =>
      new Promise<void>((resolve) => {
        if (env.copyCalls >= count) {
          resolve();
          return;
        }

        copyWaiters.push(() => {
          if (env.copyCalls < count) return false;
          resolve();
          return true;
        });
      }),
    // Settles once the runtime has handled the answer to that send.
    untilSent: (count: number) =>
      new Promise<void>((resolve) => {
        if (sends.length >= count) {
          setTimeout(resolve, 0);
          return;
        }

        sendWaiters.push(() => {
          if (sends.length < count) return false;
          resolve();
          return true;
        });
      }),
    // Settles once that copy has been removed.
    untilDiscarded: async (copy: string) => {
      while (!discarded.includes(copy)) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
    // Runs the next idle copy once its wait has passed on the clock.
    tick: () => {
      const next = ticks.shift();
      if (next === undefined) return Promise.resolve();
      env.clock += next.ms;
      return next.run();
    },
    turn: (
      typed: string,
      options: {
        images?: readonly { path: string }[];
        compaction?: boolean;
        startedBy?: "app" | "claude";
        delegatedBy?: "create_thread" | "send_message_to_thread" | null;
      } = {},
    ) => fakeTurn(`turn-${++turns}`, typed, options),
    runtime: undefined as unknown as ReturnType<
      typeof createCloudRuntime<string>
    >,
  };
  const deps: CloudDeps = {
    threads: {
      cloudOf: (threadId) => clouds.get(threadId) ?? null,
      cloudOwner: (cloudSessionId) => owners.get(cloudSessionId),
      cloudThreadIds: () =>
        [...clouds.keys()].filter((threadId) => !archived.has(threadId)),
      archivedCloudThreadIds: () =>
        [...clouds.keys()].filter((threadId) => archived.has(threadId)),
      isCloudArchived: (threadId) => archived.has(threadId),
      archiveRevisionOf: (threadId) => revisions.get(threadId) ?? 0,
      setCloudArchived: async (threadId, value) => {
        env.markArchived(threadId, value);
      },
      sessionIdOf: (threadId) => sessionIds.get(threadId) ?? null,
      consumePick: (threadId) => {
        picked.push(threadId);
        return true;
      },
      linkCloud: async (threadId, cloud, copy) => {
        if (env.linkFails) {
          return Result.err({ _tag: "StatePersistFailed" }) as never;
        }

        links.push({ threadId, cloud, copy });
        clouds.set(threadId, cloud);
        owners.set(cloud.sessionId, threadId);
        sessionIds.set(threadId, copy);
        return Result.ok({} as never);
      },
      unlinkCloud: async (threadId) => {
        const cloud = clouds.get(threadId);
        clouds.delete(threadId);
        if (cloud !== undefined) owners.delete(cloud.sessionId);
        sessionIds.delete(threadId);
        return Result.ok({} as never);
      },
      setCloudCopy: async (threadId, copy, shown) => {
        env.duringSave();
        await Promise.resolve();
        sessionIds.set(threadId, copy);
        if (env.saveFails) {
          return Result.err({ _tag: "StatePersistFailed" }) as never;
        }

        const cloud = clouds.get(threadId);
        if (cloud !== undefined) clouds.set(threadId, { ...cloud, shown });
        return Result.ok({} as never);
      },
    },
    archivedThreadIds: async () => {
      env.archiveListCalls += 1;
      const listed = env.serverArchived ?? new Set(archived);
      await env.duringArchiveList();
      return env.archiveListFailure === null
        ? Result.ok(listed)
        : Result.err({ _tag: env.archiveListFailure });
    },
    sendToCloud: async (cloud, sentText) => {
      const answer = env.sendQueue.shift() ?? env.sendAnswer;
      const rejected =
        answer.isErr() && answer.error._tag === "CloudSendRejected";
      if (!rejected) sends.push({ cloud, text: sentText });
      await env.duringSend(sentText);
      // Woken after the answer is handled, so a caller waiting for the send sees what the runtime did with it.
      setTimeout(() => {
        sendWaiters = sendWaiters.filter((wake) => !wake());
      }, 0);
      return answer;
    },
    copy: async () => {
      env.copyCalls += 1;
      const call = env.copyCalls;
      env.clock += env.copyMs;
      // A waiter stays until the count it waits for is reached.
      copyWaiters = copyWaiters.filter((wake) => !wake());
      await env.duringCopy(call);
      if (env.copyFailure !== null) {
        return Result.err(
          new CloudCopyFailed({ stopped: null, message: env.copyFailure }),
        );
      }

      const sessionId = `copy-${call}`;
      contents.set(sessionId, copies[Math.min(call, copies.length) - 1] ?? []);
      if (env.copyStop !== null) {
        return Result.err(
          new CloudCopyFailed({
            stopped: env.copyStop,
            message: "may have run a model turn",
          }),
        );
      }

      return Result.ok(sessionId);
    },
    readCopy: async (copy) => Result.ok(contents.get(copy) ?? []),
    discardCopy: async (copy) => {
      discarded.push(copy);
    },
    replayHistory: async (_threadId, copy) => {
      await env.duringReplay();
      return [{ replayOf: copy }];
    },
    startCloud: async (request, cwd) => {
      env.started.push({ request, cwd });
      return env.startAnswer;
    },
    renameThread: async (threadId, name) => {
      env.renames.push({ threadId, name });
      return env.renameFails
        ? Result.err({ _tag: "AppRequestFailed" })
        : Result.ok(null);
    },
    observe: ({ records, ...observation }) => {
      env.observed.push({
        ...observation,
        records: records.map((record) => record.uuid),
      });
    },
    openChild: async (parent, child) => {
      env.children.push({ parent, child });
      return env.childOutcomes.shift() ?? "done";
    },
    send: (message) => sent.push(message),
    log: (event) => events.push(event),
    now: () => env.clock,
    // A wait ends at the time it was due, so waits that run side by side do not add up.
    sleep: (ms, woken) => {
      env.waits.push(ms);
      const due = env.clock + ms;
      return env.wait(woken).then(() => {
        env.clock = Math.max(env.clock, due);
      });
    },
    schedule: (run, ms) => {
      ticks.push({ run, ms });
      env.planned.push(ms);
      return () => {
        const at = ticks.findIndex((planned) => planned.run === run);
        if (at !== -1) ticks.splice(at, 1);
      };
    },
    cloudSkills,
    ...(waitLimitMs === undefined ? {} : { waitLimitMs }),
  };
  env.runtime = createCloudRuntime(fakeInner(innerRuns), deps);
  return env;
};

// A linked thread reads its first copy, named copy-0, until the first new copy replaces it.
const linked = (
  options: Parameters<typeof setup>[0] & { shown: string | null },
) => setup({ ...options, link: { sessionId: CLOUD_ID, shown: options.shown } });

const fakeInner = (runs: string[]): TurnRuntime<string> => ({
  compactPrompt: "/compact",
  closeSession: () => {},
  pauseMessages: () => () => {},
  recordOf: () => null,
  run: async (turn) => {
    runs.push(turn.turnId);
    turn.finish({ status: "completed" }, null);
  },
  steer: async () => null,
  interrupt: () => {},
  dropSession: () => {},
  noteFork: async () => {},
  dropFork: () => {},
  forgetThread: () => {},
  threadBusy: () => {},
  threadIdle: () => {},
  listen: () => {},
  closeAll: () => {},
});

const RECORD: ThreadRecord = {
  threadId: "thread-1",
  sessionId: null,
  model: "claude-opus-5-5",
  effort: null,
  worktree: "/work/tree",
  messageIds: [],
  runState: "running",
};

const fakeTurn = (
  turnId: string,
  typed: string,
  {
    images = [],
    compaction = false,
    startedBy = "app",
    delegatedBy = null,
  }: {
    images?: readonly { path: string }[];
    compaction?: boolean;
    startedBy?: "app" | "claude";
    // A message another chat sent with this tool, wrapped as the app delivers it, as its <input>.
    delegatedBy?: "create_thread" | "send_message_to_thread" | null;
  },
) => {
  let state: TurnState = renderTurnStarted({
    threadId: "thread-1",
    turnId,
    cwd: "/work/tree",
    now: 0,
  }).state;
  const notifications: AppNotification[] = [];
  const delegated =
    delegatedBy === null
      ? null
      : `<codex_delegation>\n  <source_thread_id>th-codex</source_thread_id>\n  <input>${typed}</input>\n</codex_delegation>`;
  const input: TurnInput = {
    items:
      typed === "" || delegated !== null ? [] : [{ type: "text", text: typed }],
    toolOutput:
      delegated === null
        ? null
        : {
            name: delegatedBy ?? "",
            namespace: "codex_app",
            output: delegated,
          },
    text: delegated ?? typed,
    images: images as TurnInput["images"],
    tabCandidates: [],
    permissionMode: "default",
    effort: null,
    startedBy,
  };
  const result = {
    outcome: null as TurnOutcome | null,
    failure: null as { _tag: string; message: string } | null,
    outcomeUnknown: false,
    running: undefined as unknown as RunningTurn<string>,
    completed: () =>
      notifications.flatMap((notification) =>
        notification.method === "item/completed"
          ? [notification.params.item]
          : [],
      ),
    texts: () =>
      result
        .completed()
        .flatMap((item) => (item.type === "agentMessage" ? [item.text] : [])),
    userTexts: () =>
      result
        .completed()
        .flatMap((item) =>
          item.type === "userMessage"
            ? item.content.flatMap((part) =>
                typeof part.text === "string" ? [part.text] : [],
              )
            : [],
        ),
    itemTypes: () => result.completed().map((item) => item.type),
    stop: () => {
      state = markInterrupting(state);
    },
  };
  const apply = (rendered: Rendered) => {
    state = rendered.state;
    notifications.push(...rendered.notifications);
  };

  result.running = {
    threadId: "thread-1",
    turnId,
    record: RECORD,
    model: "claude-opus-5-5",
    input,
    compaction,
    startedAtMs: 0,
    state: () => state,
    apply,
    finish: (outcome) => {
      result.outcome = outcome;
    },
    fail: (error) => {
      result.failure = error;
    },
    markOutcomeUnknown: () => {
      result.outcomeUnknown = true;
    },
    isOpen: () => result.outcome === null && result.failure === null,
    useLink: () => {},
    ask: async () => null,
  };
  return result;
};

describe("serializeCloudEvent", () => {
  test("keeps only the step, counts, durations and error tags", () => {
    expect(
      serializeCloudEvent({
        event: "claude_cloud",
        step: "copied",
        records: 3,
        ms: 900,
        ...{ session: CLOUD_ID, text: "secret" },
      } as CloudEvent),
    ).toEqual({ event: "claude_cloud", step: "copied", records: 3, ms: 900 });
    expect(
      serializeCloudEvent({
        event: "claude_cloud",
        step: "sent",
        ms: 1_200,
        ...{ session: CLOUD_ID, text: "secret" },
      } as CloudEvent),
    ).toEqual({ event: "claude_cloud", step: "sent", ms: 1_200 });
    expect(
      serializeCloudEvent({
        event: "claude_cloud",
        step: "archive_synced",
        archived: 2,
        unarchived: 1,
        ...{ session: CLOUD_ID },
      } as CloudEvent),
    ).toEqual({
      event: "claude_cloud",
      step: "archive_synced",
      archived: 2,
      unarchived: 1,
    });
  });
});
