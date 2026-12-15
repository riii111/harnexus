import { describe, expect, test } from "bun:test";

import {
  loadCallerSocket,
  loadCodexHome,
  loadCallSocketPath,
  loadCursorTools,
  loadLogPath,
  loadPermissionMode,
  loadShutdownGraceMs,
  loadStatePath,
  loadUnverifiedCodexPolicy,
} from "./config.ts";

describe("loadPermissionMode", () => {
  test.each([
    { name: "unset", value: undefined, expected: "auto" },
    { name: "empty", value: "", expected: "auto" },
    { name: "manual", value: "default", expected: "default" },
    { name: "automatic", value: "auto", expected: "auto" },
  ])("uses $expected approvals when $name", ({ value, expected }) => {
    const loaded = loadPermissionMode({ HARNEXUS_PERMISSION_MODE: value });

    expect(loaded.isOk() && loaded.value).toBe(expected);
  });

  test("rejects bypass permissions instead of changing approval behavior", () => {
    const loaded = loadPermissionMode({
      HARNEXUS_PERMISSION_MODE: "bypassPermissions",
    });

    expect(loaded.isErr() && loaded.error._tag).toBe("PermissionModeInvalid");
  });
});

describe("loadCursorTools", () => {
  test.each([
    { name: "unset", value: undefined, expected: "read" },
    { name: "empty", value: "", expected: "read" },
    { name: "read", value: "read", expected: "read" },
    { name: "edit", value: "edit", expected: "edit" },
  ])("allows $expected tools when $name", ({ value, expected }) => {
    const loaded = loadCursorTools({ HARNEXUS_CURSOR_TOOLS: value });

    expect(loaded.isOk() && loaded.value).toBe(expected);
  });

  test("rejects an unknown value instead of widening Cursor's tools", () => {
    const loaded = loadCursorTools({ HARNEXUS_CURSOR_TOOLS: "all" });

    expect(loaded.isErr() && loaded.error._tag).toBe("CursorToolsInvalid");
  });
});

describe("loadLogPath", () => {
  test("keeps no file when the variable is off", () => {
    const path = loadLogPath({ HARNEXUS_LOG_PATH: "off" }, STATE);

    expect(path.isOk() && path.value).toBeNull();
  });

  test.each([
    { name: "unset", value: undefined },
    { name: "empty", value: "" },
  ])("places the log beside the thread store when $name", ({ value }) => {
    const path = loadLogPath({ HARNEXUS_LOG_PATH: value }, STATE);

    expect(path.isOk() && path.value).toEqual({
      path: "/state/harnexus/bridge.log",
      explicit: false,
    });
  });

  test("returns an absolute path as given", () => {
    const path = loadLogPath({ HARNEXUS_LOG_PATH: "/var/log/x.log" }, STATE);

    expect(path.isOk() && path.value).toEqual({
      path: "/var/log/x.log",
      explicit: true,
    });
  });

  test("rejects a relative path", () => {
    const path = loadLogPath({ HARNEXUS_LOG_PATH: "x.log" }, STATE);

    expect(path.isErr() && path.error._tag).toBe("LogPathNotAbsolute");
  });
});

describe("loadStatePath", () => {
  test.each([
    { name: "unset", env: {} },
    { name: "empty", env: { HARNEXUS_STATE_PATH: "" } },
  ])("defaults to the user's state directory when $name", ({ env }) => {
    const path = loadStatePath(env, () => "/Users/fixture");

    expect(path.isOk() && path.value).toBe(
      "/Users/fixture/.local/state/harnexus/threads.json",
    );
  });

  test("returns an absolute path as given", () => {
    const path = loadStatePath({ HARNEXUS_STATE_PATH: "/tmp/t.json" });

    expect(path.isOk() && path.value).toBe("/tmp/t.json");
  });

  test("rejects a relative path", () => {
    const path = loadStatePath({ HARNEXUS_STATE_PATH: "t.json" });

    expect(path.isErr() && path.error._tag).toBe("StatePathNotAbsolute");
  });
});

