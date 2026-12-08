import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result, TaggedError } from "better-result";
import { z } from "zod";

import {
  prepareDirectory,
  readTextFileIfExists,
  writeFileAtomic,
} from "../lib/fs.boundary.ts";
import { parseJson } from "../lib/json.boundary.ts";
import { isObject } from "../lib/object.ts";

class ObserverInboxUnsafe extends TaggedError("ObserverInboxUnsafe")<{
  path: string;
  message: string;
}> {}

class ObserverInboxFailed extends TaggedError("ObserverInboxFailed")<{
  path: string;
  cause: unknown;
  message: string;
}> {}

export class ObserverRequestFailed extends TaggedError(
  "ObserverRequestFailed",
)<{
  // The step that failed, so a caller in a sandbox can tell a read it may not do from a write it may not do.
  step: "beacon" | "write" | "answer";
  code: string | null;
  // False when no bridge took the request, so it had no effect and can be sent again.
  taken: boolean;
  message: string;
}> {}

const SETTING = z.object({
  enabled: z.boolean(),
  observers: z.array(z.string()).default([]),
});
type ObserverSetting = z.infer<typeof SETTING>;
const BEACON = z.object({ inbox: z.string().min(1), pid: z.number() });

// The inbox stays closed and no observer is known until they are set here, and a file that cannot be read as a setting leaves it so.
export const readObserverSetting = async (stateDir: string) =>
  (await readTextFileIfExists(join(stateDir, SETTING_FILE))).map(
    (text): ObserverSetting =>
      SETTING.safeParse(parseJson(text ?? "").unwrapOr(null)).data ?? {
        enabled: false,
        observers: [],
      },
  );

export const updateObserverSetting = (
  stateDir: string,
  change: (setting: ObserverSetting) => ObserverSetting,
) =>
  Result.gen(async function* () {
    const setting = change(yield* Result.await(readObserverSetting(stateDir)));
    yield* Result.await(prepareDirectory(stateDir));
    yield* Result.await(
      writeFileAtomic(
        join(stateDir, SETTING_FILE),
        `${JSON.stringify(setting)}\n`,
      ),
    );
    return Result.ok(setting);
  });

export const readObserverBeacon = async (stateDir: string) =>
  (await readTextFileIfExists(join(stateDir, BEACON_FILE))).map((text) => {
    const parsed = BEACON.safeParse(parseJson(text ?? "").unwrapOr(null));
    return parsed.success ? parsed.data : null;
  });

// Answers each request file left in the inbox with one line from handle, until closed.
export const serveObserverInbox = (
  stateDir: string,
  handle: (line: string) => Promise<string>,
  {
    root = tmpdir(),
    pollMs = POLL_MS,
    staleMs = STALE_MS,
  }: { root?: string; pollMs?: number; staleMs?: number } = {},
) =>
  Result.gen(async function* () {
    // A sandboxed command may write only below its working and temporary folders, so the inbox is kept in the temporary one; the name keeps the bridges of another state folder from taking its requests.
    const inbox = join(root, inboxName(stateDir));
    yield* Result.await(prepareInbox(inbox));
    yield* Result.await(
      writeFileAtomic(
        join(stateDir, BEACON_FILE),
        `${JSON.stringify({ inbox, pid: process.pid })}\n`,
      ),
    );

    const answer = async (name: string) => {
      const claimed = join(inbox, REQUESTS, `${name}.${process.pid}.claimed`);
      // Of several bridges only the one whose rename succeeds answers the request.
      if (!(await moved(join(inbox, REQUESTS, name), claimed))) return;
      const line = await readFresh(claimed, staleMs);
      await unlink(claimed).catch(() => {});
      if (line === null) return;
      await writeFileAtomic(join(inbox, ANSWERS, name), await handle(line));
    };

    let scanning = false;
    const scan = async () => {
      if (scanning) return;
      scanning = true;
      try {
        for (const name of await readdir(join(inbox, REQUESTS))) {
          // Not awaited, so a slow answer keeps no later request waiting.
          if (isRequestName(name)) void answer(name).catch(() => {});
        }

        await sweep(join(inbox, REQUESTS), staleMs);
        await sweep(join(inbox, ANSWERS), staleMs);
        // A scan that fails is tried again at the next tick.
      } catch {
      } finally {
        scanning = false;
      }
    };

    const timer = setInterval(() => void scan(), pollMs);
    timer.unref();
    return Result.ok({ inbox, close: () => clearInterval(timer) });
  });

