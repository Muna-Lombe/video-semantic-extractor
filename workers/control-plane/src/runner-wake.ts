/** @type implementation @purpose Send advisory wake hints after durable runner jobs are queued. */
import type { AdjudicationEnv, RunnerWakeMessage } from "./types";

export async function wakeRunner(
  env: AdjudicationEnv,
  message: RunnerWakeMessage,
): Promise<boolean> {
  if (!env.video_semantic_extractor_runner_wake) return false;
  try {
    await env.video_semantic_extractor_runner_wake.send(message);
    console.log({ event: "runner_wake_enqueued", job_id: message.job_id, job_type: message.job_type });
    return true;
  } catch (error) {
    // The D1 job is already durable. The recovery cron will find it even when
    // this advisory notification cannot be delivered.
    console.error({
      event: "runner_wake_enqueue_failed",
      job_id: message.job_id,
      job_type: message.job_type,
      error_name: error instanceof Error ? error.name : "UnknownError",
    });
    return false;
  }
}
