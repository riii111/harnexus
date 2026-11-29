import { createHash } from "node:crypto";

import { parseJson } from "../../../lib/json.boundary.ts";
import { isObject } from "../../../lib/object.ts";
import { type ShapePath, shapeKey, shapeOf } from "../protocol/shape.ts";
import { createLineSplitter } from "./line-splitter.ts";
import type { Direction } from "./relay.ts";

// Only identifiers and structural schema reach an event, so params, conversations, code and credentials never do.
export type ObservationEvent =
  | {
      event: "rpc_message";
      direction: Direction;
      kind: MessageKind;
      method: string | null;
      id: RequestId | null;
      tools: readonly ToolDefinition[];
      mcpStartup: McpStartup | null;
      threadOpen: ThreadOpen | null;
    }
  | { event: "rpc_unobserved"; direction: Direction; reason: UnobservedReason }
  | {
      event: "rpc_shape";
      direction: Direction;
      kind: MessageKind;
      method: string | null;
      shape: string;
      paths: readonly ShapePath[];
    };

const OBSERVATION_EVENTS: Record<ObservationEvent["event"], true> = {
  rpc_message: true,
  rpc_unobserved: true,
  rpc_shape: true,
};

export const isObservationEvent = (entry: {
  event: string;
}): entry is ObservationEvent => Object.hasOwn(OBSERVATION_EVENTS, entry.event);

type MessageKind = "request" | "notification" | "response" | "error_response";

type UnobservedReason =
  | "invalid_json"
  | "not_object"
  | "unknown_shape"
  | "too_large";

type RequestId = string | number;

type ToolDefinition = { name: string; inputSchema: SchemaShape };

// The error text is free-form, so only the failures the codex_app diagnosis needs are named.
type McpStartup = {
  server: string;
  status: "starting" | "ready" | "failed" | "cancelled" | "<redacted>";
  failure: "pipe_closed" | "pipe_missing" | "other" | null;
};

// How the app opens a side chat: the fields a thread/start or thread/fork names, and what the server says it opened. Field names outside the protocol, ids and text are never kept; a missing ephemeral reads as null, which a Rust client sends for false.
type ThreadOpen =
  | {
      side: "request";
      params: readonly string[];
      ephemeral: boolean | null;
      threadSource: string | null;
    }
  | {
      side: "response";
      ephemeral: boolean | null;
      forked: boolean;
      hasParent: boolean;
    };

type SchemaShape =
  | boolean
  | string
  | number
  | null
  | SchemaShape[]
  | { [key: string]: SchemaShape };

const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;

// Records what the relayed messages look like, without altering the relayed bytes.
export const createObserver = (
  record: (event: ObservationEvent) => void,
  {
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    shapes: shapeMode = "off",
  }: { maxLineBytes?: number; shapes?: "off" | "sampled" | "every" } = {},
) => {
  const requests = createRequestTracker();
  const shapes =
    shapeMode === "off" ? null : createShapeSampler(shapeMode === "every");

  const observeLine = (direction: Direction, bytes: Uint8Array) => {
    const text = decoder.decode(bytes);
    if (text.trim() === "") return;
    const parsed = parseJson(text);
    if (parsed.isErr()) {
      record({ event: "rpc_unobserved", direction, reason: "invalid_json" });
      return;
    }

    // JSON.parse only produces JSON values.
    const message = parsed.value as Json;
    if (!isObject(message)) {
      record({ event: "rpc_unobserved", direction, reason: "not_object" });
      return;
    }

    const kind = classify(message);
    if (kind === null) {
      record({ event: "rpc_unobserved", direction, reason: "unknown_shape" });
      return;
    }

    const lookupId = trackingId(message.id);
    const id = requestId(message.id);
    const method =
      kind === "response" || kind === "error_response"
        ? requests.takeMethod(direction, lookupId)
        : identifier(String(message.method));
    if (kind === "request") requests.remember(direction, lookupId, method);
    const tools = toolDefinitions(kind, method, message);
    const mcpStartup = mcpStartupStatus(kind, method, message);
    const threadOpen = threadOpenShape(direction, kind, method, message);
    record({
      event: "rpc_message",
      direction,
      kind,
      method,
      id,
      tools,
      mcpStartup,
      threadOpen,
    });
    const shape = shapes?.sample(direction, kind, method, message) ?? null;
    if (shape !== null) {
      record({ event: "rpc_shape", direction, kind, method, ...shape });
    }
  };

  const splitterFor = (direction: Direction) =>
    createLineSplitter(maxLineBytes, (line) => {
      if (line.kind === "oversized") {
        record({ event: "rpc_unobserved", direction, reason: "too_large" });
      } else {
        observeLine(direction, line.bytes);
      }
    });
  const splitters = {
    app_to_server: splitterFor("app_to_server"),
    server_to_app: splitterFor("server_to_app"),
  };

  return {
    chunk: (direction: Direction, chunk: Uint8Array) => {
      splitters[direction].push(chunk);
    },
    end: (direction: Direction) => {
      splitters[direction].end();
    },
  };
};

