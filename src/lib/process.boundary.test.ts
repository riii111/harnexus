import { describe, expect, spyOn, test } from "bun:test";

import {
  readCommandOutput,
  runCommand,
  signalProcess,
  startDetachedCommand,
} from "./process.boundary.ts";

describe("signalProcess", () => {
  test("keeps the errno code of a signal the system refuses", () => {
    const kill = spyOn(process, "kill").mockImplementation(() => {
      // oxlint-disable-next-line harnexus/no-throw-try-catch -- fakes process.kill, which reports refusals by throwing.
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });

    const sent = signalProcess(4242, "SIGTERM");
    kill.mockRestore();

    expect(sent.isErr() && sent.error.code).toBe("EPERM");
  });
});

describe("readCommandOutput", () => {
  test("returns what the command printed", async () => {
    const read = await readCommandOutput("/bin/echo", ["hello"]);

    expect(read.isOk() && read.value).toBe("hello\n");
  });

  test.each([
    {
      name: "a command that exits with an error",
      file: "/usr/bin/false",
      args: [],
      timeoutMs: 1000,
    },
    {
      name: "a command that runs past the timeout",
      file: "/bin/sleep",
      args: ["5"],
      timeoutMs: 50,
    },
  ])("reports $name as a failure", async ({ file, args, timeoutMs }) => {
    const read = await readCommandOutput(file, args, timeoutMs);

    expect(read.isErr() && read.error._tag).toBe("CommandFailed");
  });
});

describe("runCommand", () => {
  test("returns the exit status and output of a failing command", async () => {
    const ran = await runCommand("/bin/sh", ["-c", "echo no >&2; exit 3"], {});

    expect(ran.isOk() && ran.value).toEqual({
      status: 3,
      stdout: "",
      stderr: "no\n",
    });
  });

  test("stops a command that runs past the timeout", async () => {
    const ran = await runCommand("/bin/sleep", ["5"], {}, 50);

    expect(ran.isErr() && ran.error.message).toBe(
      "/bin/sleep was stopped after 50 ms",
    );
  });
});

describe("startLineProcess", () => {
  test("keeps adapter stderr out of the bridge while forwarding stdout lines", async () => {
    const module = new URL("./process.boundary.ts", import.meta.url).href;
    const bridge = `
      import { startLineProcess } from ${JSON.stringify(module)};
      await new Promise((resolve) => {
        startLineProcess("/bin/sh", ["-c", "echo 'adapter line'; echo 'adapter diagnostic' >&2"], {
          onLine: (line) => console.log(JSON.stringify(line)),
          onExit: resolve,
        });
      });
    `;

    const run = await runCommand(
      process.execPath,
      ["--no-env-file", "--config=/dev/null", "-e", bridge],
      {},
      4_000,
    );

    expect(run.isOk() && run.value).toEqual({
      status: 0,
      stdout: '"adapter line"\n',
      stderr: "",
    });
  });
});

describe("startDetachedCommand", () => {
  test("reports an executable that cannot be started", async () => {
    const started = await startDetachedCommand(
      "/nonexistent/harnexus-notifier",
      [],
    );
    expect(started.isErr() && started.error._tag).toBe("CommandFailed");
  });
  test("returns on spawn without waiting for a notification command's exit status", async () => {
    const started = await startDetachedCommand("/usr/bin/false", []);
    expect(started.isOk()).toBe(true);
  });
});
