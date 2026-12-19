import { describe, expect, test } from "bun:test";

import { Result } from "better-result";

import type { EffortRule } from "../../infra/claude/models.ts";
import type { ThreadRecord, ThreadStore } from "../../infra/thread-store.ts";
import { createThreadValues } from "./thread-values.ts";

describe("ThreadValues thread recognition", () => {
  test("recognizes an adopted thread while only a stored thread is saved", () => {
    const { values } = fixture();
    values.adopt("th-new", { model: "model-a", cwd: "/work/tree" });

    expect(values.isClaudeThread("th-new")).toBe(true);
    expect(values.isSavedClaudeThread("th-new")).toBe(false);
    expect(values.isClaudeThread("th-1")).toBe(true);
    expect(values.isSavedClaudeThread("th-1")).toBe(true);
    expect(values.isClaudeThread("unknown")).toBe(false);
    expect(values.isSavedClaudeThread("unknown")).toBe(false);
  });
});

describe("ThreadValues.forgetSelection", () => {
  test("clears a provisional model, effort and mode before another selection", () => {
    const { values } = fixture();
    values.adopt("th-new", { model: "claude-fixture", cwd: "/work/tree" });
    values.selectEffort("th-new", "max");
    values.selectMode("th-new", "plan");

    values.forgetSelection("th-new");
    values.adopt("th-new", { model: "claude-other", cwd: "/work/tree" });

    expect(values.threadOf("th-new")?.model).toBe("claude-other");
    expect(values.pickedEffortOf("th-new")).toBeNull();
    expect(values.modeOf("th-new")).toBeUndefined();
  });
});

describe("ThreadValues.forgetThread", () => {
  test("drops the model and session id the store already holds, so the store's later values show", async () => {
    const { values, record } = fixture();
    values.changeModel("th-1", "model-b");
    await values.setSessionId("th-1", "se-2");
    record.model = "model-b";
    record.sessionId = "se-2";

    values.forgetThread("th-1", "archived");
    record.model = "model-c";
    record.sessionId = "se-3";

    expect(values.threadOf("th-1")?.model).toBe("model-c");
    expect(values.sessionIdOf("th-1")).toBe("se-3");
  });

  test("keeps a model and session id the store does not hold, since a failed save still applies", async () => {
    const { values } = fixture();
    values.changeModel("th-1", "model-b");
    await values.setSessionId("th-1", "se-2");

    values.forgetThread("th-1", "archived");

    expect(values.threadOf("th-1")?.model).toBe("model-b");
    expect(values.sessionIdOf("th-1")).toBe("se-2");
  });

  test("keeps the mode, the picked mark and the side chat of an archived thread", () => {
    const { values } = fixture();
    values.selectMode("th-1", "plan");
    values.noteSideChat("th-1", { instructions: "aside", reference: null });

    values.forgetThread("th-1", "archived");

    expect(values.modeOf("th-1")).toBe("plan");
    expect(values.instructionsOf("th-1")).toBe("aside");
  });

  test("drops everything a deleted thread held, even what the store lacks", async () => {
    const { values } = fixture();
    values.changeModel("th-1", "model-b");
    await values.setSessionId("th-1", "se-2");
    values.selectMode("th-1", "plan");
    values.noteSideChat("th-1", { instructions: "aside", reference: null });

    values.forgetThread("th-1", "deleted");

    expect(values.threadOf("th-1")?.model).toBe("model-a");
    expect(values.sessionIdOf("th-1")).toBe("se-1");
    expect(values.modeOf("th-1")).toBeUndefined();
    expect(values.instructionsOf("th-1")).toBeNull();
  });
});

