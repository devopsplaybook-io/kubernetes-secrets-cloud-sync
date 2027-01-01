# Kubernetes Secrets Cloud Sync - Agent Instructions

## Project Overview

A TypeScript service that syncs secrets from cloud providers (Alibaba Cloud KMS, AWS Secrets Manager, Restic snapshots) into Kubernetes secrets. It watches namespace annotations to determine which secrets to sync, runs an initial sync on startup, then periodically on a cron schedule. Can also run as a one-shot job.

## Project Structure

```
kubernetes-secrets-cloud-sync/
  src/
    App.ts                      # Entry point: startup, cron scheduling, source init, signals
    Api.ts                      # HTTP API (status/manual sync) + in-memory SyncStatus
    Config.ts                   # Configuration loader (config.json + env vars)
    Concurrency.ts              # Bounded concurrency helper (fetch/write fan-out)
    KubernetesClient.ts         # Kubernetes API: namespace scanning, secret CRUD
    OTelContext.ts              # OpenTelemetry singleton (tracer, logger) + span helpers
    Redaction.ts                # Restic output/config redaction helpers
    SecretName.ts               # Secret name normalization, labels and instance id
    SecretSync.ts               # Sync orchestrator: ties sources + k8s client together
    SyncRunner.ts               # Single-flight runner shared by cron/API/initial run
    types.ts                    # Shared interfaces and type aliases
    sources/
      SecretSource.ts           # SecretSource interface + BaseSecretSource abstract class
      AlibabaKmsSource.ts       # Alibaba Cloud KMS implementation
      AwsSecretsManagerSource.ts# AWS Secrets Manager implementation
      ResticSource.ts           # Restic snapshot-based secret source
  config.json                   # Default runtime configuration
  Dockerfile                    # Four-stage build (digest-pinned node:26-alpine + restic binary, non-root)
```

The Alibaba Cloud SDK packages ship their own `.d.ts` files; the project has no
ambient module declarations, so an incompatible SDK API fails `npm run build`.

## Coding Conventions

- **Language**: TypeScript (strict mode enabled, ES2020 target, CommonJS modules)
- **Runtime**: Node.js 26
- **Build**: `tsc` compiles `src/` to `dist/` (build also type-checks spec files via `tsconfig.spec.json`)
- **Dev mode**: `tsx watch ./src/App.ts`
- **Tests**: Jest with `@swc/jest` transform (v8 coverage provider), spec files named `*.spec.ts` alongside source, run with `npm test`. The `.js` transform entry and `transformIgnorePatterns: ["/node_modules/(?!(cookie)/)"]` in `jest.config.js` exist because `light-my-request` pulls the ESM-only `cookie` 2 into `app.inject()`; removing them breaks the whole `Api.spec.ts` suite under the CommonJS runner
- **Linting**: oxlint (recommended preset), run with `npm run lint`
- **Config loading**: `config.json` values overridable via environment variables (env takes precedence)
- **Secrets in logs**: Sensitive config values (access keys, passwords) must be logged as `********************`, never in plain text
- **Error handling**: All async operations must have try/catch with proper error logging. Caught errors re-thrown as new errors must preserve the original via `cause`

## Architecture

### Secret Source Pattern

Cloud providers implement the `SecretSource` interface:

1. `providerName` - matches the annotation suffix (e.g., `alibaba-kms`, `aws-secretsmanager`, `restic`)
2. `init()` - called once at startup to authenticate/initialize the client
3. `fetchSecret(secretName, options?)` - returns a `SecretFetchResult` with plaintext key-value data; `options.signal` is the cycle deadline signal and must abort in-flight work; `options.config` is the cycle's frozen config snapshot
4. `isAvailable(config?)` - returns true only when all required config is present (pass the cycle snapshot, not the live config)
5. `beginCycle(secretNames, options?)` / `endCycle()` - optional per-cycle hooks (Restic resolves its snapshot there); `beginCycle` receives the same abort signal and frozen config snapshot

New providers extend `BaseSecretSource` which provides `validateSecretData()` and `buildResult()` helpers.

### Kubernetes Annotation Contract

Namespaces are annotated with:

```
secrets.cloudsync.devopsplaybook.io/<provider-name>: <comma-separated-secret-names>
```

Multiple providers per namespace are supported via multiple annotations. Secret names in annotations map to cloud provider secret identifiers.

