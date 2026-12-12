import { describe, expect, test } from "bun:test";

import { prompt, reply, text } from "../testing/session-record.ts";
import { buildHistory } from "./history.view.ts";
import {
  itemAnchorCursor,
  pageItems,
  pageTimeline,
  pageTurns,
  resumeCursors,
  type TurnsView,
} from "./page.view.ts";

describe("pageTurns", () => {
  test("pages back from the resume cursor through every turn with the next cursors", () => {
    const history = threeTurns();
    const next = (cursor: string | null | undefined) =>
      pageTurns(history, turnsRequest({ limit: 1, cursor: cursor ?? null }));

    const first = next(resumeCursors(history).turnsBackwardsCursor);
    const second = next(first?.nextCursor);
    const third = next(second?.nextCursor);

    expect(
      [first, second, third].map((page) => page?.data.map((turn) => turn.id)),
    ).toEqual([[T3], [T2], [T1]]);
    expect(third?.nextCursor).toBeNull();
  });

  test("includes the anchor turn again when the backwards cursor reverses the direction", () => {
    const history = threeTurns();
    const older = pageTurns(
      history,
      turnsRequest({ limit: 1, cursor: `at:${T2}` }),
    );

    const newer = pageTurns(
      history,
      turnsRequest({
        cursor: older?.backwardsCursor ?? null,
        sortDirection: "asc",
      }),
    );

    expect(older?.data.map((turn) => turn.id)).toEqual([T2]);
    expect(newer?.data.map((turn) => turn.id)).toEqual([T2, T3]);
  });

  test.each<{ name: string; itemsView: TurnsView; expected: string[] }>([
    { name: "notLoaded", itemsView: "notLoaded", expected: [] },
    { name: "summary", itemsView: "summary", expected: ["agentMessage"] },
    {
      name: "full",
      itemsView: "full",
      expected: ["userMessage", "agentMessage"],
    },
  ])("returns the items the $name view asks for", ({ itemsView, expected }) => {
    const page = pageTurns(threeTurns(), turnsRequest({ limit: 1, itemsView }));

    expect(page?.data[0]?.itemsView).toBe(itemsView);
    expect(page?.data[0]?.items.map((item): string => item.type)).toEqual(
      expected,
    );
  });

  test("refuses a cursor naming an unknown turn", () => {
    const page = pageTurns(
      threeTurns(),
      turnsRequest({ cursor: "at:harnexus-history-gone" }),
    );

    expect(page).toBeNull();
  });
});

describe("pageItems", () => {
  test("starts a turn's pages from the thread's newest item, as the app does for every turn", () => {
    const history = threeTurns();
    const { itemsBackwardsCursor } = resumeCursors(history);

    const page = pageItems(history, {
      turnId: T2,
      cursor: itemsBackwardsCursor,
      limit: 100,
      sortDirection: "desc",
    });

    expect(page?.data.map((entry) => [entry.turnId, entry.item.type])).toEqual([
      [T2, "agentMessage"],
      [T2, "userMessage"],
    ]);
    expect(page?.nextCursor).toBeNull();
  });

  test("starts just past an item anchor in the asked direction", () => {
    const history = threeTurns();
    const [question = "", answer = ""] =
      history[1]?.items.map((entry) => entry.item.id) ?? [];
    const pageFrom = (itemId: string, sortDirection: "asc" | "desc") =>
      pageItems(history, {
        turnId: T2,
        cursor: itemAnchorCursor(itemId),
        limit: 100,
        sortDirection,
      })?.data.map((entry) => entry.item.id);

    expect(pageFrom(question, "asc")).toEqual([answer]);
    expect(pageFrom(answer, "desc")).toEqual([question]);
  });

  test("locates another turn's cursor before filtering and rejects an unknown cursor", () => {
    const history = threeTurns();
    const cursor = history[1]!.items[0]!.item.id;
    const request = {
      turnId: T1,
      cursor: `after:${cursor}`,
      limit: 1,
      sortDirection: "desc" as const,
    };

    const page = pageItems(history, request);
    expect(page?.data.map((entry) => entry.item.id)).toEqual([
      history[0]!.items[1]!.item.id,
    ]);
    expect(page?.nextCursor).toBe(`after:${history[0]!.items[1]!.item.id}`);
    expect(pageItems(history, { ...request, turnId: T3 })?.data).toEqual([]);
    expect(pageItems(history, { ...request, cursor: "at:missing" })).toBeNull();
  });
});

