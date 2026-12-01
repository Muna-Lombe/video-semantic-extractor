/** @type test @purpose Verify the sampling-runner Worker keeps execution private. */
import { describe, expect, it, vi } from "vitest";
import { forwardControlPlane } from "./sampling-runner-control";

vi.mock("@cloudflare/containers", () => {
  class Container {
    static set outboundByHost(_handlers: Record<string, unknown>) {}
  }
  return { Container, ContainerProxy: class ContainerProxy {} };
});

import { dispatch } from "./sampling-runner";

describe("sampling runner worker", () => {
  it("allowlists runner paths and injects service authentication", async () => {
    const fetch = vi.fn(async (request: Request) => Response.json({ authorization: request.headers.get("authorization"), host: request.headers.get("host"), path: new URL(request.url).pathname }));
    const accepted = await forwardControlPlane(new Request("http://control.internal/api/internal/v1/runner/sampling-jobs/claim", { method: "POST", headers: { host: "control.internal" }, body: "{}" }), { CONTROL_PLANE: { fetch } as unknown as Fetcher, RUNNER_TOKEN: "secret" });
    expect(await accepted.json()).toEqual({ authorization: "Bearer secret", host: null, path: "/api/internal/v1/runner/sampling-jobs/claim" });
    expect((await forwardControlPlane(new Request("http://control.internal/api/v1/admin/reviews"), {} as any)).status).toBe(403);
  });

  it("drains a burst and enqueues a continuation when the bound is reached", async () => {
    const send = vi.fn(async () => undefined);
    const fetch = vi.fn(async (_request: Request) => Response.json({ status: "drained", processed: 5, needs_wake: true }));
    const env = {
      SAMPLING_CONTAINER: { getByName: vi.fn(() => ({ fetch })) },
      video_semantic_extractor_runner_wake: { send },
    } as any;

    const response = await dispatch(env);

    expect(response.ok).toBe(true);
    expect(new URL(fetch.mock.calls[0][0].url).pathname).toBe("/drain");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ job_type: "continuation" }));
  });

  it("delays continuation wakes while another drain is busy", async () => {
    const send = vi.fn(async () => undefined);
    const fetch = vi.fn(async (_request: Request) => Response.json({ status: "busy", processed: 0, needs_wake: true }));
    const env = {
      SAMPLING_CONTAINER: { getByName: vi.fn(() => ({ fetch })) },
      video_semantic_extractor_runner_wake: { send },
    } as any;

    await dispatch(env);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ job_type: "continuation" }), { delaySeconds: 30 });
  });
});
