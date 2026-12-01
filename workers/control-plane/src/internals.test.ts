/** @type test @purpose Verify the D1-backed Internals dataset and sampling metadata APIs. */
import { describe, expect, it } from "vitest";
import { handleInternalsApi } from "./internals";
import type { AdjudicationEnv } from "./types";

type Row = Record<string, unknown>;

class MemoryStatement {
  constructor(private database: MemoryD1, private sql: string, private values: unknown[] = []) {}
  bind(...values: unknown[]) { return new MemoryStatement(this.database, this.sql, values); }
  async run() {
    if (this.sql.startsWith("INSERT INTO datasets ")) {
      const [id, name, description, created_at, updated_at] = this.values;
      this.database.datasets.push({ id, name, description, status: "ready", created_at, updated_at });
    } else if (this.sql.startsWith("INSERT INTO dataset_versions ")) {
      const [id, dataset_id, created_at] = this.values;
      this.database.versions.push({ id, dataset_id, version: 1, status: "frozen", manifest_artifact_id: null, created_at });
    } else if (this.sql.startsWith("INSERT INTO dataset_sources ")) {
      const [id, dataset_version_id, source_url, display_name, ordinal, created_at] = this.values;
      this.database.sources.push({ id, dataset_version_id, source_url, url: source_url, display_name, ordinal, created_at });
    } else if (this.sql.startsWith("INSERT INTO internal_jobs ")) {
      const [id, input_json, idempotency_key, max_attempts, created_at, updated_at] = this.values;
      this.database.jobs.push({ id, job_type: "sampling", status: "queued", input_json, idempotency_key, progress_json: null, output_json: null, error_message: null, attempt_count: 0, max_attempts, created_at, started_at: null, completed_at: null, updated_at });
    } else throw new Error(`unsupported run: ${this.sql}`);
    return { success: true };
  }
  async first<T>() {
    if (this.sql.includes("FROM resource_archives")) return null;
    if (this.sql.startsWith("SELECT id, status FROM dataset_versions")) return (this.database.versions.find((row) => row.id === this.values[0]) ?? null) as T | null;
    if (this.sql.includes("idempotency_key = ?")) return (this.database.jobs.find((row) => row.idempotency_key === this.values[0]) ?? null) as T | null;
    if (this.sql.includes("FROM datasets WHERE id")) {
      const row = this.database.datasets.find((item) => item.id === this.values[0]);
      if (!row) return null;
      const versionIds = new Set(this.database.versions.filter((item) => item.dataset_id === row.id).map((item) => item.id));
      return { ...row, source_count: this.database.sources.filter((item) => versionIds.has(item.dataset_version_id)).length } as T;
    }
    if (this.sql.includes("FROM internal_jobs WHERE id")) return (this.database.jobs.find((row) => row.id === this.values[0]) ?? null) as T | null;
    if (this.sql === "SELECT * FROM frame_sets WHERE id = ?") return (this.database.frameSets.find((row) => row.id === this.values[0]) ?? null) as T | null;
    if (this.sql.includes("fs.manifest_artifact_id")) {
      const frameSet = this.database.frameSets.find((row) => row.id === this.values[0]);
      return (frameSet ? this.database.artifacts.find((row) => row.id === frameSet.manifest_artifact_id) ?? null : null) as T | null;
    }
    if (this.sql.includes("FROM frame_set_frames f JOIN frame_sets")) {
      const frame = this.database.frames.find((row) => row.frame_set_id === this.values[0] && row.id === this.values[1]);
      return (frame ? this.database.artifacts.find((row) => row.id === frame.artifact_id) ?? null : null) as T | null;
    }
    throw new Error(`unsupported first: ${this.sql}`);
  }
  async all<T>() {
    if (this.sql.includes("FROM internal_job_attempts")) {
      const fields = ["attempt_number", "status", "worker_id", "leased_at", "lease_expires_at", "heartbeat_at", "started_at", "finished_at", "error_message", "output_json"];
      const results = this.database.attempts.filter((row) => row.job_id === this.values[0])
        .sort((a, b) => Number(b.attempt_number) - Number(a.attempt_number))
        .map((row) => Object.fromEntries(fields.map((field) => [field, row[field] ?? null])));
      return { results: results as T[] };
    }
    if (this.sql.includes("FROM runner_presence")) {
      const now = String(this.values[0]);
      return { results: this.database.runners.filter((runner) => String(runner.expires_at) > now).sort((a, b) => String(a.status).localeCompare(String(b.status)) || String(a.runner_id).localeCompare(String(b.runner_id))) as T[] };
    }
    if (this.sql.includes("FROM datasets d")) {
      const limit = Number(this.values.at(-2)), offset = Number(this.values.at(-1));
      const requestedStatus = this.values.length === 3 ? this.values[0] : null;
      const rows = this.database.datasets.filter((row) => requestedStatus === null || row.status === requestedStatus).map((row) => {
        const version = this.database.versions.find((item) => item.dataset_id === row.id);
        const source_count = this.database.sources.filter((item) => item.dataset_version_id === version?.id).length;
        return { ...row, latest_version_id: version?.id, latest_version_number: version?.version, latest_version_status: version?.status, source_count };
      }).slice(offset, offset + limit);
      return { results: rows as T[] };
    }
    if (this.sql.includes("FROM dataset_versions WHERE dataset_id")) return { results: this.database.versions.filter((row) => row.dataset_id === this.values[0]) as T[] };
    if (this.sql.includes("FROM dataset_sources ds")) {
      const versionIds = new Set(this.database.versions.filter((item) => item.dataset_id === this.values[0]).map((item) => item.id));
      return { results: this.database.sources.filter((row) => versionIds.has(row.dataset_version_id)) as T[] };
    }
    if (this.sql.includes("FROM internal_jobs WHERE job_type")) {
      const limit = Number(this.values[0]), offset = Number(this.values[1]);
      return { results: this.database.jobs.slice(offset, offset + limit) as T[] };
    }
    if (this.sql.startsWith("SELECT * FROM frame_sets")) return { results: this.database.frameSets as T[] };
    if (this.sql.includes("FROM frame_set_sources")) return { results: this.database.frameSetSources.filter((row) => row.frame_set_id === this.values[0]) as T[] };
    if (this.sql.includes("FROM frame_set_frames f JOIN artifacts")) return { results: this.database.frames.filter((row) => row.frame_set_id === this.values[0]).map((frame) => { const artifact = this.database.artifacts.find((item) => item.id === frame.artifact_id)!; return { ...frame, artifact_id: artifact.id, sha256: artifact.sha256, size_bytes: artifact.size_bytes, media_type: artifact.media_type }; }) as T[] };
    throw new Error(`unsupported all: ${this.sql}`);
  }
}

