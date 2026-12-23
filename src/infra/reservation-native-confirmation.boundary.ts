import { spawn } from "node:child_process";
import { join } from "node:path";

import { z } from "zod";

import type { Confirmation } from "./reservation-confirmation.boundary.ts";

const responseSchema = z.strictObject({
  requestId: z.string(),
  reservationId: z.string(),
  revision: z.string(),
  decision: z.enum(["confirmed", "declined"]),
});

export const confirmationFromProcess =
  (executable: string, args: string[]): Confirmation =>
  async (request) => {
    const input = JSON.stringify(request);
    if (Buffer.byteLength(input) > 131_072) return null;
    return new Promise((resolve) => {
      const child = spawn(executable, args, {
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let finished = false;
      const finish = (value: z.infer<typeof responseSchema> | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve(value);
      };

      const timer = setTimeout(() => {
        child.kill();
        finish(null);
      }, 300_000);
      child.once("error", () => finish(null));
      child.stdin.on("error", () => {
        child.kill();
        finish(null);
      });
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) {
          child.kill();
          finish(null);
          return;
        }

        chunks.push(chunk);
      });
      child.once("close", (code) => {
        if (code !== 0) return finish(null);
        try {
          const answer = responseSchema.safeParse(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          if (
            !answer.success ||
            answer.data.requestId !== request.requestId ||
            answer.data.reservationId !== request.reservationId ||
            answer.data.revision !== request.revision
          )
            return finish(null);
          finish(answer.data);
        } catch {
          finish(null);
        }
      });
      child.stdin.end(input);
    });
  };

export const nativeReservationConfirmation: Confirmation = (request) =>
  process.platform === "darwin"
    ? confirmationFromProcess("/usr/bin/swift", [
        join(import.meta.dir, "../../scripts/reservation-confirmation.swift"),
      ])(request)
    : Promise.resolve(null);
