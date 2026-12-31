import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";

import { guardUnavailableCursor } from "../features/conversation/unavailable-cursor.ts";
import { readBridgeIdentity } from "../features/diagnostics/bridge-identity.ts";
import { REPO } from "../features/diagnostics/repo.ts";
import { createObserverGateway } from "../features/link/observer-gateway.ts";
import {
  observerMayReadChild,
  parentsOf,
  observerWorkers,
} from "../infra/autonomy.boundary.ts";
import { createCloudCheckouts } from "../infra/claude/cloud-checkouts.ts";
import { cloudCli, sweepCloudLogs } from "../infra/claude/cloud.ts";
import {
  createModelCatalog,
  type EffortSettings,
  effortRule,
} from "../infra/claude/models.ts";
import {
  claudeSessionExists,
  loadClaudeModels,
  loadEffortSettings,
  readClaudeSession,
  readClaudeSubagents,
  startClaudeSession,
} from "../infra/claude/session.ts";
import {
  listClaudeConversations,
  readLastRecordUuid,
} from "../infra/claude/transcripts.ts";
import {
  cloudLinksPath,
  openCloudLinkReservations,
} from "../infra/cloud-links.ts";
import {
  cronRecordPath,
  openCronRecord,
} from "../infra/codex/automations.boundary.ts";
import { isVerifiedCodex } from "../infra/codex/protocol/versions.ts";
import { attachServerRequests } from "../infra/codex/server-requests.ts";
import { createLineInjector } from "../infra/codex/transport/inject.ts";
import { createLineRewriter } from "../infra/codex/transport/line-rewriter.ts";
import { createObserver } from "../infra/codex/transport/observe.ts";
import {
  type RelayObserver,
  relayStreams,
} from "../infra/codex/transport/relay.ts";
import { createCursorAgents } from "../infra/cursor/agent.boundary.ts";
import type { CursorModel } from "../infra/cursor/models.ts";
import { cursorSession } from "../infra/cursor/session.ts";
import {
  readExternalConversations,
  updateExternalConversations,
} from "../infra/external-conversations.ts";
import {
  readObserverSetting,
  serveObserverInbox,
} from "../infra/observer-inbox.boundary.ts";
import {
  openSideChatStore,
  sideChatsPath,
  unreadableSideChats,
} from "../infra/side-chat-store.ts";
import { enterAsBridge } from "../infra/state-locks.ts";
import { openThreadStore } from "../infra/thread-store.ts";
import {
  loadCallSocketPath,
  loadCodexHome,
  loadPermissionMode,
  loadShutdownGraceMs,
  loadStatePath,
  loadUnverifiedCodexPolicy,
} from "../lib/config.ts";
import { loadConnectionSettings } from "../lib/connection-settings.boundary.ts";
import { removeFileNow } from "../lib/fs.boundary.ts";
import {
  announceBridgeStatus,
  openServerPipes,
  readCommandOutput,
  startLineProcess,
} from "../lib/process.boundary.ts";
import { serveLinesWhenFree } from "../lib/socket.boundary.ts";
import { createBridgeLogger } from "./bridge-logging.ts";
import { connectClaudeThreads } from "./bridge-wiring.ts";
import { reportCompatibilityFailure } from "./compatibility.boundary.ts";
import {
  exitOnUnhandledRejection,
  serverFromEnv,
  signalWithLog,
  stopLingeringServer,
} from "./supervise.ts";

delete process.env.CODEX_THREAD_ID;

const CLOUD_COPY_FOLDER = "cloud-copies";

const EXTERNAL_CONVERSATIONS_FOLDER = "external-conversations";

const CLOUD_CHECKOUT_FOLDER = "checkouts";

// Must match bin/harnexus-codex.
const SERVER_OUTPUT_FD = 3;
const SERVER_INPUT_FD = 4;

// Handled so Claude processes are closed before exit; the server still learns of the exit from EOF on its input as before.
const BRIDGE_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

// The server is not a child of this process, so its exit status goes to the app and is not observable here.
const logger = createBridgeLogger(process.env);
const server = serverFromEnv(process.env);

