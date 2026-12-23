import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import {
  candidateSchema,
  proposalSchema,
  proposalWithinCandidate,
} from "./reservation-proposals.ts";
import type { Reservation } from "./reservation-state.ts";

const MAX_AGE_MS = 30_000;
const MAX_OUTPUT_BYTES = 131_072;
const TIMEOUT_MS = 15_000;
const candidateAnswer = z.strictObject({ candidate: candidateSchema });
const preflightAnswer = candidateAnswer.extend({
  reservationId: z.string(),
  revision: z.string(),
  clear: z.boolean(),
  observedAt: z.number().int().safe(),
  validUntil: z.number().int().safe(),
});

type Request =
  | { kind: "candidate"; taskId: string; slotId: string }
  | {
      kind: "preflight";
      taskId: string;
      slotId: string;
      reservationId: string;
      revision: string;
    };
type Read = (input: Request) => Promise<unknown>;

export const registeredObservationReader =
  (home: string): Read =>
  (input) =>
    new Promise((resolve) => {
      const base = join(home, ".config", "harnexus", "adapters");
      const executable = join(base, "reservation-observe");
      const uid = process.getuid?.();
      try {
        if (uid === undefined || !isAbsolute(home)) return resolve(null);
        for (const path of [
          home,
          join(home, ".config"),
          join(home, ".config", "harnexus"),
          base,
        ]) {
          const stat = lstatSync(path);
          if (
            !stat.isDirectory() ||
            stat.uid !== uid ||
            (stat.mode & 0o022) !== 0
          )
            return resolve(null);
        }

        const stat = lstatSync(executable);
        if (
          !stat.isFile() ||
          stat.uid !== uid ||
          (stat.mode & 0o022) !== 0 ||
          (stat.mode & 0o100) === 0
        )
          return resolve(null);
      } catch {
        return resolve(null);
      }

      const child = spawn(executable, [], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let complete = false;
      const finish = (answer: unknown) => {
        if (complete) return;
        complete = true;
        clearTimeout(timer);
        resolve(answer);
      };

      const timer = setTimeout(() => {
        child.kill();
        finish(null);
      }, TIMEOUT_MS);
      child.once("error", () => finish(null));
      child.stdin.on("error", () => {
        child.kill();
        finish(null);
      });
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) {
          child.kill();
          finish(null);
          return;
        }

        chunks.push(chunk);
      });
      child.once("close", (code) => {
        if (code !== 0) return finish(null);
        try {
          finish(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          finish(null);
        }
      });
      child.stdin.end(JSON.stringify(input));
    });

export const reservationObservations = (
  read: Read = registeredObservationReader(userInfo().homedir),
  clock: () => number = Date.now,
) => ({
  candidate: async (taskId: string, slotId: string) => {
    try {
      const answer = candidateAnswer.safeParse(
        await read({ kind: "candidate", taskId, slotId }),
      );
      if (
        !answer.success ||
        answer.data.candidate.taskId !== taskId ||
        answer.data.candidate.slotId !== slotId
      )
        return null;
      return answer.data.candidate;
    } catch {
      return null;
    }
  },
  observe: async (db: Database, reservation: Reservation) => {
    if (db.inTransaction) return null;
    const saved = db
      .query<{ proposal: string; candidate: string }, [string, string]>(
        "SELECT c.proposal,c.candidate FROM reservation_confirmations c JOIN reservation_proposal_current latest ON latest.id=c.id AND latest.revision=c.revision JOIN reservation_proposals p ON p.id=c.id AND p.revision=c.revision WHERE c.id=? AND c.revision=? AND c.outcome='confirmed' AND p.status='ready' AND p.proposal=c.proposal",
      )
      .get(reservation.id, reservation.revision);
    if (!saved) return null;
    let proposal: unknown;
    let candidate: unknown;
    try {
      proposal = JSON.parse(saved.proposal);
      candidate = JSON.parse(saved.candidate);
    } catch {
      return null;
    }

    if (!proposalWithinCandidate(proposal, candidate)) return null;
    const checked = proposalSchema.safeParse(proposal);
    if (!checked.success) return null;
    const p = checked.data;
    if (
      p.taskId !== reservation.taskId ||
      p.slotId !== reservation.slotId ||
      p.target !== reservation.target ||
      Date.parse(p.startsAt) !== reservation.startsAt ||
      Date.parse(p.endsAt) !== reservation.endsAt ||
      Date.parse(p.expiresAt) !== reservation.expiresAt ||
      !isDeepStrictEqual(p.grant, reservation.grant)
    )
      return null;
    try {
      const answer = preflightAnswer.safeParse(
        await read({
          kind: "preflight",
          taskId: reservation.taskId,
          slotId: reservation.slotId,
          reservationId: reservation.id,
          revision: reservation.revision,
        }),
      );
      if (!answer.success) return null;
      const value = answer.data;
      const now = clock();
      if (
        value.reservationId !== reservation.id ||
        value.revision !== reservation.revision ||
        !isDeepStrictEqual(value.candidate, candidate) ||
        !proposalWithinCandidate(proposal, value.candidate) ||
        !Number.isSafeInteger(now) ||
        value.observedAt > now ||
        value.validUntil <= now ||
        value.validUntil <= value.observedAt ||
        value.validUntil - value.observedAt > MAX_AGE_MS
      )
        return null;
      return {
        reservationId: value.reservationId,
        revision: value.revision,
        clear: value.clear,
        validUntil: value.validUntil,
      };
    } catch {
      return null;
    }
  },
});