export const serializeObservationEvent = (entry: ObservationEvent) => {
  switch (entry.event) {
    case "rpc_message":
      return {
        event: entry.event,
        direction: entry.direction,
        kind: entry.kind,
        method: entry.method,
        id: entry.id,
        ...(entry.mcpStartup !== null && {
          mcpStartup: {
            server: entry.mcpStartup.server,
            status: entry.mcpStartup.status,
            failure: entry.mcpStartup.failure,
          },
        }),
        ...(entry.threadOpen !== null && {
          threadOpen:
            entry.threadOpen.side === "request"
              ? {
                  params: entry.threadOpen.params,
                  ephemeral: entry.threadOpen.ephemeral,
                  threadSource: entry.threadOpen.threadSource,
                }
              : {
                  ephemeral: entry.threadOpen.ephemeral,
                  forked: entry.threadOpen.forked,
                  hasParent: entry.threadOpen.hasParent,
                },
        }),
        ...(entry.tools.length > 0 && {
          tools: entry.tools.map(({ name, inputSchema }) => ({
            name,
            inputSchema,
          })),
        }),
      };
    case "rpc_unobserved":
      return {
        event: entry.event,
        direction: entry.direction,
        reason: entry.reason,
      };
    case "rpc_shape":
      return {
        event: entry.event,
        direction: entry.direction,
        kind: entry.kind,
        method: entry.method,
        shape: entry.shape,
        paths: entry.paths,
      };
  }
};

const createShapeSampler = (every: boolean) => {
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  return {
    sample: (
      direction: Direction,
      kind: MessageKind,
      method: string | null,
      message: JsonObject,
    ) => {
      // The count of recorded shapes is capped, so a stream of deltas cannot fill the log.
      if (seen.size >= MAX_SHAPES) return null;
      // Each variant is sampled on its own, so a rare one is still walked when it first comes.
      const methodKey = `${direction}:${kind}:${method}:${variantOf(message)}`;
      const count = (counts.get(methodKey) ?? 0) + 1;
      if (counts.size < MAX_SHAPES || counts.has(methodKey))
        counts.set(methodKey, count);
      // Walking a message again costs time before each line is relayed, so after the first few of a method and variant only one in a hundred is walked; recorded sessions, which nothing waits on, are walked whole.
      if (
        !every &&
        count > SHAPE_EVERY_FIRST &&
        count % SHAPE_EVERY_LATER !== 0
      )
        return null;
      const paths = shapeOf(message);
      const shape = shapeKey(paths);
      if (seen.has(`${methodKey}:${shape}`)) return null;
      seen.add(`${methodKey}:${shape}`);
      return { shape, paths };
    },
  };
};

// The variant of an item or event notification, which carries many under one method.
const variantOf = (message: JsonObject) => {
  const params = asObject(message.params);
  const type =
    asObject(params?.item)?.type ?? asObject(params?.msg)?.type ?? null;
  return typeof type === "string" ? type.slice(0, 64) : "";
};

const MAX_SHAPES = 300;
const SHAPE_EVERY_FIRST = 20;
const SHAPE_EVERY_LATER = 100;

// The method each pending request asked for, looked up when its response, which carries only an id, arrives.
const createRequestTracker = () => {
  const pending = new Map<string, string>();
  const key = (direction: Direction, id: RequestId) =>
    `${direction}:${typeof id}:${id}`;
  return {
    remember: (
      direction: Direction,
      id: RequestId | null,
      method: string | null,
    ) => {
      if (id === null || method === null) return;
      // Some requests are never answered, so the map is bounded.
      if (pending.size >= MAX_PENDING_REQUESTS) {
        const oldest = pending.keys().next();
        if (!oldest.done) pending.delete(oldest.value);
      }

      pending.set(key(direction, id), method);
    },
    takeMethod: (direction: Direction, id: RequestId | null) => {
      if (id === null) return null;
      const requestKey = key(opposite(direction), id);
      const method = pending.get(requestKey) ?? null;
      pending.delete(requestKey);
      return method;
    },
  };
};