describe("loadShutdownGraceMs", () => {
  test("accepts a positive integer", () => {
    expect(loadShutdownGraceMs({ HARNEXUS_SHUTDOWN_GRACE_MS: "200" })).toBe(
      200,
    );
  });

  test.each([
    { name: "unset", value: undefined },
    { name: "zero", value: "0" },
    { name: "negative", value: "-1" },
    { name: "fractional", value: "1.5" },
  ])("falls back to 5000 when the value is $name", ({ value }) => {
    expect(loadShutdownGraceMs({ HARNEXUS_SHUTDOWN_GRACE_MS: value })).toBe(
      5000,
    );
  });
});

describe("loadUnverifiedCodexPolicy", () => {
  test.each([
    { name: "fallback", value: "fallback", expected: "fallback" },
    { name: "an unset variable", value: undefined, expected: "run" },
    { name: "the former pause", value: "pause", expected: "run" },
  ])("reads $name as $expected", ({ value, expected }) => {
    expect(
      loadUnverifiedCodexPolicy({ HARNEXUS_UNVERIFIED_CODEX: value }),
    ).toBe(expected);
  });
});

describe("loadCallSocketPath", () => {
  test.each([
    { name: "unset", value: undefined },
    { name: "empty", value: "" },
    { name: "off", value: "off" },
  ])("keeps the socket closed when the variable is $name", ({ value }) => {
    const path = loadCallSocketPath({ HARNEXUS_CALL_SOCKET: value }, STATE);

    expect(path.isOk() && path.value).toBeNull();
  });

  test("places the socket beside the thread store when on", () => {
    const path = loadCallSocketPath({ HARNEXUS_CALL_SOCKET: "on" }, STATE);

    expect(path.isOk() && path.value).toBe("/state/harnexus/call.sock");
  });

  test("uses an absolute path as given", () => {
    const path = loadCallSocketPath(
      { HARNEXUS_CALL_SOCKET: "/tmp/h.sock" },
      STATE,
    );

    expect(path.isOk() && path.value).toBe("/tmp/h.sock");
  });

  test("rejects a relative path", () => {
    const path = loadCallSocketPath({ HARNEXUS_CALL_SOCKET: "h.sock" }, STATE);

    expect(path.isErr() && path.error._tag).toBe("CallSocketPathNotAbsolute");
  });
});

const STATE = "/state/harnexus/threads.json";

describe("loadCallerSocket", () => {
  test.each([
    {
      name: "an absolute socket path",
      env: { HARNEXUS_CALL_SOCKET: "/run/h/call.sock" },
      expected: "/run/h/call.sock",
    },
    {
      name: "on beside the configured thread store",
      env: {
        HARNEXUS_CALL_SOCKET: "on",
        HARNEXUS_STATE_PATH: "/s/h/state.json",
      },
      expected: "/s/h/call.sock",
    },
    {
      name: "an empty value at the path a bridge opened with on serves",
      env: { HARNEXUS_CALL_SOCKET: "" },
      expected: "/home/u/.local/state/harnexus/call.sock",
    },
  ])("finds the socket for $name", ({ env, expected }) => {
    const path = loadCallerSocket(env, () => "/home/u");

    expect(path.isOk() && path.value).toBe(expected);
  });

  test("is null when the socket is off", () => {
    expect(
      loadCallerSocket({ HARNEXUS_CALL_SOCKET: "off" }).unwrap(),
    ).toBeNull();
  });

  test("finds from a shell without the variable the socket a bridge opened with on", () => {
    const bridge = loadCallSocketPath(
      { HARNEXUS_CALL_SOCKET: "on" },
      loadStatePath({}, () => "/home/u").unwrap(),
    );

    expect(loadCallerSocket({}, () => "/home/u").unwrap()).toBe(
      bridge.unwrap(),
    );
  });

  test("rejects a relative path as the bridge does", () => {
    const path = loadCallerSocket(
      { HARNEXUS_CALL_SOCKET: "h.sock" },
      () => "/home/u",
    );

    expect(path.isErr() && path.error._tag).toBe("CallSocketPathNotAbsolute");
  });
});

describe("loadCodexHome", () => {
  test.each([
    { name: "an absolute CODEX_HOME", value: "/opt/codex", home: "/opt/codex" },
    { name: "no CODEX_HOME", value: undefined, home: "/home/u/.codex" },
    { name: "a relative CODEX_HOME", value: "codex", home: "/home/u/.codex" },
  ])("is the given folder for $name", ({ value, home }) => {
    expect(loadCodexHome({ CODEX_HOME: value }, () => "/home/u")).toBe(home);
  });
});
