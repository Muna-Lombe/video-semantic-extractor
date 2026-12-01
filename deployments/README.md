# Backend deployments

The production image installs the system media tools before installing the Python
package. This ordering is intentional: the extractor requires both `ffmpeg` and
`ffprobe`, and a deployment must fail during image creation rather than later on a
request.

The Product image also includes Tesseract and the shared object-evaluation source.
Product visual modes, release resolution and remaining hosted acceptance are
documented in [the Product roadmap](../docs/product-capsule-roadmap.md). The current
optional Container configuration keeps basic mode as its compatibility default.

## Prerequisites

For a local Docker deployment, install Docker Engine or Docker Desktop and run:

```bash
./deployments/check-system-requirements.sh docker
```

For Cloudflare Containers, install Node.js/npm and Docker locally. Authenticate
with Wrangler before deploying:

```bash
./deployments/check-system-requirements.sh cloudflare
npx wrangler login
```

The script checks host tools only. The image build separately verifies `ffmpeg`
and `ffprobe` after installing them with the base image's package manager and
before running `pip install`.

## Docker Compose

From the repository root:

```bash
docker compose -f deployments/compose.yaml up --build
curl http://localhost:8000/health
```

The API is available at `http://localhost:8000`; submit a JSON request to
`POST /capsule` with a public `video_url`. Configure download limits in
`deployments/compose.yaml` or through the deployment environment.

## Cloudflare Containers deployment

This deployment is **optional and separate** from the currently deployed
Internals/review Worker. Deploy it only when the product needs the hosted
`POST /capsule` extraction API. It is not a sampling-job consumer: deploying it
does not claim Internals jobs, send heartbeats, ingest registered dataset sources,
or finalize frame sets. Those capabilities still require a dedicated runner.

Do not expose the container Worker as the main Internals hostname. Keep the
control-plane/review Worker and container API as distinct services, then either
configure the gateway in `workers/capsule-gateway/src/index.ts` with the container URL or add an
explicit authenticated service-binding design. The Python API currently has no
end-user authentication, so do not deploy it publicly until access control and
cost limits are defined.

The Cloudflare deployment uses the same Dockerfile as the Compose deployment.
The configuration in
`workers/wrangler.capsule-container.toml` points to `deployments/Dockerfile` and
sets the repository root as its image build context. Wrangler builds and publishes
the image during deployment. The Worker entry point binds a single
named Durable Object container to the Python API on port 8000:

```bash
cd workers
npx wrangler deploy --config wrangler.capsule-container.toml
```

Cloudflare Container support must be enabled for the account and the selected
instance type must be available in the target region. The container needs
outbound internet access because the API downloads public videos and loads the
Whisper model. The image build installs and verifies `ffmpeg`/`ffprobe` before
Python dependencies, so the Cloudflare deployment has the same prerequisite
guarantee as Compose. Docker is required locally or in CI to build the image;
Wrangler invokes Docker to build and publish the configured image.

The image installs the CPU-only PyTorch wheel because Cloudflare Containers do
not provide a CUDA runtime. This avoids pulling the much larger NVIDIA runtime
packages and keeps the image suitable for the available container environment.

The Worker entry point in `workers/capsule-container/src/container.ts` is intentionally separate
from the existing `workers/capsule-gateway/src/index.ts` gateway. Use the existing Worker when
the Python API is hosted elsewhere; use this configuration when Cloudflare
should host the Python API itself. Neither entry point implements the Internals
sampling runner protocol.

### Planned sampling-runner Container

Managed sampling will use a **different** Cloudflare deployment from the capsule
Container above. The sampling-runner Worker will own a sampling Container Durable
Object binding and a `CONTROL_PLANE` Service binding to the Internals Worker. Its
scheduled or queue-driven handler will claim jobs, supervise heartbeats, invoke
the shared sampling engine in the Container, and return artifacts through the
existing lease-bound runner API.

Do not add the Product capsule Container as a binding of the Internals Worker and
do not point the runner at the public `workers.dev` hostname. The binding direction
is runner to control plane: `env.CONTROL_PLANE.fetch()` privately invokes the
existing Worker. The runner credential still applies at the API boundary because
private routing and authorization solve different problems. A control-plane-to-
runner binding remains unnecessary: the shared Queue provides advisory wake-ups
without replacing atomic claims.