The suffix `allowed-sources` is reserved and never treated as a provider: `<prefix>/allowed-sources` is the opt-in per-namespace allow-list (comma-separated provider suffixes, or full keys normalized by stripping `<prefix>/`). Absent = unrestricted; present-but-empty = deny all. Entries matching no registered provider only log a warning.

### Sync Flow

Every cycle runs under a deadline (`SYNC_CYCLE_TIMEOUT_SECONDS`) enforced by an
`AbortController` whose signal is propagated to namespace listing, source
`beginCycle`/`fetchSecret`, Kubernetes writes and orphan deletions. Work still
running when the deadline fires is aborted, the cycle counts one error, sets
`deadlineExceeded`, and `jobExitCode()` exits 1.

1. `KubernetesClient.getNamespaceSyncRequests()` - lists all namespaces, parses sync annotations
2. `SecretSync` pre-collects the union of requested secrets per provider and per-namespace upsert targets; colliding names are skipped (others continue), and each unique `(provider, secret)` is fetched exactly once per cycle. Before the provider lookup/fetch is scheduled, each annotation is checked against the namespace's `allowed-sources` allow-list: a provider not on the list is rejected with one error naming the namespace/provider/list, marks the namespace failed and is reported in `disallowedProviders`; existing Secrets are not deleted because the expected set still includes every annotation. A provider annotation with more than `SYNC_MAX_SECRETS_PER_ANNOTATION` names is skipped as a whole with one error naming the namespace/provider/count/limit, and the namespace is marked failed
3. Providers that are not registered in the annotation, or registered but unavailable, are **not** silently skipped: each one is logged distinctly, added to `unknownProviders` / `unavailableProviders`, marks the namespace as failed and counts an error, so the run cannot report success and the job exits non-zero. A secret missing from an available provider is logged separately as a not-found and counts as a fetch failure.
4. Sources that implement `beginCycle(secretNames, options)` are called once per cycle with the union of names (Restic resolves its snapshot there); `SecretSync` applies bounded `SYNC_FETCH_CONCURRENCY` for fetching and `SYNC_WRITE_CONCURRENCY` for Kubernetes writes, with per-item error isolation; `endCycle()` always runs in `finally`
5. `KubernetesClient.upsertSecret()` - enforce the instance-aware ownership guard (see below), then create or patch with an RFC 6902 JSON Patch. Before the write phase, one paginated, metadata-only (partial-metadata) LIST of the instance's Secrets seeds ownership and change detection, so an already-managed Secret with a recorded `data-hash` is not re-read with a per-Secret GET; a GET is still done for unknown, foreign, adopted and legacy (no `data-hash`) names. Per-key `add`/`remove` operations touch only labels/annotations this controller owns, so concurrent writers of other keys are not clobbered; the patch starts with `test /metadata/resourceVersion`, and a failed `test` returns HTTP 422 (not 409). On 422 (or 409), if the re-read Secret's resourceVersion changed the client re-asserts ownership and retries the patch once with fresh metadata comparing actual data; an unchanged resourceVersion or a deleted Secret rethrows the error. The LIST-seeded fast path trusts the `cloudsync.devopsplaybook.io/data-hash` annotation (hash equal -> unchanged with no GET, different -> patch `data` + hash with no GET); the actual data is compared on the GET-first path, on conflict retries and on a full-verification cycle (`SYNC_FULL_VERIFY_EVERY_N_CYCLES`). Unchanged Secrets are not written, metadata-only changes produce a metadata-only patch, and a payload change patches `data` together with the new hash. Legacy Secrets without a `data-hash` annotation only get metadata patched on the first cycle.
6. Managed secrets are labeled with `app.kubernetes.io/managed-by=kubernetes-secrets-cloud-sync` and `cloudsync.devopsplaybook.io/instance=<id>`; the original cloud identifier is stored in the `cloudsync.devopsplaybook.io/source-name` annotation and the payload hash in `cloudsync.devopsplaybook.io/data-hash`
7. Orphan cleanup (when enabled) deletes only Secrets of this instance (`managed-by` + `instance` labels) no longer referenced by any annotation, honoring `ORPHAN_CLEANUP_DRY_RUN` and `ORPHAN_CLEANUP_MAX_DELETIONS`. Hitting the maximum aborts cleanup, counts an error and reports `cleanupAborted` instead of a silent success

### Kubernetes request retries and timeouts