if (
  process.argv.includes("--launcher") &&
  loadUnverifiedCodexPolicy(process.env) === "fallback"
) {
  const version = await readCommandOutput(
    process.env.HARNEXUS_CODEX_PATH ?? "",
    ["--version"],
  );
  const parsed = version.isOk()
    ? (/(\d+\.\d+\.\d+\S*)/.exec(version.value)?.[1] ?? null)
    : null;
  if (!isVerifiedCodex(parsed)) {
    logger.log({ event: "bridge_startup_failed", reason: "UnverifiedCodex" });
    announceBridgeStatus({
      ready: false,
      reason: "UnverifiedCodex",
      version: parsed,
    });
    process.exit(1);
  }
}

// Registered before anything reads or writes the state, so an offline state operation either sees this bridge or keeps it from starting.
const presence = await enterStateAsBridge();

const pipes = openServerPipes(SERVER_OUTPUT_FD, SERVER_INPUT_FD);
if (pipes.isErr()) {
  logger.log({ event: "bridge_startup_failed", reason: pipes.error._tag });
  process.exit(1);
}

logger.log({
  event: "bridge_started",
  ...(await readBridgeIdentity(REPO, process.env)),
});
const stopServer = {
  signal: signalWithLog(server, logger.log),
  graceMs: loadShutdownGraceMs(process.env),
};
const claude = await withClaude({
  ...pipes.value,
  observer: createObserver(logger.log, { shapes: "sampled" }),
});
if (
  process.argv.includes("--launcher") &&
  announceBridgeStatus({ ready: true }).isErr()
) {
  claude.closeAll();
  process.exit(1);
}

for (const signal of BRIDGE_SIGNALS) {
  process.once(signal, () => {
    logger.log({ event: "bridge_signaled", signal });
    claude.closeAll();
    process.exit(128 + constants.signals[signal]);
  });
}

process.on(
  "unhandledRejection",
  exitOnUnhandledRejection({ log: logger.log, closeAll: claude.closeAll }),
);
await relayStreams({ ...claude.streams, stopServer });
claude.endObservation();
logger.log({ event: "server_closed" });
claude.closeAll();
pipes.value.serverInput.destroy();
await stopLingeringServer({ isRunning: server.isRunning, ...stopServer });
process.exit(0);

// Whether this bridge may use the state; it does not start at all while an offline state operation runs.
async function enterStateAsBridge() {
  const statePath = loadStatePath(process.env);
  if (statePath.isErr()) return false;
  const entered = await enterAsBridge(dirname(statePath.value));
  if (entered.isOk()) {
    const path = entered.value.presence;
    process.once("exit", () => removeFileNow(path));
    return true;
  }

  if (entered.error._tag === "MaintenanceRunning") {
    logger.log({
      event: "bridge_startup_failed",
      reason: "MaintenanceRunning",
    });
    process.exit(1);
  }

  logger.log({ event: "claude_unavailable", reason: entered.error._tag });
  return false;
}