class MemoryD1 {
  datasets: Row[] = [];
  versions: Row[] = [];
  sources: Row[] = [];
  jobs: Row[] = [];
  attempts: Row[] = [];
  runners: Row[] = [];
  frameSets: Row[] = [];
  frameSetSources: Row[] = [];
  frames: Row[] = [];
  artifacts: Row[] = [];
  prepare(sql: string) { return new MemoryStatement(this, sql); }
  async batch(statements: MemoryStatement[]) { return Promise.all(statements.map((statement) => statement.run())); }
}

function environment(controlDatabase = new MemoryD1(), datasetDatabase = new MemoryD1(), artifactBucket: R2Bucket = {} as R2Bucket, wakeQueue?: Queue): AdjudicationEnv {
  return { CONTROL_DB: controlDatabase as unknown as D1Database, DATASET_DB: datasetDatabase as unknown as D1Database, REVIEW_BUCKET: {} as R2Bucket, INTERNAL_ARTIFACTS_BUCKET: artifactBucket, ADMIN_TOKEN: "admin-secret", ASSETS: {} as Fetcher, video_semantic_extractor_runner_wake: wakeQueue as AdjudicationEnv["video_semantic_extractor_runner_wake"] };
}

function request(path: string, method = "GET", payload?: unknown, token = "admin-secret") {
  return new Request(`https://internal.test${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(payload === undefined ? {} : { "content-type": "application/json" }) }, body: payload === undefined ? undefined : JSON.stringify(payload) });
}

async function response(requestValue: Request, env: AdjudicationEnv) {
  const result = await handleInternalsApi(requestValue, env);
  expect(result).not.toBeNull();
  return result!;
}

describe("Internals control-plane API", () => {
  it("registers a dataset and exposes its initial version", async () => {
    const env = environment();
    const created = await response(request("/api/internal/v1/datasets", "POST", { name: "OCR baseline", description: "Caption-heavy clips", sources: [{ url: "https://media.example/clip.mp4" }] }), env);
    expect(created.status).toBe(201);
    const dataset = (await created.json() as any).data;
    expect(dataset).toEqual(expect.objectContaining({ name: "OCR baseline", status: "ready", source_count: 1, initial_version: expect.objectContaining({ version: 1, status: "frozen" }) }));

    const listed = await response(request("/api/internal/v1/datasets"), env);
    const listing = await listed.json() as any;
    expect(listing.data).toHaveLength(1);
    expect(listing.data[0].latest_version.id).toBe(dataset.initial_version.id);

    const detail = await response(request(`/api/internal/v1/datasets/${dataset.id}`), env);
    const detailData = (await detail.json() as any).data;
    expect(detailData.versions).toContainEqual(expect.objectContaining({ id: dataset.initial_version.id, status: "frozen" }));
    expect(detailData.sources).toContainEqual(expect.objectContaining({ dataset_version_id: dataset.initial_version.id, url: "https://media.example/clip.mp4" }));
  });

  it("records validated sampling intent without claiming execution", async () => {
    const env = environment();
    const datasetResponse = await response(request("/api/internal/v1/datasets", "POST", { name: "Sampling corpus", sources: [{ url: "https://media.example/sample.mp4" }] }), env);
    const versionId = (await datasetResponse.json() as any).data.initial_version.id;
    const created = await response(request("/api/internal/v1/sampling-jobs", "POST", { dataset_version_id: versionId, method: "hybrid", scene_threshold: 0.3, interval_seconds: 5, max_frames: 80 }), env);
    expect(created.status).toBe(202);
    const payload = await created.json() as any;
    expect(payload.data).toEqual(expect.objectContaining({ type: "sampling", status: "queued" }));
    expect(payload.meta).toEqual({ execution_scheduled: false, runner: "external" });

    const listed = await response(request("/api/internal/v1/sampling-jobs"), env);
    expect((await listed.json() as any).data).toContainEqual(expect.objectContaining({ id: payload.data.id, input: expect.objectContaining({ dataset_version_id: versionId, method: "hybrid" }) }));
  });

  it("notifies the runner only after a sampling job is durable", async () => {
    const sent: unknown[] = [];
    const queue = { send: async (message: unknown) => { sent.push(message); } } as unknown as Queue;
    const env = environment(new MemoryD1(), new MemoryD1(), {} as R2Bucket, queue);
    const datasetResponse = await response(request("/api/internal/v1/datasets", "POST", { name: "Queued corpus", sources: [{ url: "https://media.example/sample.mp4" }] }), env);
    const versionId = (await datasetResponse.json() as any).data.initial_version.id;

    const created = await response(request("/api/internal/v1/sampling-jobs", "POST", { dataset_version_id: versionId, method: "interval", interval_seconds: 5 }), env);

    const payload = await created.json() as any;
    expect(payload.meta.execution_scheduled).toBe(true);
    expect(sent).toEqual([expect.objectContaining({ job_id: payload.data.id, job_type: "sampling" })]);
  });

  it("deduplicates identical requests and rejects idempotency-key reuse", async () => {
    const env = environment();
    const datasetResponse = await response(request("/api/internal/v1/datasets", "POST", { name: "Idempotent corpus", sources: [{ url: "https://media.example/sample.mp4" }] }), env);
    const versionId = (await datasetResponse.json() as any).data.initial_version.id;
    const initial = { dataset_version_id: versionId, method: "interval", interval_seconds: 5, idempotency_key: "sampling-run-1", max_attempts: 2 };
    expect((await response(request("/api/internal/v1/sampling-jobs", "POST", initial), env)).status).toBe(202);
    const duplicate = await response(request("/api/internal/v1/sampling-jobs", "POST", initial), env);
    expect(duplicate.status).toBe(200);
    expect((await duplicate.json() as any).meta.deduplicated).toBe(true);
    const conflict = await response(request("/api/internal/v1/sampling-jobs", "POST", { ...initial, interval_seconds: 10 }), env);
    expect(conflict.status).toBe(409);
    expect((await conflict.json() as any).error.code).toBe("idempotency_conflict");
  });

  it("returns sampling configuration and safe attempt history in job details", async () => {
    const control = new MemoryD1();
    const dataset = new MemoryD1();
    const env = environment(control, dataset);
    const datasetResponse = await response(request("/api/internal/v1/datasets", "POST", { name: "Job details corpus", sources: [{ url: "https://media.example/sample.mp4" }] }), env);
    const versionId = (await datasetResponse.json() as any).data.initial_version.id;
    const created = await response(request("/api/internal/v1/sampling-jobs", "POST", { dataset_version_id: versionId, method: "interval", interval_seconds: 5 }), env);
    const jobId = (await created.json() as any).data.id;
    control.attempts.push({ job_id: jobId, attempt_number: 1, status: "failed", worker_id: "runner-a", leased_at: "2026-10-01T00:00:00.000Z", lease_expires_at: "2026-10-01T00:05:00.000Z", heartbeat_at: null, started_at: "2026-10-01T00:00:01.000Z", finished_at: "2026-10-01T00:01:00.000Z", error_message: "decode failed", output_json: null, lease_token_hash: "must-not-be-returned" });
    const detail = await response(request(`/api/internal/v1/sampling-jobs/${jobId}`), env);
    const job = (await detail.json() as any).data;
    expect(job.input).toEqual(expect.objectContaining({ dataset_version_id: versionId, method: "interval" }));
    expect(job.attempts).toEqual([expect.objectContaining({ attempt_number: 1, worker_id: "runner-a", error_message: "decode failed" })]);
    expect(JSON.stringify(job)).not.toContain("must-not-be-returned");
  });

  it("reports only recently heartbeating runners and requires administrator auth", async () => {
    const control = new MemoryD1();
    const env = environment(control);
    control.runners.push(
      { runner_id: "idle-runner", status: "available", current_job_id: null, last_seen_at: "2026-10-12T13:30:00.000Z", expires_at: "2999-01-01T00:00:00.000Z" },
      { runner_id: "busy-runner", status: "busy", current_job_id: "job_1", last_seen_at: "2026-10-12T13:30:00.000Z", expires_at: "2999-01-01T00:00:00.000Z" },
      { runner_id: "stale-runner", status: "available", current_job_id: null, last_seen_at: "2026-10-01T00:00:00.000Z", expires_at: "2000-01-01T00:00:00.000Z" },
    );
    expect((await handleInternalsApi(request("/api/internal/v1/runners", "GET", undefined, "wrong"), env))?.status).toBe(401);
    const presenceResponse = await response(request("/api/internal/v1/runners"), env);
    const presence = (await presenceResponse.json() as any).data;
    expect(presence).toEqual(expect.objectContaining({ available_count: 1, busy_count: 1, total_count: 2, heartbeat_ttl_seconds: 360 }));
    expect(presence.runners.map((runner: Row) => runner.runner_id)).toEqual(["idle-runner", "busy-runner"]);
  });

  it("lists and inspects registered frame sets and serves private evidence", async () => {
    const control = new MemoryD1();
    control.frameSets.push({ id: "frameset_1", dataset_version_id: "dsv_1", sampling_job_id: "job_1", manifest_artifact_id: "artifact_manifest", manifest_schema_version: "frame-set-manifest.v1", source_count: 1, frame_count: 1, sha256: "a".repeat(64), status: "ready", created_at: "2026-10-03T00:00:00.000Z", engine_name: "sampler", engine_version: "1", engine_configuration_sha256: "b".repeat(64) });
    control.frameSetSources.push({ frame_set_id: "frameset_1", dataset_source_id: "src_1", ordinal: 0, source_sha256: "c".repeat(64), size_bytes: 100, duration_seconds: 10 });
    control.frames.push({ id: "frame_1", frame_set_id: "frameset_1", dataset_source_id: "src_1", ordinal: 0, timestamp_seconds: 5, reasons_json: '["interval"]', artifact_id: "artifact_frame", width: 640, height: 360 });
    control.artifacts.push({ id: "artifact_manifest", storage_key: "manifest.json", media_type: "application/json", sha256: "a".repeat(64), size_bytes: 10 }, { id: "artifact_frame", storage_key: "frame.jpg", media_type: "image/jpeg", sha256: "d".repeat(64), size_bytes: 5 });
    const bucket = { get: async (key: string) => key === "frame.jpg" ? { body: new Uint8Array([1, 2, 3, 4, 5]) } : key === "manifest.json" ? { body: "{}" } : null } as unknown as R2Bucket;
    const env = environment(control, new MemoryD1(), bucket);

    expect((await response(request("/api/internal/v1/frame-sets"), env)).status).toBe(200);
    const detail = await response(request("/api/internal/v1/frame-sets/frameset_1"), env);
    expect((await detail.json() as any).data).toEqual(expect.objectContaining({ id: "frameset_1", sources: [expect.objectContaining({ dataset_source_id: "src_1" })], frames: [expect.objectContaining({ id: "frame_1", reasons: ["interval"] })] }));
    expect((await response(request("/api/internal/v1/frame-sets/frameset_1/manifest"), env)).headers.get("content-type")).toBe("application/json");
    expect((await response(request("/api/internal/v1/frame-sets/frameset_1/frames/frame_1/evidence"), env)).headers.get("cache-control")).toContain("private");
  });

  it("rejects invalid input and non-administrator credentials", async () => {
    const env = environment();
    expect((await response(request("/api/internal/v1/datasets", "POST", { name: "x", sources: [{ url: "http://insecure.example/video.mp4" }] }), env)).status).toBe(400);
    expect((await response(request("/api/internal/v1/sampling-jobs", "POST", { dataset_version_id: "missing", method: "hybrid" }), env)).status).toBe(400);
    expect((await response(request("/api/internal/v1/datasets", "GET", undefined, "wrong"), env)).status).toBe(401);
  });
});