The runner implementation is in `backend/video_semantic_extractor/sampling_runner.py`,
its image is defined by `deployments/SamplingRunner.Dockerfile`, and its Worker is
configured by `workers/wrangler.sampling-runner.toml`. Create the shared advisory
wake Queue before deploying either Worker configuration, then deploy the control
plane and its migrations. Finally, set the runner Worker's copy of the same
`RUNNER_TOKEN` and deploy it:

```bash
npx wrangler queues create video-semantic-extractor-runner-wake
npx wrangler secret put RUNNER_TOKEN \
  --config workers/wrangler.sampling-runner.toml
cd workers
npm run deploy:sampling-runner
```

The image does not need to be built, tagged, or pushed separately. From the
`workers/` project root, Wrangler resolves the configured Dockerfile at
`../deployments/SamplingRunner.Dockerfile`, uses `..` as the build context so the
Dockerfile can copy `backend/`, and publishes the resulting immutable image as part
of deployment. Do not replace the Dockerfile path with a mutable `:latest` registry
reference, which Cloudflare rejects when creating a Container application. Sampling
and evaluation creation enqueue wake hints after their D1 records commit. The runner
drains a bounded burst per wake, queues a continuation when it reaches that bound,
and uses a 15-minute cron only to recover lost notifications. The Container rejects
concurrent work as `busy`, downloads sources
with the existing SSRF and size protections, maintains a heartbeat thread, uploads
checksum-bound frames, and finalizes `frame-set-manifest.v1`. The runner and
control plane are deployed, and a production sampling run completed through
frame-set finalization. Crash recovery, cancellation races, and Container resource
sizing still require qualification.

The sampler now caps a frame set at the template registry's 500-frame limit,
distributes that budget across sources, and removes each source's downloaded video
and extracted frame files after upload. This bounds temporary storage to one source
at a time. The deployed `basic` Container provides 1 GiB memory and one quarter of
a vCPU; this is a conservative initial size, not a load-tested capacity claim.
Production peak memory, duration, cancellation timing, retry recovery, and
concurrency still need measured qualification before raising the size or declaring
the runner operationally qualified.

## Cloudflare project layout

`workers/` is the single Cloudflare project root for all Worker deployments in
this repository. It contains the shared Node package, source, static assets,
migrations, and every Wrangler configuration:

```text
workers/
├── control-plane/                   control-plane code, assets, and migrations
├── capsule-container/               Product capsule Container adapter code
├── capsule-gateway/                 optional external-backend gateway code
├── sampling-runner/                 sampling runner code
├── wrangler.toml                    control-plane and review Worker config
├── wrangler.capsule-container.toml  Product capsule Container Worker config
└── wrangler.sampling-runner.toml    sampling-runner Worker config
```

Set the Cloudflare Workers Builds root directory to `workers` for each Worker
project, and select the matching Wrangler configuration or npm deploy script. Do
not set the build root to an individual nested Worker directory: the root-level
Wrangler configuration and shared Node package would not be visible. Do not put
Wrangler configuration under `deployments/`, either, because that directory is
outside the configured build root.

`deployments/` contains Dockerfiles, Compose, and host prerequisite scripts. The
sampling-runner configuration reaches its Dockerfile from `workers/` with a `../`
path and explicitly sets the repository root as the image build context. Wrangler
therefore builds and publishes that image during deployment without duplicating the
Python backend into the Worker package. The optional Product capsule configuration
uses the same build-context convention with the shared Product Dockerfile.

## Configuration and operations

The API rejects private or loopback video URLs by default. Set
`CAPSULE_ALLOW_PRIVATE_URLS=1` only in a trusted private deployment. The main
limits are:

```text
CAPSULE_MAX_DOWNLOAD_BYTES=500000000
CAPSULE_DOWNLOAD_TIMEOUT_SEC=120
```

Whisper's `tiny` model is loaded when the application starts. Give the service
enough memory for model loading and concurrent extraction, and use persistent
model caching or a pre-warmed image if startup latency matters. Do not expose
the API publicly without authentication or an upstream gateway policy; the
current application provides URL validation and download limits, not user
authentication.
