import { describe, expect, test } from "bun:test";

import type { Run, SteerAckOutcome } from "@cursor/sdk";

import { cursorSteering } from "./steering.ts";

describe("Cursor steering", () => {
  test("records each pending instruction once when stopped before late acknowledgements", async () => {
    const first = deferred<SteerAckOutcome>();
    const second = deferred<SteerAckOutcome>();
    const controller = new AbortController();
    const events: string[] = [];
    let count = 0;
    const steering = cursorSteering(
      controller.signal,
      30000,
      () => {},
      (event) => events.push(event),
    );
    steering.setRun(
      fakeRun("initial", () =>
        ++count === 1 ? first.promise : second.promise,
      ),
    );
    expect(steering.accept("one")).toBeNull();
    expect(steering.accept("two")).toBeNull();
    controller.abort();
    steering.stop();
    steering.stop();
    first.resolve("complete_delivered");
    second.resolve("revert_to_followup");
    await Promise.all([first.promise, second.promise]);
    await Promise.resolve();
    expect(events).toEqual(["steer_unconfirmed", "steer_unconfirmed"]);
  });
  test("accepts without waiting and retains followups in acceptance order", async () => {
    const first = deferred<SteerAckOutcome>();
    const second = deferred<SteerAckOutcome>();
    const queued = fakeRun("queued");
    let count = 0;
    const run = fakeRun("initial", () =>
      ++count === 1 ? first.promise : second.promise,
    );
    const steering = cursorSteering(new AbortController().signal);
    steering.setRun(run);
    expect(steering.accept("one")).toBeNull();
    expect(steering.accept("two")).toBeNull();
    const followups = steering.afterRun();
    second.resolve({ outcome: "queued", run: queued });
    first.resolve("revert_to_followup");
    expect(await followups).toEqual([{ text: "one" }, { run: queued }]);
  });

  test("stops a followup that arrives after an unconfirmed deadline", async () => {
    const reply = deferred<SteerAckOutcome>();
    const cancelled = deferred<void>();
    const late = fakeRun("late", undefined, () => cancelled.resolve());
    const events: string[] = [];
    const steering = cursorSteering(
      new AbortController().signal,
      1,
      () => {},
      (event) => events.push(event),
    );
    steering.setRun(fakeRun("initial", () => reply.promise));
    expect(steering.accept("one")).toBeNull();
    expect(await steering.afterRun()).toBeNull();
    reply.resolve({ outcome: "queued", run: late });
    await cancelled.promise;
    expect(events).toEqual(["steer_unconfirmed"]);
  });

  test("treats a queued acknowledgement without a run as unconfirmed", async () => {
    const steering = cursorSteering(new AbortController().signal);
    steering.setRun(fakeRun("initial", async () => ({ outcome: "queued" })));
    expect(steering.accept("one")).toBeNull();
    expect(await steering.afterRun()).toBeNull();
  });

  test("starts the deadline when the run ends even if its stream has not closed", async () => {
    const reply = deferred<SteerAckOutcome>();
    const expired = deferred<void>();
    const steering = cursorSteering(new AbortController().signal, 1, () =>
      expired.resolve(),
    );
    steering.setRun(fakeRun("initial", () => reply.promise));
    expect(steering.accept("one")).toBeNull();
    steering.endRun();
    await expired.promise;
    expect(await steering.afterRun()).toBeNull();
    reply.resolve("complete_delivered");
  });

  test("retains a delivered acknowledgement after a stop", async () => {
    const controller = new AbortController();
    const acknowledged = deferred<void>();
    const steering = cursorSteering(controller.signal);
    steering.setRun(
      fakeRun("initial", async () => {
        acknowledged.resolve();
        return "complete_delivered";
      }),
    );
    expect(steering.accept("one")).toBeNull();
    await acknowledged.promise;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    controller.abort();
    steering.stop();
    expect(await steering.afterRun()).toEqual([]);
  });

  test("cancels duplicate handles for the same queued run only once", async () => {
    let cancellations = 0;
    const first = fakeRun("followup", undefined, () => cancellations++);
    const second = fakeRun("followup", undefined, () => cancellations++);
    let calls = 0;
    const steering = cursorSteering(new AbortController().signal);
    steering.setRun(
      fakeRun("initial", async () => ({
        outcome: "queued",
        run: ++calls === 1 ? first : second,
      })),
    );
    expect(steering.accept("one")).toBeNull();
    expect(steering.accept("two")).toBeNull();
    expect(await steering.afterRun()).toEqual([
      { run: first },
      { run: second },
    ]);
    steering.setRun(first);
    steering.stop();
    expect(cancellations).toBe(1);
  });

  test("does not cancel a completed run through a duplicate handle", async () => {
    let cancellations = 0;
    const first = fakeRun("followup", undefined, () => cancellations++);
    const second = fakeRun("followup", undefined, () => cancellations++);
    let calls = 0;
    const steering = cursorSteering(new AbortController().signal);
    steering.setRun(
      fakeRun("initial", async () => ({
        outcome: "queued",
        run: ++calls === 1 ? first : second,
      })),
    );
    expect(steering.accept("one")).toBeNull();
    expect(steering.accept("two")).toBeNull();
    expect(await steering.afterRun()).toEqual([
      { run: first },
      { run: second },
    ]);
    steering.setRun(first);
    steering.endRun();
    steering.stop();
    expect(cancellations).toBe(0);
  });

  test("does not cancel the same queued run again when another handle arrives after a stop", async () => {
    let cancellations = 0;
    const late = deferred<SteerAckOutcome>();
    const first = fakeRun("followup", undefined, () => cancellations++);
    const second = fakeRun("followup", undefined, () => cancellations++);
    let calls = 0;
    const steering = cursorSteering(new AbortController().signal);
    steering.setRun(
      fakeRun("initial", () =>
        ++calls === 1
          ? Promise.resolve({ outcome: "queued", run: first })
          : late.promise,
      ),
    );
    expect(steering.accept("one")).toBeNull();
    expect(steering.accept("two")).toBeNull();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    steering.stop();
    late.resolve({ outcome: "queued", run: second });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cancellations).toBe(1);
  });
});

const fakeRun = (
  id: string,
  steer?: (text: string) => Promise<SteerAckOutcome>,
  cancel: () => void = () => {},
) =>
  ({
    id,
    agentId: "agent",
    steer,
    stream: async function* () {},
    wait: async () => ({ id, status: "finished" }),
    cancel: async () => cancel(),
  }) as unknown as Run;

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