describe("ThreadValues.setCloudArchived", () => {
  test("holds each decision at once, numbered so a read started earlier can tell, and saves them in order so one made while an earlier saves wins", async () => {
    const { values, saves } = fixture({ cloud: true, holdSaves: true });

    const first = values.archiveRevisionOf("th-1");
    const archiving = values.setCloudArchived("th-1", true);
    const second = values.archiveRevisionOf("th-1");
    expect(values.isCloudArchived("th-1")).toBe(true);
    expect(values.cloudThreadIds()).toEqual([]);
    const unarchiving = values.setCloudArchived("th-1", false);
    expect(values.archiveRevisionOf("th-1")).toBeGreaterThan(second);
    expect(second).toBeGreaterThan(first);
    saves.release();
    await Promise.all([archiving, unarchiving]);

    expect(saves.saved).toEqual([true, false]);
    expect(values.isCloudArchived("th-1")).toBe(false);
    expect(values.cloudThreadIds()).toEqual(["th-1"]);
  });

  test("saves nothing for a thread with no Cloud link", async () => {
    const { values, saves } = fixture({ cloud: false });

    await values.setCloudArchived("th-1", true);

    expect(saves.saved).toEqual([]);
    expect(values.isCloudArchived("th-1")).toBe(false);
  });

  test("keeps the thread archived while it runs and logs a decision that could not be saved", async () => {
    const { values, events } = fixture({ cloud: true, saveFails: true });

    await values.setCloudArchived("th-1", true);

    expect(values.isCloudArchived("th-1")).toBe(true);
    expect(events).toEqual([
      {
        event: "claude_turn",
        step: "archive_not_saved",
        error: "ThreadNotFound",
      },
    ]);
  });
});

describe("ThreadValues.restoreFork", () => {
  test("restores a fork as a Claude thread pinned where its source stood", () => {
    const { values } = fixture();

    values.restoreFork(
      "th-fork",
      { model: "model-a", cwd: "/work/tree" },
      {
        sessionId: "se-main",
        at: "record-9",
      },
    );

    expect(values.isClaudeThread("th-fork")).toBe(true);
    expect(values.threadOf("th-fork")).toEqual({
      model: "model-a",
      cwd: "/work/tree",
    });
    expect(values.forkSourceOf("th-fork")).toBe("se-main");
    expect(values.forkPinOf("th-fork")).toBe("record-9");
  });

  test("restores a fork of a source with no conversation without a source to fork from", () => {
    const { values } = fixture();

    values.restoreFork(
      "th-fork",
      { model: "model-a", cwd: "/work/tree" },
      null,
    );

    expect(values.isClaudeThread("th-fork")).toBe(true);
    expect(values.forkSourceOf("th-fork")).toBeNull();
  });

  test("leaves a thread the store already holds as it is", () => {
    const { values } = fixture();

    values.restoreFork(
      "th-1",
      { model: "model-z", cwd: "/elsewhere" },
      {
        sessionId: "se-main",
        at: "record-9",
      },
    );

    expect(values.threadOf("th-1")).toEqual({
      model: "model-a",
      cwd: "/work/tree",
    });
    expect(values.forkSourceOf("th-1")).toBeNull();
  });
});

const fixture = ({
  cloud = false,
  saveFails = false,
  holdSaves = false,
}: { cloud?: boolean; saveFails?: boolean; holdSaves?: boolean } = {}) => {
  const record = {
    threadId: "th-1",
    sessionId: "se-1",
    model: "model-a",
    effort: null,
    worktree: "/work/tree",
    messageIds: [],
    runState: "idle",
  } as ThreadRecord & { model: string; sessionId: string | null };
  const writable = record as { model: string; sessionId: string | null };
  const saves = { saved: [] as boolean[], release: () => {} };
  const held = holdSaves
    ? new Promise<void>((resolve) => {
        saves.release = resolve;
      })
    : Promise.resolve();
  let storeArchived = false;
  const events: unknown[] = [];
  const store = {
    get: (threadId: string) =>
      threadId === "th-1"
        ? {
            ...record,
            ...(cloud && { cloud: { sessionId: "cs", shown: null } }),
            ...(storeArchived && { archived: true }),
          }
        : undefined,
    cloudThreadIds: () => (cloud && !storeArchived ? ["th-1"] : []),
    archivedCloudThreadIds: () => (cloud && storeArchived ? ["th-1"] : []),
    setCloudArchived: async (_threadId: string, archived: boolean) => {
      await held;
      saves.saved.push(archived);
      if (saveFails) return Result.err({ _tag: "ThreadNotFound" });
      storeArchived = archived;
      return Result.ok();
    },
    setModel: async () => Result.ok(),
    setEffort: async () => Result.ok(),
    setSessionId: async () => Result.ok(),
  } as unknown as ThreadStore;
  const values = createThreadValues(
    store,
    (event) => events.push(event),
    (() => null) as EffortRule,
  );
  return { values, record: writable, saves, events };
};