// The relay with Claude threads, or the plain relay when Claude cannot run.
async function withClaude(relay: {
  serverInput: Writable;
  serverOutput: Readable;
  observer: RelayObserver;
}) {
  const plain = () => {
    const injector = createLineInjector(process.stdout);
    const rewriter = createLineRewriter(
      guardUnavailableCursor((message) =>
        injector.inject(`${JSON.stringify(message)}\n`),
      ),
    );
    process.stdin.on("error", (error) => rewriter.destroy(error));
    return {
      streams: {
        appInput: process.stdin.pipe(rewriter),
        appOutput: injector.stream,
        ...relay,
      },
      closeAll: () => {},
      endObservation: () => {},
    };
  };

  const statePath = loadStatePath(process.env);
  if (statePath.isErr()) {
    logger.log({ event: "claude_unavailable", reason: statePath.error._tag });
    return plain();
  }

  // A bridge an offline operation cannot see writes no state, so it relays everything as it would without its thread store.
  if (!presence) return plain();

  const [store, sideChatStore, settings] = await Promise.all([
    openThreadStore(statePath.value),
    openSideChatStore(sideChatsPath(dirname(statePath.value))),
    loadConnectionSettings(process.env),
    sweepCloudLogs(join(dirname(statePath.value), CLOUD_COPY_FOLDER)),
  ]);
  // Unreadable settings leave every skill a skill, as when there are none.
  if (settings.isErr()) {
    logger.log({
      event: "connection_settings_unavailable",
      reason: settings.error._tag,
    });
  }

  // Without its thread store the bridge offers no Claude model and relays everything, so Codex threads keep working.
  if (store.isErr()) {
    logger.log({ event: "claude_unavailable", reason: store.error._tag });
    return plain();
  }

  // Which side chats were kept is unknown, so the router sends nothing to a thread that might be one.
  if (sideChatStore.isErr()) {
    logger.log({ event: "side_chat_state_unavailable" });
  }

  const adapter = settings.isOk()
    ? settings.value.externalConversationAdapter
    : null;
  const externalPath = join(
    dirname(statePath.value),
    EXTERNAL_CONVERSATIONS_FOLDER,
  );
  // Read whether or not an adapter is registered, so a chat bound before is never run as Claude after its adapter is removed; an unreadable file is left as it is.
  const externalState = await readExternalConversations(externalPath);
  if (externalState.isErr())
    logger.log({ event: "external_state_unavailable" });

  const permissionMode = loadPermissionMode(process.env);
  if (permissionMode.isErr()) {
    logger.log({
      event: "claude_unavailable",
      reason: permissionMode.error._tag,
    });
    return plain();
  }

  const catalog = createModelCatalog();
  const cursor = cursorSession({ env: process.env });
  const cursorAgents = createCursorAgents({
    stateRoot: join(dirname(statePath.value), "cursor"),
    workspaceRef: dirname(statePath.value),
  });
  let cursorModels: readonly CursorModel[] = [];
  void cursor.models().then((loaded) => {
    if (loaded.isOk()) cursorModels = loaded.value.models;
  });
  // Not awaited, since the app lists models before Claude Code can answer and holding that answer would hold every later server line; the app asks again later.
  void loadClaudeModels().then((loaded) => {
    if (loaded.isErr()) {
      logger.log({
        event: "claude_models_unavailable",
        reason: loaded.error._tag,
      });
      return;
    }

    catalog.replace(loaded.value);
    logger.log({ event: "claude_models_loaded", count: loaded.value.length });
  });
  // Read the same way, so the app's connection does not wait for it; a thread started before it is read takes the model default level.
  let effortSettings: EffortSettings = {};
  void loadEffortSettings().then((loaded) => {
    if (loaded.isErr()) {
      logger.log({
        event: "effort_settings_unavailable",
        reason: loaded.error._tag,
      });
      return;
    }

    effortSettings = loaded.value;
  });
  // The router consumes a Claude thread's requests and writes its own notifications, so the observer reads what the app sends before the router and everything the app is given, as the fixtures record a session.
  const appInjector = createLineInjector(process.stdout, (bytes) =>
    relay.observer.chunk("server_to_app", bytes),
  );
  process.stdin.on("data", (chunk: Uint8Array) =>
    relay.observer.chunk("app_to_server", chunk),
  );
  process.stdin.once("end", () => relay.observer.end("app_to_server"));
  // The bridge's own requests to the server are answered before the router reads the server output, so their responses never reach the app.
  const serverCalls = attachServerRequests(relay);
  let callSocketOpen = false;
  const connected = connectClaudeThreads({
    autonomyStatePath: statePath.value,
    store: store.value,
    sideChatStore: sideChatStore.isOk()
      ? sideChatStore.value
      : unreadableSideChats(),
    permissionMode: permissionMode.value,
    request: serverCalls.request,
    startSession: (session, signal) =>
      startClaudeSession(
        { ...session, exposeThreadId: callSocketOpen },
        undefined,
        signal,
      ),
    findSession: claudeSessionExists,
    listConversations: (cwd, since) => listClaudeConversations(cwd, { since }),
    lastRecordOf: (sessionId) => readLastRecordUuid(sessionId),
    readSession: (sessionId) => readClaudeSession(sessionId),
    readSubagents: (sessionId) => readClaudeSubagents(sessionId),
    effortRule: (model, picked) =>
      model.startsWith("cursor-")
        ? picked
        : // Unreadable settings leave threads with none picked on the model default, which is still the level the app shows.
          effortRule(effortSettings, catalog.effortsOf)(model, picked),
    claudeModels: catalog.models,
    cursor: {
      session: cursor,
      agents: cursorAgents,
      models: () => cursorModels,
    },
    cloudLinks: openCloudLinkReservations(
      cloudLinksPath(dirname(statePath.value)),
    ),
    codexHome: loadCodexHome(process.env),
    cloudSkills: settings.isOk() ? settings.value.cloudSkills : [],
    external: {
      adapter:
        adapter === null
          ? null
          : {
              settings: adapter,
              spawn: (handlers) =>
                startLineProcess(adapter.command, adapter.args, handlers),
            },
      // Names this bridge to its adapter, so an adapter's answer is never taken for another bridge's.
      bridgeId: randomUUID(),
      store: {
        initial: externalState.isOk() ? externalState.value.state : null,
        read: async () => {
          const read = await readExternalConversations(externalPath);
          return read.isOk() ? read.value.state : null;
        },
        update: async (change) =>
          (await updateExternalConversations(externalPath, change)).unwrapOr(
            null,
          ),
      },
    },
    cronRecord: openCronRecord(cronRecordPath(statePath.value)),
    // Copies of Cloud sessions are written beside the thread state, apart from any project the user works in.
    cloud: {
      cli: cloudCli(process.env),
      copyDir: join(dirname(statePath.value), CLOUD_COPY_FOLDER),
      checkouts: createCloudCheckouts(
        join(
          dirname(statePath.value),
          CLOUD_COPY_FOLDER,
          CLOUD_CHECKOUT_FOLDER,
        ),
        process.env,
      ),
    },
    send: (message) => appInjector.inject(`${JSON.stringify(message)}\n`),
    log: (event) => {
      logger.log(event);
      if (event.event === "codex_incompatible") {
        void reportCompatibilityFailure(event, process.env).then((reported) => {
          if (reported.isErr())
            logger.log({ event: "compatibility_report_failed" });
        });
      }
    },
  });
  const { router, closeAll, callGateway, observerProgress } = connected;
  // Not awaited: while another bridge holds the socket this one keeps waiting to take it over, and threads started before then go without CODEX_THREAD_ID.
  void openCallSocket(callGateway.handle).then((open) => {
    callSocketOpen = open;
  });
  void openObserverInbox(
    statePath.value,
    callGateway.deliverObserved,
    observerProgress.read,
    observerProgress.reconnect,
  );
  const appRewriter = createLineRewriter(router.fromApp);
  const serverRewriter = createLineRewriter(router.fromServer);
  process.stdin.on("error", (error) => appRewriter.destroy(error));
  return {
    streams: {
      appInput: process.stdin.pipe(appRewriter),
      appOutput: appInjector.stream,
      serverInput: serverCalls.serverInput,
      serverOutput: serverCalls.serverOutput.pipe(serverRewriter),
    },
    closeAll,
    endObservation: () => relay.observer.end("server_to_app"),
  };
}