All Kubernetes calls run through `withRetry()` (`KubernetesClient.ts`) with a
per-attempt `AbortController` bounded by `K8S_REQUEST_TIMEOUT_MS`. Idempotent
operations (GET/PATCH/DELETE) retry up to `K8S_RETRY_MAX_ATTEMPTS` on 429, 5xx,
network errors and timeouts, with jittered exponential backoff honoring
`Retry-After`; 4xx (including 409 and the 422 JSON Patch test failure, both
handled separately by the write path) are never retried and `create` is never
retried. Timeouts surface as `KubernetesRequestTimeoutError`
(`name = "TimeoutError"`, counted as retryable).

### Startup

`App.main()` installs the cron schedule (node-cron `noOverlap: true`) **before**
the initial sync, so a stalled initial sync cannot prevent future cycles. A
`SingleFlightRunner` makes a cron tick share the in-flight run instead of
starting a second one. In job mode the process runs one cycle and exits; the
exit code comes from `jobExitCode()` (`App.ts`): `1` when listing namespaces
failed, when the cycle deadline was exceeded, when
`errors > SYNC_ALLOWED_PARTIAL_FAILURES`, or when secrets were requested but
none could be fetched. An invalid `SYNC_CRON_SCHEDULE` fails startup before any
source is initialized.

Overlap protection is per process: run a single replica (CronJobs keep
`concurrencyPolicy: Forbid`).

In deployment mode the HTTP API (`src/Api.ts`) starts on
`API_HOST`/`API_PORT` before cron scheduling and the initial sync, so probes
succeed while the first cycle runs. `API_HOST` defaults to `127.0.0.1`;
`assertSafeApiBinding()` (called in `App.main` and again at the top of
`createApiServer`) fails startup when the host is blank or non-loopback without
`API_AUTH_TOKEN` — only `localhost`, `::1`, `[::1]` and `127.0.0.0/8` are
private. `POST /api/sync` uses the same `SingleFlightRunner`, so a manual
trigger during a cron/initial run returns 409 instead of starting a second
cycle; when `API_AUTH_TOKEN` is set it first requires a constant-time
`Authorization: Bearer` check (401 + `WWW-Authenticate` otherwise), then applies
an in-process `API_SYNC_MIN_INTERVAL_SECONDS` cooldown (429 + `Retry-After`)
before accepting (202). `GET /api/status` stays unauthenticated; `sync.lastError` is truncated to 256
characters. The local Fastify error handler in `src/Api.ts` deliberately
diverges from `FastifyErrorHandlerRegister` in
`@devopsplaybook.io/common-utils` (devDependency only): adoption would change
the documented `{status, message}` error body and promote `common-utils` to a
runtime dependency whose native `better-sqlite3` cannot be built in the Alpine
`prod-deps` image stage. Unhandled 5xx errors stay a generic
`Internal Server Error`; 4xx keep their message. Job mode never listens and
never checks the binding.

Configuration reload (deployment mode) polls `config.json` every 10s with a 1s
debounce, serializes reloads, and reschedules cron when
`SYNC_CRON_SCHEDULE` changes. Reload is symmetric with construction: each
reload recomputes the effective config from env > `config.json` > declared
defaults, so removing a key (and its env var) restores its default, including
clearing removed credentials from memory; `ANNOTATION_PREFIX` is validated at
load (invalid/empty values fail startup and reject a reload, keeping the
previous config). Each cycle reads a frozen snapshot
(`Config.snapshot()`) at start and passes it to sources, so a reload landing
mid-cycle applies uniformly on the next cycle instead of mutating a running sync. Settings bound at construction time
(`JOB_MODE`, prefixes, cloud regions/credentials, `LOG_LEVEL`, Kubernetes
request timeout/retry settings, AWS SDK HTTP timeouts, `API_HOST`, `API_PORT`,
`API_AUTH_TOKEN`, all `OPENTELEMETRY_*`) only log a value-free restart warning.
`API_AUTH_TOKEN` is read from the environment only (a `config.json` value is
ignored with a warning). The watcher is not installed in job mode.