const classify = (message: JsonObject): MessageKind | null => {
  if (typeof message.method === "string") {
    return "id" in message ? "request" : "notification";
  }

  if (!("id" in message)) return null;
  if ("error" in message) return "error_response";
  if ("result" in message) return "response";
  return null;
};

const toolDefinitions = (
  kind: MessageKind,
  method: string | null,
  message: JsonObject,
): ToolDefinition[] => {
  // Only the fields the app-server protocol defines for tool definitions are read, so a { name, inputSchema } inside arguments or other bodies is never recorded.
  if (kind === "request" && method === "thread/start") {
    const params = asObject(message.params);
    return dynamicTools(asArray(params?.dynamicTools), null, 0);
  }

  if (kind === "response" && method === "mcpServerStatus/list") {
    const servers = asArray(asObject(message.result)?.data);
    return servers.flatMap((server) => mcpServerTools(asObject(server)));
  }

  return [];
};

const mcpStartupStatus = (
  kind: MessageKind,
  method: string | null,
  message: JsonObject,
): McpStartup | null => {
  if (kind !== "notification" || method !== "mcpServer/startupStatus/updated") {
    return null;
  }

  const params = asObject(message.params);
  const status = params?.status;
  const error = params?.error;
  return {
    server:
      typeof params?.name === "string" ? identifier(params.name) : REDACTED,
    status:
      typeof status === "string" && STARTUP_STATES.has(status)
        ? (status as McpStartup["status"])
        : REDACTED,
    failure: startupFailure(error),
  };
};

const threadSource = (value: Json | undefined) => {
  if (typeof value !== "string") return null;
  // Besides its fixed values, threadSource carries any feature name the client picks; only a plain lowercase word is kept, since a side chat may be told apart by that name, while a value with digits, case or separators could be a key or a path.
  return SOURCE_LABEL.test(value) ? value : REDACTED;
};

const threadOpenShape = (
  direction: Direction,
  kind: MessageKind,
  method: string | null,
  message: JsonObject,
): ThreadOpen | null => {
  if (method !== "thread/start" && method !== "thread/fork") return null;
  if (kind === "request" && direction === "app_to_server") {
    const params = asObject(message.params) ?? {};
    const names = Object.keys(params).map((name) =>
      THREAD_OPEN_PARAMS.has(name) ? name : REDACTED,
    );
    return {
      side: "request",
      params: [...new Set(names)].sort(),
      ephemeral: asBoolean(params.ephemeral),
      threadSource: threadSource(params.threadSource),
    };
  }

  if (kind === "response" && direction === "server_to_app") {
    const thread = asObject(asObject(message.result)?.thread);
    return {
      side: "response",
      ephemeral: asBoolean(thread?.ephemeral),
      forked: typeof thread?.forkedFromId === "string",
      hasParent: typeof thread?.parentThreadId === "string",
    };
  }

  return null;
};

const startupFailure = (error: Json | undefined): McpStartup["failure"] => {
  if (error === undefined || error === null) return null;
  // The protocol types the error as `string | null`.
  if (typeof error !== "string") return "other";
  if (error.includes("pipe closed")) return "pipe_closed";
  if (error.includes("did not provide CODEX_APP_TOOLS_PIPE_PATH")) {
    return "pipe_missing";
  }

  return "other";
};

const dynamicTools = (
  specs: Json[],
  namespace: string | null,
  depth: number,
): ToolDefinition[] => {
  // Observation runs before each chunk is relayed and must not overflow the stack, so nesting beyond MAX_DEPTH is not followed.
  if (depth > MAX_DEPTH) return [];
  return specs.flatMap((value) => {
    const spec = asObject(value);
    if (typeof spec?.name !== "string") return [];
    const name = namespace === null ? spec.name : `${namespace}.${spec.name}`;
    // A namespace spec ({ name, tools: [...] }) prefixes its tools as "namespace.tool".
    if (Array.isArray(spec.tools)) {
      return dynamicTools(spec.tools, name, depth + 1);
    }

    return [toolDefinition(name, spec.inputSchema)];
  });
};

const mcpServerTools = (server: JsonObject | null): ToolDefinition[] => {
  const tools = asObject(server?.tools);
  if (tools === null || typeof server?.name !== "string") return [];
  const serverName = server.name;
  return Object.values(tools).flatMap((value) => {
    const tool = asObject(value);
    if (typeof tool?.name !== "string") return [];
    return [toolDefinition(`${serverName}.${tool.name}`, tool.inputSchema)];
  });
};

const toolDefinition = (
  name: string,
  inputSchema: Json | undefined,
): ToolDefinition => ({
  name: identifier(name),
  inputSchema: sanitizeSchema(inputSchema ?? null, 0),
});