async function openCallSocket(handle: (line: string) => Promise<string>) {
  const path = loadStatePath(process.env).andThen((statePath) =>
    loadCallSocketPath(process.env, statePath),
  );
  if (path.isErr()) {
    logger.log({ event: "call_socket_unavailable", reason: path.error._tag });
    return false;
  }

  if (path.value === null) return false;
  const served = await serveLinesWhenFree(path.value, handle, {
    onInUse: () =>
      logger.log({ event: "call_socket_unavailable", reason: "SocketInUse" }),
  });
  // A failure only leaves the socket closed; the app and its Claude threads work as before.
  if (served.isErr()) {
    logger.log({
      event: "call_socket_unavailable",
      reason: served.error._tag,
    });
    return false;
  }

  logger.log({ event: "call_socket_listening" });
  return true;
}

async function openObserverInbox(
  statePath: string,
  deliver: Parameters<typeof createObserverGateway>[0]["deliver"],
  readProgress: NonNullable<
    Parameters<typeof createObserverGateway>[0]["readProgress"]
  >,
  readReconnect: NonNullable<
    Parameters<typeof createObserverGateway>[0]["readReconnect"]
  >,
) {
  const stateDir = dirname(statePath);
  const readSetting = async () =>
    (await readObserverSetting(stateDir)).unwrapOr({
      enabled: false,
      observers: [],
    });
  if (!(await readSetting()).enabled) return;
  const served = await serveObserverInbox(
    stateDir,
    createObserverGateway({
      readSetting,
      parents: (source) => parentsOf(statePath, source),
      workers: (source, parent, generation) =>
        observerWorkers(statePath, source, parent, generation),
      deliver,
      authorizeProgress: (source, args) =>
        observerMayReadChild(
          statePath,
          source,
          args.threadId,
          args.generation,
          args.childThreadId,
        ),
      readProgress,
      readReconnect,
    }).handle,
  );
  // A failure only leaves the inbox closed; the app and its threads work as before.
  logger.log(
    served.isErr()
      ? { event: "observer_inbox_unavailable", reason: served.error._tag }
      : { event: "observer_inbox_listening" },
  );
}
