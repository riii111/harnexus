import { describe, expect, test } from "bun:test";

import {
  runningApps,
  openArguments,
  openEnvironment,
  splitVariables,
} from "./open-app-plan.ts";
import { defaultEnvironment, profileEnvironment } from "./profile.ts";

describe("openArguments", () => {
  test.each([{ name: "personal" as const }, { name: "work" as const }])(
    "starts $name with matching Electron, Codex and bridge paths",
    ({ name }) => {
      const profile = profileEnvironment("/Users/Test User", name);
      const root = `/Users/Test User/.local/state/harnexus/profiles/${name}`;

      const args = openArguments({ ...PATHS, profile }, "harnexus", profile);

      expect(args).toContain("-n");
      expect(args).toContain(`CODEX_HOME=${root}/codex`);
      expect(args).toContain(`CODEX_ELECTRON_USER_DATA_PATH=${root}/app`);
      expect(args).toContain(`HARNEXUS_STATE_PATH=${root}/threads.json`);
      expect(args).toContain("HARNEXUS_CALL_SOCKET=on");
      expect(args.slice(-2)).toEqual(["--args", `--user-data-dir=${root}/app`]);
    },
  );

  test("opens the app with the launcher as its Codex CLI and the paths the launcher needs", () => {
    const args = openArguments(PATHS, "harnexus", {});

    expect(args).toEqual([
      "-a",
      "/Applications/ChatGPT.app",
      "--env",
      "CODEX_CLI_PATH=/work/harnexus/bin/harnexus-codex",
      "--env",
      "HARNEXUS_CODEX_PATH=/Applications/ChatGPT.app/codex",
      "--env",
      "HARNEXUS_BUN_PATH=/usr/local/bin/bun",
    ]);
  });

  test("passes this shell's paths, version policy, permission mode and call socket without credentials", () => {
    const args = openArguments(PATHS, "harnexus", {
      HARNEXUS_LOG_PATH: "/tmp/harnexus.log",
      HARNEXUS_STATE_PATH: "",
      HARNEXUS_UNVERIFIED_CODEX: "pause",
      HARNEXUS_PERMISSION_MODE: "auto",
      HARNEXUS_CALL_SOCKET: "off",
      ANTHROPIC_API_KEY: "sk-fixture",
    });

    expect(args.slice(-8)).toEqual([
      "--env",
      "HARNEXUS_LOG_PATH=/tmp/harnexus.log",
      "--env",
      "HARNEXUS_UNVERIFIED_CODEX=pause",
      "--env",
      "HARNEXUS_PERMISSION_MODE=auto",
      "--env",
      "HARNEXUS_CALL_SOCKET=off",
    ]);
    expect(args.join(" ")).not.toContain("sk-fixture");
  });

  test("opens the app as it normally runs in standard mode", () => {
    const args = openArguments(PATHS, "standard", {
      HARNEXUS_LOG_PATH: "/tmp/harnexus.log",
    });

    expect(args).toEqual(["-a", "/Applications/ChatGPT.app"]);
  });
});

describe("splitVariables", () => {
  test("leaves a Codex CLI path another tool registered out of what harnexus owns", () => {
    expect(
      splitVariables({
        CODEX_CLI_PATH: "/opt/other/bin/codex-wrapper",
        HARNEXUS_BUN_PATH: "/bun",
      }),
    ).toEqual({ owned: ["HARNEXUS_BUN_PATH"], foreign: ["CODEX_CLI_PATH"] });
  });
});

describe("defaultEnvironment", () => {
  test("leaves inherited profile data and its socket out of a normal launch", () => {
    const home = "/Users/me";
    const inherited = profileEnvironment(home, "work");

    const env = defaultEnvironment(home, {
      ...inherited,
      HARNEXUS_LOG_PATH: "/var/tmp/custom.log",
      PATH: "/bin",
    });

    expect(openEnvironment("harnexus", env)).toEqual({
      HARNEXUS_LOG_PATH: "/var/tmp/custom.log",
      PATH: "/bin",
    });
    expect(openArguments(PATHS, "harnexus", env).join(" ")).not.toContain(
      "profiles/work",
    );
  });
});

describe("openEnvironment", () => {
  test("hands a standard launch none of the harnexus setup of the calling shell but keeps another tool's Codex CLI path", () => {
    const env = openEnvironment("standard", {
      PATH: "/usr/bin",
      CODEX_CLI_PATH: "/work/harnexus/bin/harnexus-codex",
      HARNEXUS_CODEX_PATH: "/codex",
      HARNEXUS_BUN_PATH: "/bun",
    });
    const other = openEnvironment("standard", {
      CODEX_CLI_PATH: "/opt/other/bin/codex-wrapper",
    });

    expect({ env, other }).toEqual({
      env: { PATH: "/usr/bin" },
      other: { CODEX_CLI_PATH: "/opt/other/bin/codex-wrapper" },
    });
  });

  test("keeps the calling shell's environment for a harnexus launch", () => {
    const shell = { PATH: "/usr/bin", HARNEXUS_LOG_PATH: "/tmp/h.log" };

    expect(openEnvironment("harnexus", shell)).toEqual(shell);
  });
});

describe("runningApps", () => {
  test("opens a fresh default instance alongside profiles but still detects an existing default", () => {
    const command = PATHS.app + "/Contents/MacOS/ChatGPT";
    const home = "/Users/Test User";
    const data = profileEnvironment(
      home,
      "side-project",
    ).CODEX_ELECTRON_USER_DATA_PATH;
    const profile = { command: `${command} --user-data-dir=${data}` };

    const running = runningApps([profile], PATHS.app, home);

    expect(running).toBe("named");
    expect(openArguments(PATHS, "harnexus", {}, running === "named")).toContain(
      "-n",
    );
    expect(runningApps([profile, { command }], PATHS.app, home)).toBe(
      "default",
    );
  });

  test.each([
    {
      name: "the app's own binary",
      command: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
      expected: "default",
    },
    {
      name: "a helper left under Contents/Frameworks",
      command:
        "/Applications/ChatGPT.app/Contents/Frameworks/Codex Helper (Renderer).app/Contents/MacOS/Codex Helper (Renderer)",
      expected: "none",
    },
    {
      name: "the bundled Codex CLI",
      command:
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server",
      expected: "none",
    },
    {
      name: "a process that only names the app",
      command: "/bin/zsh -c open /Applications/ChatGPT.app/Contents/MacOS/x",
      expected: "none",
    },
  ])("tells the app runs from $name as $expected", ({ command, expected }) => {
    expect(runningApps([{ command }], PATHS.app, "/Users/me")).toBe(expected);
  });
});

const PATHS = {
  app: "/Applications/ChatGPT.app",
  launcher: "/work/harnexus/bin/harnexus-codex",
  codex: "/Applications/ChatGPT.app/codex",
  bun: "/usr/local/bin/bun",
};