describe("pageTimeline", () => {
  test("returns the newest entries first and pages back to the start with the next cursor", () => {
    const history = threeTurns();

    const newest = pageTimeline(history, { cursor: null, limit: 8 });
    const oldest = pageTimeline(history, {
      cursor: newest?.nextCursor ?? null,
      limit: 8,
    });

    expect(newest?.data.map((entry) => entry.position)).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(oldest?.data.map((entry) => entry.type)).toEqual([
      "turnStarted",
      "item",
      "item",
      "turnCompleted",
    ]);
    expect(oldest?.nextCursor).toBeNull();
  });

  test("leaves a running turn without its completion, keeping every earlier position", () => {
    const finished = threeTurns();
    const running = finished.map((entry, index) =>
      index === finished.length - 1
        ? {
            ...entry,
            turn: {
              ...entry.turn,
              status: "inProgress" as const,
              completedAt: null,
              durationMs: null,
            },
          }
        : entry,
    );

    const whole = pageTimeline(running, { cursor: null, limit: null });
    const older = pageTimeline(running, { cursor: "before:8", limit: null });

    expect(
      whole?.data.map((entry) => `${entry.position} ${entry.type}`),
    ).toEqual(
      pageTimeline(finished, { cursor: null, limit: null })
        ?.data.slice(0, -1)
        .map((entry) => `${entry.position} ${entry.type}`),
    );
    expect(whole?.data.at(-1)).toMatchObject({ type: "item", turnId: T3 });
    expect(older?.data).toEqual(
      pageTimeline(finished, { cursor: "before:8", limit: null })?.data,
    );
  });

  test("refuses a cursor past the end of the timeline", () => {
    expect(
      pageTimeline(threeTurns(), { cursor: "before:99", limit: null }),
    ).toBeNull();
  });
});

describe("resumeCursors", () => {
  test("leaves both cursors null for a thread without history", () => {
    expect(resumeCursors([])).toEqual({
      turnsBackwardsCursor: null,
      itemsBackwardsCursor: null,
    });
  });

  test("takes the items cursor from the last turn that has items when an empty turn follows it", () => {
    const history = threeTurns();
    const emptyTurn = { turn: { ...history[2]!.turn, id: T4 }, items: [] };

    const cursors = resumeCursors([...history, emptyTurn]);

    expect(cursors).toEqual({
      turnsBackwardsCursor: `at:${T4}`,
      itemsBackwardsCursor: "at:harnexus-history-u3-item-2",
    });
  });
});

const T1 = "harnexus-history-u1";
const T2 = "harnexus-history-u2";
const T3 = "harnexus-history-u3";
const T4 = "harnexus-history-u4";

const threeTurns = () =>
  buildHistory(
    [
      prompt("u1", "one"),
      reply("a1", "m1", text("first"), "end_turn"),
      prompt("u2", "two"),
      reply("a2", "m2", text("second"), "end_turn"),
      prompt("u3", "three"),
      reply("a3", "m3", text("third"), "end_turn"),
    ],
    { threadId: "th-claude", cwd: "/fixture/work" },
  );

const turnsRequest = (
  change: Partial<Parameters<typeof pageTurns>[1]>,
): Parameters<typeof pageTurns>[1] => ({
  cursor: null,
  limit: null,
  sortDirection: "desc",
  itemsView: "notLoaded",
  ...change,
});
