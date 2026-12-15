import { describe, expect, test } from "bun:test";

import type { ToolApprovalRequest } from "@cursor/sdk";

import { cursorApprovals } from "./approvals.ts";

describe("cursorApprovals", () => {
  test.each([
    {
      name: "shell",
      request: { kind: "shell", command: "pwd", workingDirectory: "/work" },
    },
    {
      name: "write",
      request: {
        kind: "write",
        path: "/work/a",
        isNewFile: false,
        diff: "+text",
      },
    },
    { name: "delete", request: { kind: "delete", path: "/work/a" } },
    { name: "read", request: { kind: "read", path: "/other/a" } },
  ] satisfies { name: string; request: ToolApprovalRequest }[])(
    "asks for $name and executes once only when allowed",
    async ({ request }) => {
      let executions = 0;
      let shown: Record<string, unknown> | undefined;
      const options = setup(async (_method, params) => {
        shown = params;
        return answer("Allow");
      });
      const decision = await options.local!.onToolApproval!(request, {
        signal: new AbortController().signal,
      });
      if (decision.kind === "approved") executions++;
      expect(executions).toBe(1);
      expect(JSON.stringify(shown)).toContain(request.kind);
      expect(JSON.stringify(shown)).toContain(
        request.kind === "shell" ? "pwd" : request.path,
      );
    },
  );

  test("rejects external MCP requests without asking", async () => {
    let asked = false;
    const options = setup(async () => {
      asked = true;
      return answer("Allow");
    });
    const result = await options.local!.onToolApproval!(
      { kind: "mcp", serverName: "server", toolName: "tool", args: {} },
      { signal: new AbortController().signal },
    );
    expect(result.kind).toBe("rejected");
    expect(asked).toBe(false);
  });

  test.each([
    { name: "an unknown answer", response: answer("Allow for this session") },
    { name: "a malformed answer", response: { decision: "accept" } },
  ])("rejects $name", async ({ response }) => {
    const options = setup(async () => response);
    expect(
      (
        await options.local!.onToolApproval!(read, {
          signal: new AbortController().signal,
        })
      ).kind,
    ).toBe("rejected");
  });

  test.each([
    { name: "an unknown kind", request: { kind: "unknown" } },
    {
      name: "an unidentified command",
      request: { kind: "shell", command: "", workingDirectory: "/work" },
    },
    {
      name: "an unidentified edit",
      request: { kind: "write", path: "a", isNewFile: false, diff: "" },
    },
    {
      name: "an unidentified MCP tool",
      request: { kind: "mcp", serverName: "server", toolName: "", args: {} },
    },
  ])("rejects $name without asking", async ({ request }) => {
    let asked = false;
    const options = setup(async () => {
      asked = true;
      return answer("Allow");
    });
    expect(
      (
        await options.local!.onToolApproval!(request as ToolApprovalRequest, {
          signal: new AbortController().signal,
        })
      ).kind,
    ).toBe("rejected");
    expect(asked).toBe(false);
  });

  test.each([
    { name: "run cancellation", source: "run" },
    { name: "turn stop", source: "turn" },
  ] as const)("rejects a late approval after $name", async ({ source }) => {
    const turnStop = new AbortController();
    const runStop = new AbortController();
    let reply!: (value: unknown) => void;
    const options = setup(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
      { signal: turnStop.signal },
    );
    const result = options.local!.onToolApproval!(read, {
      signal: runStop.signal,
    });
    (source === "run" ? runStop : turnStop).abort();
    reply(answer("Allow"));
    expect((await result).kind).toBe("rejected");
  });

  test("rejects a response after the turn closes", async () => {
    let open = true;
    const options = setup(
      async () => {
        open = false;
        return answer("Allow");
      },
      { isOpen: () => open },
    );
    expect(
      (
        await options.local!.onToolApproval!(read, {
          signal: new AbortController().signal,
        })
      ).kind,
    ).toBe("rejected");
  });

  test("uses separate app request identifiers even when SDK call identifiers repeat", async () => {
    const ids: unknown[] = [];
    const options = setup(async (_method, params) => {
      ids.push(params.itemId);
      return answer("Allow");
    });
    const call = { ...read, toolCallId: "same" };
    await Promise.all([
      options.local!.onToolApproval!(call, {
        signal: new AbortController().signal,
      }),
      options.local!.onToolApproval!(call, {
        signal: new AbortController().signal,
      }),
    ]);
    expect(new Set(ids).size).toBe(2);
  });

  test("limits plan tools and refuses a write approval", async () => {
    const options = setup(async () => answer("Allow"), { mode: "plan" });
    expect(options.mode).toBe("plan");
    expect("dirs" in options.local).toBe(false);
    expect(options.tools).toEqual(["read", "grep", "glob", "ls"]);
    expect(
      (
        await options.local!.onToolApproval!(
          { kind: "write", path: "a", isNewFile: true, diff: "a" },
          { signal: new AbortController().signal },
        )
      ).kind,
    ).toBe("rejected");
  });

  test.each([
    { name: "default", permissionMode: "default" },
    { name: "auto", permissionMode: "auto" },
  ] as const)(
    "keeps side-effecting tool groups unavailable in $name mode",
    ({ permissionMode }) => {
      const options = setup(async () => answer("Allow"), { permissionMode });
      expect(options.tools).toEqual(["read", "grep", "glob", "ls"]);
    },
  );

  test("keeps plan mode read-only even when edits are allowed", () => {
    const options = setup(async () => answer("Allow"), {
      mode: "plan",
      access: "edit",
    });
    expect(options.tools).toEqual(["read", "grep", "glob", "ls"]);
    expect("sandboxOptions" in options.local).toBe(false);
  });

  test("offers edits, commands and deletes in auto mode when edits are allowed", () => {
    const options = setup(async () => answer("Allow"), {
      permissionMode: "auto",
      access: "edit",
    });
    expect(options.tools).toEqual([
      "read",
      "grep",
      "glob",
      "ls",
      "edit",
      "shell_tool_call",
      "delete",
    ]);
    expect(options.local.autoReview).toBe(true);
    expect("sandboxOptions" in options.local).toBe(false);
  });

  test("leaves edits to asked commands and turns the sandbox off in manual mode", () => {
    const options = setup(async () => answer("Allow"), {
      permissionMode: "default",
      access: "edit",
    });
    expect(options.tools).toEqual([
      "read",
      "grep",
      "glob",
      "ls",
      "shell_tool_call",
      "delete",
    ]);
    expect(options.local.autoReview).toBe(false);
    expect(options.local.sandboxOptions).toEqual({ enabled: false });
  });

  test.each([
    { name: "default", auto: false },
    { name: "auto", auto: true },
  ] as const)(
    "keeps manual approval available in $name mode",
    async ({ name, auto }) => {
      const options = setup(async () => answer("Deny"), {
        permissionMode: name,
      });
      expect(options.local!.autoReview).toBe(auto);
      expect("dirs" in options.local).toBe(false);
      expect(
        (
          await options.local!.onToolApproval!(read, {
            signal: new AbortController().signal,
          })
        ).kind,
      ).toBe("rejected");
    },
  );
});

const read: ToolApprovalRequest = { kind: "read", path: "/other/a" };
const answer = (value: string) => ({
  answers: { approval: { answers: [value] } },
});
const setup = (
  ask: (
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>,
  overrides: {
    mode?: "plan" | "default";
    permissionMode?: "default" | "auto";
    access?: "read" | "edit";
    signal?: AbortSignal;
    isOpen?: () => boolean;
  } = {},
) =>
  cursorApprovals({
    turn: {
      threadId: "thread",
      turnId: "turn",
      isOpen: overrides.isOpen ?? (() => true),
      ask,
    },
    mode: overrides.mode ?? "default",
    permissionMode: overrides.permissionMode ?? "default",
    ...(overrides.access !== undefined && { access: overrides.access }),
    signal: overrides.signal ?? new AbortController().signal,
  });