`SIGTERM`/`SIGINT` stop the scheduler, close the HTTP server, drain the
in-flight run (`SingleFlightRunner.whenIdle`) bounded by
`SHUTDOWN_GRACE_PERIOD_SECONDS`, shut down logger/tracer/meter, then exit `0`.
Job mode installs the same handlers **before** the single run and, on a signal,
drains, flushes telemetry and exits with the conventional signal code
(`signalExitCode()`: `143` for `SIGTERM`, `130` for `SIGINT`); a completed run
keeps the `0`/`1` policy. Both listeners are removed in a `finally` block.

### Observability

`OTelStartSpan()`/`OTelEndSpan()` (`src/OTelContext.ts`) create explicit spans
parented by argument: one `sync-run` root span per cycle, plus
`source-begin-cycle`, `source-fetch`, `source-end-cycle` and one span per
Kubernetes API call. `OTelWithSpan(span, fn)` runs the work of a span in its
context (via `context.with(trace.setSpan(...))`), so log records emitted during
that work carry the active `traceId`/`spanId` (log/trace correlation); spans are
still parented explicitly, not by ambient context. HTTP requests under `/api`
get server spans from `@devopsplaybook.io/otel-utils-fastify` (registered
without a meter); `GET /api/status` is excluded to keep probe noise out of
traces. Do **not** add custom metrics. Restic output is sanitized by
`src/Redaction.ts` before it reaches logs or errors: URL userinfo and the
configured repository/password/`RESTIC_OPTIONS` literals are masked, and values
of option flags whose name contains password/passwd/secret/token/key/credential/
auth are masked too. `RESTIC_REPOSITORY`, `RESTIC_PASSWORD` and the whole
`RESTIC_OPTIONS` string are masked in the config dump; `API_AUTH_TOKEN` is never
logged.

### Secret Naming

`SECRET_NAME_PREFIX` + cloud identifier is normalized into a valid DNS-1123
subdomain (lowercase, `-`/`.`, <= 253 chars; long names get a deterministic
`-<hash8>` suffix). Already-valid names are unchanged. The raw identifier is
kept in the `cloudsync.devopsplaybook.io/source-name` annotation; the
`cloudsync.devopsplaybook.io/secret-name` label is only set when the identifier
is a valid label value (<= 63 chars). `src/SecretName.ts` holds the pure helpers.

### Ownership, Validation and Binary Payloads

- Never overwrite a Secret whose `app.kubernetes.io/managed-by` label is not
  `kubernetes-secrets-cloud-sync`; adoption requires
  `cloudsync.devopsplaybook.io/adopt: "true"`. Ownership is also
  instance-aware: a Secret carrying another
  `cloudsync.devopsplaybook.io/instance` is refused unless adopted, while a
  Secret without the instance label (created before instance scoping) is
  treated as owned and has the label backfilled. Foreign labels/annotations are
  preserved on update.
- `BaseSecretSource.validateSecretData()` rejects invalid keys
  (`[-._a-zA-Z0-9]+`), nested objects/arrays and payloads above 1 MiB; scalars
  are stringified, `null`/`undefined` skipped.
- AWS `SecretBinary` and Alibaba `secretDataType=binary` are stored base64 under
  the `binary` key; Alibaba KMS calls retry transient errors (3 attempts,
  exponential jitter). Alibaba credentials resolve as static
  `ALIBABA_KMS_ACCESS_KEY_ID`/`ALIBABA_KMS_ACCESS_KEY_SECRET` (optionally with
  `ALIBABA_KMS_SECURITY_TOKEN`) first, then the SDK default credential chain
  (`credential: new Credential()`); an incomplete static pair logs a warning and
  falls back to the chain, and the security token is ignored without the pair.
- Provider text payload behavior differs and is covered by tests; do not
  "normalize" it without an explicit decision (it would break existing secrets
  or hide malformed files). AWS stores non-JSON text and JSON scalars/arrays
  verbatim under `value` and treats an empty `SecretString` as absent (unless
  `SecretBinary` is present); Alibaba and Restic require a flat JSON object and
  reject scalars, arrays and non-JSON text (Restic files are `<name>.json`).
  The full matrix (binary, empty payloads, nested values, `null`, scalars,
  1 MiB limit) is in the README under "Payload validation and binary secrets".