// Leaves one request in the inbox the beacon names and waits for its answer.
export const requestObserver = (
  stateDir: string,
  line: string,
  timeoutMs: number,
  pollMs = ANSWER_POLL_MS,
) => {
  let step: "beacon" | "write" | "answer" = "beacon";
  let taken = false;
  return Result.tryPromise({
    try: async () => {
      const beacon = (await readObserverBeacon(stateDir)).unwrapOr(null);
      if (beacon === null) throw coded("ENOENT", "no bridge has opened one");
      step = "write";
      const name = `${randomUUID()}${REQUEST_SUFFIX}`;
      const request = join(beacon.inbox, REQUESTS, name);
      // Written under a name no bridge reads and renamed, so a bridge never reads half a request.
      const partial = join(beacon.inbox, REQUESTS, `.${name}.tmp`);
      const file = await open(partial, "wx", OWNER_ONLY);
      try {
        await file.writeFile(line, "utf8");
      } finally {
        await file.close();
      }

      await rename(partial, request).catch(async (cause) => {
        await unlink(partial).catch(() => {});
        throw cause;
      });
      step = "answer";
      const answer = join(beacon.inbox, ANSWERS, name);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const text = await readFile(answer, "utf8").catch(() => null);
        if (text !== null) {
          await unlink(answer).catch(() => {});
          return text.trimEnd();
        }

        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }

      // A request still in place was taken by no bridge; removing it keeps a bridge started later from answering it.
      taken = !(await unlink(request).then(
        () => true,
        () => false,
      ));
      throw coded("ETIMEDOUT", "timed out");
    },
    catch: (cause) =>
      new ObserverRequestFailed({
        step,
        code:
          isObject(cause) && typeof cause.code === "string" ? cause.code : null,
        taken,
        message: `observer inbox ${step} failed: ${cause instanceof Error ? cause.message : "unknown error"}`,
      }),
  });
};

const coded = (code: string, message: string) =>
  Object.assign(new Error(message), { code });

const inboxName = (stateDir: string) =>
  `harnexus-observer-${process.getuid?.() ?? 0}-${createHash("sha256").update(stateDir).digest("hex").slice(0, 12)}`;

const prepareInbox = (inbox: string) =>
  Result.gen(async function* () {
    // Each folder is checked before anything is made inside it, so nothing is written into a folder that is then refused.
    for (const path of [inbox, join(inbox, REQUESTS), join(inbox, ANSWERS)]) {
      yield* Result.await(
        Result.tryPromise({
          try: () =>
            mkdir(path, { mode: OWNER_ONLY_DIRECTORY }).catch((cause) => {
              if (!(isObject(cause) && cause.code === "EEXIST")) throw cause;
            }),
          catch: (cause) =>
            new ObserverInboxFailed({
              path,
              cause,
              message: `cannot prepare ${path}`,
            }),
        }),
      );
      // The temporary folder can be shared with other users, so a folder another user made first, or a link to one, is refused.
      const found = await lstat(path).catch(() => null);
      if (
        found === null ||
        !found.isDirectory() ||
        found.uid !== process.getuid?.() ||
        (found.mode & 0o077) !== 0
      )
        return Result.err(
          new ObserverInboxUnsafe({
            path,
            message: `${path} is not a private folder of this user`,
          }),
        );
    }

    return Result.ok();
  });

const moved = (from: string, to: string) =>
  rename(from, to).then(
    () => true,
    () => false,
  );

// The request's line, or null for anything but a recent regular file of this user within the size limit.
const readFresh = async (path: string, staleMs: number) => {
  const found = await lstat(path).catch(() => null);
  if (
    found === null ||
    !found.isFile() ||
    found.uid !== process.getuid?.() ||
    found.size > REQUEST_LIMIT ||
    // A request whose sender stopped waiting long ago must not act later, such as after the app is reopened.
    Date.now() - found.mtimeMs > staleMs
  )
    return null;
  return (await readFile(path, "utf8").catch(() => null))?.trim() ?? null;
};

const sweep = async (folder: string, staleMs: number) => {
  for (const name of await readdir(folder)) {
    const path = join(folder, name);
    const found = await lstat(path).catch(() => null);
    if (found !== null && Date.now() - found.mtimeMs > staleMs)
      await unlink(path).catch(() => {});
  }
};

const isRequestName = (name: string) =>
  name.endsWith(REQUEST_SUFFIX) && !name.startsWith(".");

const SETTING_FILE = "observer.json";
const BEACON_FILE = "observer-inbox.json";
const REQUESTS = "requests";
const ANSWERS = "answers";
const REQUEST_SUFFIX = ".json";
const OWNER_ONLY = 0o600;
const OWNER_ONLY_DIRECTORY = 0o700;
const REQUEST_LIMIT = 1_000_000;
const POLL_MS = 250;
const ANSWER_POLL_MS = 100;
const STALE_MS = 60_000;
