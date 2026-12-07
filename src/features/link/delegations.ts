import { parseJson } from "../../lib/json.boundary.ts";
import { isObject } from "../../lib/object.ts";

export type DelegationWatch = ReturnType<typeof createDelegationWatch>;

export type TurnSettings = { model: string | null; effort: string | null };

export type CreatedThread = NonNullable<ReturnType<DelegationWatch["expect"]>>;

export type FirstTurn = {
  threadId: string;
  expected: TurnSettings;
  actual: TurnSettings;
  refused: boolean;
  // Why the bridge refused a turn it runs itself after the settings check passed, such as directory_unknown.
  refusal: string | null;
};

// unknown: the thread may exist although its first turn was not seen, so the create must not be repeated.
export type CreateOutcome = {
  result: unknown;
  firstTurn: FirstTurn | null;
  threadId: string | null;
  unknown: boolean;
};

type FirstTurnRefusal =
  | {
      kind: "settings";
      threadId: string;
      expected: TurnSettings;
      actual: TurnSettings;
      difference: string;
    }
  | { kind: "bridge"; threadId: string; reason: string };

// Matches each created thread's first turn/start to the create_thread call that made it.
export const createDelegationWatch = ({
  armedMs = CHECK_ARMED_MS,
}: {
  armedMs?: number;
} = {}) => {
  // The app answers create_thread with a provisional id only; the real id first appears in the new thread's turn/start, whose tool output names the calling thread.
  // At most one unconfirmed create per caller, since nothing in the first turn tells two creates of one caller apart.
  // A Codex caller's own create_thread never passes through the bridge, so a caller must not mix it with socket creates in parallel.
  const waiters = new Map<string, Waiter>();
  // So a late or repeated first turn never answers a later create_thread.
  const claimed = new Set<string>();
  // So the app resending a refused first turn never gets it run.
  const refusedThreads = new Set<string>();
  // The router sets and clears an entry in the same tick as observe, so it never outlives the turn it was set for.
  const starting = new Map<string, (refusal: string | null) => void>();

  // Whether a thread's first turn/start may run, checked against the create its caller waits on.
  const observe = (
    sourceThreadId: string,
    threadId: string,
    actual: TurnSettings = NOT_GIVEN,
    // The waiter stays open for the bridge's verdict, since the bridge can still refuse a Claude turn that passed the check.
    bridgeRuns = false,
    delegationText?: string,
  ) => {
    if (refusedThreads.has(threadId)) return false;
    const waiter = waiters.get(sourceThreadId);
    // A normal create from the same parent can be in flight too. Only this
    // attempt's marker may settle its autonomous watcher or admit its child.
    if (
      waiter?.correlation &&
      waiter.named !== threadId &&
      delegationMarker(delegationText) !== waiter.correlation.marker
    )
      return true;
    if (waiter?.named === threadId) {
      waiters.delete(sourceThreadId);
      return settle(waiter, threadId, actual, bridgeRuns);
    }

    if (claimed.has(threadId)) return true;
    claimed.add(threadId);
    // A thread nobody waits for is ignored.
    if (waiter === undefined || waiter.named !== null) return true;
    waiters.delete(sourceThreadId);
    return settle(waiter, threadId, actual, bridgeRuns);
  };

  const started = (threadId: string, refusal: string | null) => {
    const waiting = starting.get(threadId);
    if (waiting === undefined) return;
    // So the app resending a refused turn never runs a worker its creator was told never ran.
    if (refusal !== null) refusedThreads.add(threadId);
    waiting(refusal);
    starting.delete(threadId);
  };

  const expect = (
    sourceThreadId: string,
    {
      expected = NOT_GIVEN,
      correlation,
    }: { expected?: TurnSettings; correlation?: Correlation } = {},
  ) => {
    if (waiters.has(sourceThreadId)) return null;
    let resolve: (turn: FirstTurn | null) => void = () => {};
    const seen = new Promise<FirstTurn | null>((done) => {
      resolve = done;
    });
    let settled = false;
    // A timed-out wait leaves the check armed, so a late first turn on the wrong model is still refused until this timer or a cancel disarms it.
    const disarm = setTimeout(() => cancel(), armedMs);
    disarm.unref();
    const waiter: Waiter = {
      expected,
      named: null,
      ...(correlation !== undefined && { correlation }),
      settle: (turn) => {
        if (turn !== null && !turn.refused && turn.refusal === null)
          correlation?.accepted(turn.threadId);
        settled = true;
        clearTimeout(disarm);
        resolve(turn);
      },
    };
    // Registered before create_thread is sent, since the new thread's turn/start can arrive before the tool answer.
    waiters.set(sourceThreadId, waiter);
    const cancel = () => {
      if (waiters.get(sourceThreadId) === waiter) {
        waiters.delete(sourceThreadId);
      }

      waiter.settle(null);
    };

    return {
      wait: async (timeoutMs: number) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<null>((done) => {
          timer = setTimeout(() => done(null), timeoutMs);
        });
        const turn = await Promise.race([seen, timedOut]);
        clearTimeout(timer);
        return turn;
      },
      cancel,
      claim: (threadId: string) => {
        claimed.add(threadId);
        if (!settled) waiter.named = threadId;
      },
    };
  };

  const settle = (
    waiter: Waiter,
    threadId: string,
    actual: TurnSettings,
    bridgeRuns: boolean,
  ) => {
    const refused =
      differs(waiter.expected.model, actual.model) ||
      differs(waiter.expected.effort, actual.effort);
    if (refused) refusedThreads.add(threadId);
    const turn = { threadId, expected: waiter.expected, actual, refused };
    if (bridgeRuns && !refused) {
      starting.set(threadId, (refusal) => waiter.settle({ ...turn, refusal }));
    } else {
      waiter.settle({ ...turn, refusal: null });
    }

    return !refused;
  };

  return { observe, started, expect };
};