- Restic resolves one snapshot per cycle (`restic snapshots --json`, filtered by
  the optional `RESTIC_HOST`/`RESTIC_TAG`/`RESTIC_SNAPSHOT_PATH`, newest by
  time) and streams each file with `restic dump <id> /<path>/<name>.json`; no
  restore and no temporary plaintext files (per-secret dump is deliberate, see
  README). The optional `RESTIC_MAX_SNAPSHOT_AGE_SECONDS` guard is disabled by
  default (`0`): snapshots are created when secrets are pushed, not on a
  schedule, so a fixed freshness window would fail every cycle between secret
  changes. When enabled, the newest snapshot must be younger than the configured
  age; otherwise the restic source fails the cycle and no stale Secret is
  written. Names and
  `RESTIC_PATH` are validated (letters/digits/`.`, `_`, `-`, `/`; no `..`,
  empty segments or leading/trailing slash). stdout/stderr are decoded with a
  streaming UTF-8 decoder and capped at `RESTIC_MAX_OUTPUT_BYTES` per stream.
  Snapshot ids from `restic snapshots --json` are shape-validated (8-64
  lowercase hex) before argv use: invalid ids are ignored during selection and
  a malformed id fails the fetch with a clear error without spawning restic.
  Each invocation runs `detached` and the whole process group is killed with
  `SIGKILL` after `RESTIC_TIMEOUT_SECONDS` or on abort. Only transient failures
  (timeouts, exit 11 lock, transient spawn errors, network-style stderr) are
  retried `RESTIC_RETRIES` times; auth/config/usage errors fail fast.

### Trust Model

The controller holds account-wide cloud credentials and a ClusterRole over all
Secrets: anyone who can patch a namespace's `secrets.cloudsync.devopsplaybook.io/*`
annotations can copy any readable cloud secret into that namespace. An **opt-in**
per-namespace allow-list (`<prefix>/allowed-sources`) lets a namespace restrict
which providers it may use, but it is absent by default and is a guardrail, not
a replacement for access control. The README documents the mandatory controls
(RBAC on namespaces, a `ValidatingAdmissionPolicy` denying annotation edits by
untrusted users, the allow-list, one instance per trust boundary, narrowly
scoped credentials, private API binding). Do not weaken those defaults in code.

## Configuration

All config is loaded by `Config.reload()` in this priority order:

1. Environment variables (highest priority)
2. `config.json` file
3. Class defaults

Reload is symmetric with construction: fields missing from env and
`config.json` revert to their declared defaults (including credentials), and
`ANNOTATION_PREFIX` is validated at load (invalid values fail startup and reject
a reload).

Key configuration values:

