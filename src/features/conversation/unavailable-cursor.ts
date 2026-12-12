import { isObject } from "../../lib/object.ts";
import { parseMessage } from "./json-line.ts";
import { isCursorModel } from "./model-target.ts";
import { requestedModel } from "./thread-request.ts";

export const guardUnavailableCursor =
  (send: (message: object) => void) => (line: Buffer) => {
    const message = parseMessage(line);
    if (
      message === null ||
      typeof message.method !== "string" ||
      (typeof message.id !== "number" && typeof message.id !== "string") ||
      !isObject(message.params) ||
      !isCursorModel(requestedModel(message.params))
    )
      return line;
    send({
      id: message.id,
      error: {
        code: -32600,
        message:
          "Cursor is unavailable because the thread store could not be opened.",
      },
    });
    return null;
  };
