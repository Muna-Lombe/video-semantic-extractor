/** @type test @purpose Verify runner wake hints remain advisory after durable job creation. */
import { describe, expect, it, vi } from "vitest";
import { wakeRunner } from "./runner-wake";
import type { AdjudicationEnv } from "./types";

describe("runner wake notifications", () => {
  it("reports a successfully enqueued wake hint", async () => {
    const send = vi.fn(async () => undefined);
    const env = { video_semantic_extractor_runner_wake: { send } } as unknown as AdjudicationEnv;
    const message = { job_id: "job_1", job_type: "sampling" as const, queued_at: "2026-12-01T00:00:00.000Z" };

    await expect(wakeRunner(env, message)).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(message);
  });

  it("does not fail the durable request when notification delivery fails", async () => {
    const env = { video_semantic_extractor_runner_wake: { send: vi.fn(async () => { throw new Error("queue unavailable"); }) } } as unknown as AdjudicationEnv;

    await expect(wakeRunner(env, { job_id: "job_2", job_type: "evaluation", queued_at: "2026-12-01T00:00:00.000Z" })).resolves.toBe(false);
  });
});
