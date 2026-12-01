/** @type implementation @purpose Schedule and privately connect the sampling Container to Internals. */
import { Container, ContainerProxy } from "@cloudflare/containers";
import { forwardControlPlane, type RunnerControlEnv } from "./sampling-runner-control";

interface SamplingRunnerEnv extends RunnerControlEnv {
  SAMPLING_CONTAINER: DurableObjectNamespace;
  CONTROL_PLANE: Fetcher;
  RUNNER_TOKEN: string;
  video_semantic_extractor_runner_wake: Queue<RunnerWakeMessage>;
}

interface RunnerWakeMessage {
  job_id?: string;
  job_type: "sampling" | "evaluation" | "continuation";
  queued_at: string;
}

export { ContainerProxy };

export class SamplingRunnerContainer extends Container<SamplingRunnerEnv> {
  defaultPort = 8000;
  sleepAfter = "2m";
  enableInternet = true;

  static {
    // Use the base-class setter so the ContainerProxy receives this handler.
    this.outboundByHost = {
      "control.internal": forwardControlPlane,
    };
  }
}

export async function dispatch(env: SamplingRunnerEnv): Promise<Response> {
  const container = env.SAMPLING_CONTAINER.getByName("sampling-runner");
  const startedAt = Date.now();
  console.log({ event: "sampling_runner_dispatch_started" });
  try {
    const response = await container.fetch(new Request("http://container/drain", { method: "POST" }));
    console.log({
      event: "sampling_runner_dispatch_completed",
      status: response.status,
      duration_ms: Date.now() - startedAt,
    });
    if (!response.ok) throw new Error(`sampling runner dispatch failed (${response.status})`);
    const result = await response.clone().json<{ needs_wake?: boolean; status?: string }>();
    if (result.needs_wake) {
      const message = { job_type: "continuation" as const, queued_at: new Date().toISOString() };
      if (result.status === "busy") {
        await env.video_semantic_extractor_runner_wake.send(message, { delaySeconds: 30 });
      } else {
        await env.video_semantic_extractor_runner_wake.send(message);
      }
      console.log({ event: "sampling_runner_continuation_enqueued", delayed: result.status === "busy" });
    }
    return response;
  } catch (error) {
    console.error({
      event: "sampling_runner_dispatch_failed",
      duration_ms: Date.now() - startedAt,
      error_name: error instanceof Error ? error.name : "UnknownError",
    });
    throw error;
  }
}

export default {
  async fetch(request: Request, env: SamplingRunnerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return Response.json({ status: "ok" });
    return new Response("not found", { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: SamplingRunnerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(dispatch(env));
  },
  async queue(batch: MessageBatch<RunnerWakeMessage>, env: SamplingRunnerEnv): Promise<void> {
    const queuedTimes = batch.messages
      .map((message) => Date.parse(message.body.queued_at))
      .filter((timestamp) => Number.isFinite(timestamp));
    console.log({
      event: "sampling_runner_wake_batch_received",
      message_count: batch.messages.length,
      oldest_message_age_ms: queuedTimes.length ? Date.now() - Math.min(...queuedTimes) : undefined,
    });
    // Await directly so a failed dispatch fails the Queue batch and is retried.
    await dispatch(env);
  },
} satisfies ExportedHandler<SamplingRunnerEnv, RunnerWakeMessage>;