export const concludeCreate = async (
  created: CreatedThread,
  {
    answer,
    waitMs,
    mayExist = false,
    keepArmed = true,
  }: {
    // Null when the app gave none; mayExist then says whether the call may still have made the thread.
    answer: { result: unknown } | null;
    // Null for a caller that needs no more than the id the answer names.
    waitMs: number | null;
    mayExist?: boolean;
    // False for a caller that never reports a late first turn.
    keepArmed?: boolean;
  },
): Promise<CreateOutcome> => {
  const result = answer?.result ?? null;
  const failed = isObject(result) && result.isError === true;
  // An error answer can still name the thread it made, whose first turn must then never answer another create.
  const named = answeredThreadId(result);
  if (named !== null) created.claim(named);
  // The app may answer with an error because the first turn was refused, so a turn already seen is still reported.
  const firstTurn =
    waitMs === null ? null : await created.wait(failed ? 0 : waitMs);
  const exists = named !== null || mayExist || (answer !== null && !failed);
  // A thread that may exist keeps its check armed, so a late turn on the wrong model is still refused.
  if (firstTurn === null && !(keepArmed && exists)) created.cancel();
  return {
    result,
    firstTurn,
    threadId: firstTurn?.threadId ?? named,
    unknown: firstTurn === null && exists,
  };
};

export const firstTurnRefusal = (
  turn: FirstTurn | null,
): FirstTurnRefusal | null => {
  if (turn === null) return null;
  // A turn refused on its settings is never run by the bridge, so it has no refusal of its own.
  if (turn.refused) {
    return {
      kind: "settings",
      threadId: turn.threadId,
      expected: turn.expected,
      actual: turn.actual,
      difference: refusalOf(turn.expected, turn.actual),
    };
  }

  return turn.refusal === null
    ? null
    : { kind: "bridge", threadId: turn.threadId, reason: turn.refusal };
};

type Correlation = { marker: string; accepted: (threadId: string) => void };

type Waiter = {
  correlation?: Correlation;
  expected: TurnSettings;
  // The thread the app's answer named, whose first turn alone settles this waiter.
  named: string | null;
  settle: (turn: FirstTurn | null) => void;
};

const differs = (expected: string | null, actual: string | null) =>
  // A value the app leaves out cannot confirm what was asked, so it refuses the turn like a different one; a setting nobody asked for is not checked.
  expected !== null && expected !== actual;

const refusalOf = (expected: TurnSettings, actual: TurnSettings) =>
  (["model", "effort"] as const)
    .filter((key) => differs(expected[key], actual[key]))
    .map((key) =>
      actual[key] === null
        ? `did not say which ${key} (expected ${expected[key]})`
        : `asked for ${key} ${actual[key]} instead of ${expected[key]}`,
    )
    .join(" and ");

const NOT_GIVEN: TurnSettings = { model: null, effort: null };

// Creating a worktree can take long, so the first turn is waited for this long before the answer says the outcome is unknown.
export const FIRST_TURN_WAIT_MS = 120_000;
const CHECK_ARMED_MS = 600_000;

