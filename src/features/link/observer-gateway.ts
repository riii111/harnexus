import { parseJson } from "../../lib/json.boundary.ts";
import { isObject } from "../../lib/object.ts";

export const OBSERVER_PROTOCOL_VERSION = 1;

// What the observer inbox answers. It shares nothing with the call socket's tools, so a request that names one is refused here and no thread is created or messaged.
export const createObserverGateway = ({
  isEnabled,
}: {
  // Asked for every request, so switching the inbox off holds without reopening the app.
  isEnabled: () => Promise<boolean>;
}) => {
  const handle = async (line: string): Promise<object> => {
    if (!(await isEnabled()))
      return { outcome: "not_sent", message: "the observer inbox is off" };
    const value = parseJson(line).unwrapOr(null);
    if (
      isObject(value) &&
      value.version === OBSERVER_PROTOCOL_VERSION &&
      value.query === "capabilities" &&
      Object.keys(value).length === 2
    )
      return {
        version: OBSERVER_PROTOCOL_VERSION,
        outcome: "done",
        operations: OPERATIONS,
      };
    return {
      version: OBSERVER_PROTOCOL_VERSION,
      outcome: "invalid",
      message: `expected {"version":${OBSERVER_PROTOCOL_VERSION},"query":"capabilities"}`,
    };
  };

  return { handle: async (line: string) => JSON.stringify(await handle(line)) };
};

// Empty until a delivery is offered: the inbox so far only proves that a sandboxed observer can reach the bridge.
const OPERATIONS: readonly string[] = [];