const sanitizeSchema = (value: Json, depth: number): SchemaShape => {
  if (typeof value === "boolean") return value;
  if (!isObject(value) || depth > MAX_DEPTH) return REDACTED;
  const shape: { [key: string]: SchemaShape } = {};
  for (const [key, child] of Object.entries(value)) {
    // Only structural keywords are kept: literal values (enum, const, default, examples) and free text (description, title, pattern) can carry arbitrary data even in a legitimate tool definition.
    const kept = sanitizeKeyword(key, child, depth + 1);
    if (kept !== undefined) shape[key] = kept;
  }

  return shape;
};

const sanitizeKeyword = (
  key: string,
  value: Json,
  depth: number,
): SchemaShape | undefined => {
  switch (key) {
    case "type":
      return schemaTypes(value);
    case "required":
      return asArray(value).filter(
        (name): name is string =>
          typeof name === "string" && IDENTIFIER.test(name),
      );
    case "$ref":
      return typeof value === "string" && LOCAL_REF.test(value)
        ? value
        : undefined;
    case "nullable":
      return typeof value === "boolean" ? value : undefined;
    case "enum":
    case "const":
      return REDACTED;
    case "properties":
    case "definitions":
    case "$defs":
      return schemaMap(value, depth);
    case "items":
    case "additionalProperties":
    case "not":
      return Array.isArray(value)
        ? value.map((item) => sanitizeSchema(item, depth))
        : sanitizeSchema(value, depth);
    case "prefixItems":
    case "anyOf":
    case "oneOf":
    case "allOf":
      return asArray(value).map((item) => sanitizeSchema(item, depth));
    default:
      return undefined;
  }
};

const schemaTypes = (value: Json): SchemaShape | undefined => {
  if (typeof value === "string") {
    return SCHEMA_TYPES.has(value) ? value : undefined;
  }

  if (!Array.isArray(value)) return undefined;
  return value.filter(
    (type): type is string =>
      typeof type === "string" && SCHEMA_TYPES.has(type),
  );
};

const schemaMap = (value: Json, depth: number): SchemaShape | undefined => {
  if (!isObject(value)) return undefined;
  const entries: { [key: string]: SchemaShape } = {};
  for (const [name, schema] of Object.entries(value)) {
    if (IDENTIFIER.test(name)) entries[name] = sanitizeSchema(schema, depth);
  }

  return entries;
};

const trackingId = (value: Json | undefined): RequestId | null => {
  if (typeof value === "string" && !IDENTIFIER.test(value)) {
    return `~${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
  }

  return requestId(value);
};

const requestId = (value: Json | undefined): RequestId | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return identifier(value);
  return null;
};

const identifier = (value: string) =>
  IDENTIFIER.test(value) ? value : REDACTED;

const opposite = (direction: Direction): Direction =>
  direction === "app_to_server" ? "server_to_app" : "app_to_server";

const asObject = (value: Json | undefined) => (isObject(value) ? value : null);

const asBoolean = (value: Json | undefined) =>
  typeof value === "boolean" ? value : null;

const asArray = (value: Json | undefined) =>
  Array.isArray(value) ? value : [];

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const decoder = new TextDecoder();
const IDENTIFIER = /^[A-Za-z0-9_$.:/-]{1,128}$/;
const REDACTED = "<redacted>";
const MAX_DEPTH = 32;
const MAX_PENDING_REQUESTS = 10_000;

const SOURCE_LABEL = /^[a-z][a-z_]{0,39}$/;
// The fields of ThreadStartParams and ThreadForkParams in the app-server protocol.
const THREAD_OPEN_PARAMS = new Set([
  "allowProviderModelFallback",
  "approvalPolicy",
  "approvalsReviewer",
  "baseInstructions",
  "beforeTurnId",
  "config",
  "cwd",
  "daybreakEnabled",
  "deferGoalContinuation",
  "developerInstructions",
  "dynamicTools",
  "environments",
  "ephemeral",
  "excludeTurns",
  "experimentalRawEvents",
  "historyMode",
  "lastTurnId",
  "model",
  "modelProvider",
  "multiAgentMode",
  "path",
  "permissions",
  "personality",
  "projectId",
  "runtimeWorkspaceRoots",
  "sandbox",
  "selectedCapabilityRoots",
  "serviceName",
  "serviceTier",
  "sessionStartSource",
  "threadId",
  "threadSource",
]);

const LOCAL_REF = /^#\/(definitions|\$defs)\/[A-Za-z0-9_$.:-]{1,128}$/;
const STARTUP_STATES = new Set(["starting", "ready", "failed", "cancelled"]);
const SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);