export const answeredThreadId = (answer: unknown) => {
  if (!isObject(answer)) return null;
  // A provisional id such as clientThreadId is not a thread id, so only an explicit threadId or thread.id in the app's create_thread answer counts.
  const structured = threadIdField(answer.structuredContent);
  if (structured !== null) return structured;
  const content = Array.isArray(answer.content) ? answer.content : [];
  for (const item of content) {
    if (!isObject(item) || item.type !== "text") continue;
    if (typeof item.text !== "string") continue;
    const parsed = parseJson(item.text);
    const threadId = parsed.isOk() ? threadIdField(parsed.value) : null;
    if (threadId !== null) return threadId;
  }

  return null;
};

const threadIdField = (value: unknown): string | null => {
  if (!isObject(value)) return null;
  if (typeof value.threadId === "string" && value.threadId !== "") {
    return value.threadId;
  }

  const nested = isObject(value.thread) ? value.thread.id : undefined;
  return typeof nested === "string" && nested !== "" ? nested : null;
};

export const delegationSource = (params: Record<string, unknown>) => {
  const message = delegatedMessage(params);
  // Only the create_thread tool output names the thread that created the one it starts.
  return message?.tool === "create_thread" ? message.sourceThreadId : null;
};

export const delegatedMessage = (params: Record<string, unknown>) =>
  toolMessage(params, DELEGATING_TOOLS);

export const automationPrompt = (params: Record<string, unknown>) =>
  toolMessage(params, AUTOMATION_TOOLS);

const toolMessage = (
  params: Record<string, unknown>,
  tools: ReadonlySet<string>,
) => {
  const output = params.toolOutput;
  if (
    !isObject(output) ||
    typeof output.name !== "string" ||
    !tools.has(output.name)
  ) {
    return null;
  }

  const texts = outputTexts(output.output);
  // Only an output made of text can reach Claude.
  if (texts === null) return null;
  const text = texts.join("\n");
  return {
    tool: output.name,
    text,
    // The app writes the sender as <source_thread_id>…</source_thread_id> in the text.
    sourceThreadId: sourceThread(text, true),
    toolOutput: {
      name: output.name,
      namespace: typeof output.namespace === "string" ? output.namespace : null,
      output:
        typeof output.output === "string" ? output.output : textItems(texts),
    },
  };
};

const textItems = (
  texts: readonly string[],
): readonly { type: "input_text"; text: string }[] =>
  texts.map((text) => ({ type: "input_text", text }));

const outputTexts = (body: unknown) => {
  if (typeof body === "string") return [body];
  if (!Array.isArray(body) || body.length === 0) return null;
  const texts: string[] = [];
  for (const item of body) {
    if (
      !isObject(item) ||
      item.type !== "input_text" ||
      typeof item.text !== "string"
    ) {
      return null;
    }

    texts.push(item.text);
  }

  return texts;
};

const delegationMarker = (text: string | undefined) =>
  /^\s*<codex_delegation>\s*<source_thread_id>\s*[^<\s]+\s*<\/source_thread_id>\s*<(?:input|prompt)>\s*(\[harnexus-delegation:[0-9a-f-]+\])(?:\r?\n|<\/)/.exec(
    text ?? "",
  )?.[1];

// Thread reads can truncate the input; keep its available prefix for correlation.
export const delegationFields = (text: string) => ({
  source: sourceThread(text, false) ?? "",
  input: unescapeXml(/<input>([\s\S]*?)(?:<\/input>|$)/.exec(text)?.[1] ?? ""),
});

const sourceThread = (text: string, strict: boolean) => {
  for (const match of text.matchAll(SOURCE_THREAD)) {
    const source = match[1];
    if (source !== undefined && (!strict || /^[0-9A-Za-z_-]+$/.test(source)))
      return source;
  }

  return null;
};

const unescapeXml = (text: string) =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

// The message another thread sent arrives as the output of the codex_app call that sent it.
const DELEGATING_TOOLS: ReadonlySet<string> = new Set([
  "create_thread",
  "send_message_to_thread",
]);

// Each run of an automation a model made brings its prompt as the output of the automation_update call that made it, not as typed text.
const AUTOMATION_TOOLS: ReadonlySet<string> = new Set(["automation_update"]);

const SOURCE_THREAD = /<source_thread_id>\s*([^<\s]+)\s*<\/source_thread_id>/g;