- `SYNC_CRON_SCHEDULE` - cron expression for periodic sync (default: `*/5 * * * *`)
- `JOB_MODE` - run once and exit (for Kubernetes Job/CronJob usage)
- `ANNOTATION_PREFIX` - namespace annotation prefix
- `SECRET_NAME_PREFIX` - prefix added to Kubernetes secret names
- `DELETE_ORPHANED_SECRETS` - enable orphan managed secret cleanup
- `ORPHAN_CLEANUP_DRY_RUN` - preview orphan deletions without deleting (default: `false`)
- `ORPHAN_CLEANUP_MAX_DELETIONS` - abort cleanup above this many orphans (default: `50`)
- `SYNC_FETCH_CONCURRENCY` - max concurrent cloud fetches (default: `4`, clamped 1-32)
- `SYNC_WRITE_CONCURRENCY` - max concurrent Kubernetes writes (default: `4`, clamped 1-32)
- `SYNC_FULL_VERIFY_EVERY_N_CYCLES` - force a full GET + data compare every N cycles, bypassing the data-hash fast path (default: `0` = disabled, clamped 0-1000)
- `SYNC_ALLOWED_PARTIAL_FAILURES` - job-mode error budget before exit 1 (default: `0`, clamped 0-10000)
- `SYNC_CYCLE_TIMEOUT_SECONDS` - per-cycle deadline; in-flight work is aborted when it fires (default: `300`, clamped 1-7200)
- `SYNC_MAX_SECRETS_PER_ANNOTATION` - max secret names in one provider annotation; an over-limit annotation is skipped with an error and marks the namespace failed (default: `100`, clamped 1-1000)
- `SHUTDOWN_GRACE_PERIOD_SECONDS` - how long shutdown waits for the in-flight cycle (default: `15`, clamped 1-300)
- `K8S_REQUEST_TIMEOUT_MS` - per-attempt Kubernetes request timeout (default: `30000`, clamped 1000-600000, restart-only)
- `K8S_RETRY_MAX_ATTEMPTS` - attempts for idempotent Kubernetes calls on 429/5xx/network/timeout (default: `3`, clamped 1-10, restart-only)
- `AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS` - AWS SDK connection timeout (default: `10000`, restart-only)
- `AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS` - AWS SDK request timeout (default: `30000`, restart-only)
- `API_PORT` - HTTP API listen port, deployment mode only (default: `8080`, clamped 1-65535, restart-only)
- `API_HOST` - HTTP API listen address (default: `127.0.0.1`, blank falls back to the default, restart-only; a non-loopback value without `API_AUTH_TOKEN` fails startup)
- `API_AUTH_TOKEN` - optional bearer token for `POST /api/sync`; environment-only (a `config.json` value is ignored with a warning), never logged, restart-only
- `API_SYNC_MIN_INTERVAL_SECONDS` - manual-sync cooldown, `0` disables (default: `10`, clamped 0-3600, applied live)
- `RESTIC_TIMEOUT_SECONDS` - per-invocation restic timeout, whole process group killed (default: `120`)
- `RESTIC_RETRIES` - transient restic failure retries (default: `2`)
- `RESTIC_HOST` / `RESTIC_TAG` / `RESTIC_SNAPSHOT_PATH` - optional `restic snapshots` filters (default: empty = all snapshots). `RESTIC_SNAPSHOT_PATH` filters snapshots by backed-up path; `RESTIC_PATH` selects the folder inside a snapshot for `dump`
- `RESTIC_MAX_SNAPSHOT_AGE_SECONDS` - optional freshness guard: when > 0, the newest snapshot must be younger than this; the restic source fails the cycle when stale (default: `0` = disabled, because snapshots are event-driven)
- `RESTIC_MAX_OUTPUT_BYTES` - per-stream stdout/stderr cap for one invocation (default: `8388608` = 8 MiB, clamped 65536-268435456)
- Provider-specific: region, credentials for Alibaba KMS / AWS Secrets Manager / Restic
- Alibaba KMS credentials are resolved at startup (restart-only): the static pair `ALIBABA_KMS_ACCESS_KEY_ID` / `ALIBABA_KMS_ACCESS_KEY_SECRET` (optional, with optional `ALIBABA_KMS_SECURITY_TOKEN` for STS) takes precedence; when absent or incomplete the SDK default credential chain is used (env/STS, ECS RAM role, RRSA/OIDC, credentials URI). `ALIBABA_KMS_REGION` is the only required setting (`isAvailable()` is region-only). AWS keeps the same static-then-default-chain behaviour.

Boolean config values accept `true`, `"true"`, or `"1"` (string or boolean).

## Docker

- Four-stage build: builder compiles TypeScript, a `prod-deps` stage runs
  `npm ci --omit=dev`, a `restic` stage takes the binary from the pinned
  `restic/restic:0.20.0` image, and the runtime image copies only `dist`,
  production `node_modules` (no devDependencies) and `/usr/local/bin/restic`
- Every `node:26-alpine` stage is pinned by digest, so the base OS and Node
  version change only by bumping the digest (Dependabot does this weekly via
  `.github/dependabot.yml`)
- Runtime image runs as `USER node` (uid/gid 1000)
- Docker `HEALTHCHECK` calls `GET /api/status` on `${API_PORT:-8080}`; skipped
  in job mode (`JOB_MODE`), which exits without listening. Kubernetes ignores
  image healthchecks and uses its own probes
- Runtime command: `node dist/App.js`

## Post-Change Validation

After any code change, run:

```bash
npm run build        # TypeScript compilation (strict mode)
npm run lint         # oxlint check
npm test             # Jest tests with coverage (thresholds enforced)
npm audit --omit=dev # production dependencies must be vulnerability-free
```

All four must pass. Add tests for new code paths, especially new secret source
implementations and sync logic changes. The full `npm audit` (including dev
dependencies) currently reports **0 known advisories** — the former low
`deepmerge@4.3.1` advisory (GHSA-gcqx-w48m-w2h4) has since been withdrawn — so
the expectation is 0: re-fix anything new, and fix (never document) any
production advisory. The exact `glob`/`minimatch` `overrides` in `package.json`
keep the rest of the Jest/SWC chain clean. CI also runs a pinned gitleaks scan
(`secret-scan` job in `.github/workflows/pr-check.yml`) over the working tree;
`.env`, `.env.*` and `*.env` files are git- and Docker-ignored and must never be
committed.
