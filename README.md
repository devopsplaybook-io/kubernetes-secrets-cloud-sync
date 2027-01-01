# kubernetes-secrets-cloud-sync

A Kubernetes controller that synchronizes secrets from cloud providers into Kubernetes namespaces based on annotations.

## Security and trust model

**This controller is a highly privileged component.** It holds cloud credentials
with account-wide read access (Alibaba KMS, AWS Secrets Manager, Restic) and a
ClusterRole that grants access to Secrets in every namespace.

Anyone able to patch a namespace's sync annotations
(`secrets.cloudsync.devopsplaybook.io/*`) can ask the controller to copy any
secret readable by those credentials — including by guessing its name — into
that namespace, where they can read it. The controller supports an **opt-in**
per-namespace allow-list (control 3 below and
[Per-namespace source allow-list](#per-namespace-source-allow-list)), but it is
absent by default: **isolation still depends entirely on the controls below, so
they are mandatory, not optional.**

### Mandatory deployment controls

1. **Restrict who may set the annotation prefix.** Kubernetes RBAC alone cannot
   express "may edit namespaces but not this annotation", so pair a narrow
   namespace-edit role with an admission policy. This RBAC rule limits
   `update`/`patch` to specific namespaces:

   ```yaml
   apiVersion: rbac.authorization.k8s.io/v1
   kind: ClusterRole
   metadata:
     name: secrets-sync-annotation-admin
   rules:
     - apiGroups: [""]
       resources: ["namespaces"]
       verbs: ["update", "patch"]
       resourceNames: ["team-a", "team-b"]
   ---
   apiVersion: rbac.authorization.k8s.io/v1
   kind: ClusterRoleBinding
   metadata:
     name: secrets-sync-annotation-admin
   roleRef:
     apiGroup: rbac.authorization.k8s.io
     kind: ClusterRole
     name: secrets-sync-annotation-admin
   subjects:
     - kind: User
       name: team-a-admin
       apiGroup: rbac.authorization.k8s.io
     - kind: User
       name: team-b-admin
       apiGroup: rbac.authorization.k8s.io
   ```

   `resourceNames` cannot restrict `create` (a name is not known yet), which is
   why the admission policy below also covers `CREATE`.

2. **Deny annotation edits from everyone else with a `ValidatingAdmissionPolicy`.**
   This policy rejects Namespace `CREATE`/`UPDATE` when the request carries a
   `secrets.cloudsync.devopsplaybook.io/*` annotation and the user is not in the
   trusted list. `ValidatingAdmissionPolicy` is GA in Kubernetes 1.30; the map
   `exists()` macro comes from the CEL map library (Kubernetes 1.29+). Adapt the
   trusted usernames to your own subjects — a ServiceAccount appears as
   `system:serviceaccount:<namespace>:<name>`.

   ```yaml
   apiVersion: admissionregistration.k8s.io/v1
   kind: ValidatingAdmissionPolicy
   metadata:
     name: kubernetes-secrets-cloud-sync-annotations
   spec:
     failurePolicy: Fail
     matchConstraints:
       resourceRules:
         - apiGroups: [""]
           apiVersions: ["v1"]
           operations: ["CREATE", "UPDATE"]
           resources: ["namespaces"]
     variables:
       - name: trusted
         expression: >-
           request.userInfo.username in [
             "team-a-admin",
             "team-b-admin"
           ]
     validations:
       - expression: >-
           variables.trusted ||
           !has(request.object.metadata.annotations) ||
           !request.object.metadata.annotations.exists(
             k, k.startsWith("secrets.cloudsync.devopsplaybook.io/")
           )
         message: >-
           Only the platform team may set
           secrets.cloudsync.devopsplaybook.io/* annotations
   ---
   apiVersion: admissionregistration.k8s.io/v1
   kind: ValidatingAdmissionPolicyBinding
   metadata:
     name: kubernetes-secrets-cloud-sync-annotations
   spec:
     policyName: kubernetes-secrets-cloud-sync-annotations
     validationActions: ["Deny"]
   ```

   The allow-list annotation `secrets.cloudsync.devopsplaybook.io/allowed-sources`
   (control 3) lives under the same prefix, so this policy protects it as well:
   only trusted users can widen or narrow a namespace's allow-list.

   Optionally, reject a Namespace whose provider annotations are not all listed
   in its own `allowed-sources`. This makes the allow-list self-consistent at
   admission time. The CEL below is **indicative**: validate and dry-run it
   against your Kubernetes version (the `filter`/`all` macros and the
   `annotations` map handling are version-sensitive).

   ```yaml
   apiVersion: admissionregistration.k8s.io/v1
   kind: ValidatingAdmissionPolicy
   metadata:
     name: kubernetes-secrets-cloud-sync-allow-list
   spec:
     failurePolicy: Fail
     matchConstraints:
       resourceRules:
         - apiGroups: [""]
           apiVersions: ["v1"]
           operations: ["CREATE", "UPDATE"]
           resources: ["namespaces"]
     variables:
       - name: prefix
         expression: "'secrets.cloudsync.devopsplaybook.io/'"
       - name: providerKeys
         expression: >-
           has(request.object.metadata.annotations) ?
             request.object.metadata.annotations.filter(
               k, k.startsWith(variables.prefix) &&
                  k != variables.prefix + "allowed-sources") : []
     validations:
       - expression: >-
           size(variables.providerKeys) == 0 ||
           (request.object.metadata.annotations.exists(
              k, k == variables.prefix + "allowed-sources") &&
            variables.providerKeys.all(k,
              request.object.metadata.annotations[variables.prefix + "allowed-sources"]
                .split(",").exists(e,
                  e.trim() == k ||
                  e.trim() == k.substring(size(variables.prefix)))))
         message: >-
           Namespace provider annotations must be listed in
           secrets.cloudsync.devopsplaybook.io/allowed-sources
   ```

3. **Set a per-namespace source allow-list.** Add
   `secrets.cloudsync.devopsplaybook.io/allowed-sources` to each namespace
   (trusted users only) listing the providers it may use, for example
   `alibaba-kms,restic`. The controller then refuses to copy a secret from any
   provider not on the list. See
   [Per-namespace source allow-list](#per-namespace-source-allow-list) for the
   exact syntax and semantics.
4. **Run one controller instance per trust boundary and scope cloud
   credentials narrowly.** Do not share account-wide credentials between teams
   that must not see each other's secrets; give each instance its own
   `ANNOTATION_PREFIX` (the instance id is derived from it) and its own
   credentials.
5. **Keep the HTTP API private.** `API_HOST` defaults to `127.0.0.1`. Binding to
   any other address requires `API_AUTH_TOKEN` (env-only) or startup fails. Even
   with a token, never expose `POST /api/sync` — or `GET /api/status`, which
   reveals run metadata — outside the cluster; restrict the port with a
   NetworkPolicy (see [API Endpoints](#api-endpoints)).
6. **Review the ClusterRole.** Orphan cleanup requires list access to Secrets
   across namespaces; restrict it if that risk outweighs the benefit.

### Per-namespace source allow-list

A namespace may restrict which providers the controller may use for it with the
reserved annotation:

```yaml
metadata:
  annotations:
    secrets.cloudsync.devopsplaybook.io/allowed-sources: "alibaba-kms,restic"
```

- **Key**: `<ANNOTATION_PREFIX>/allowed-sources`, following the configured
  prefix like every other sync annotation (default
  `secrets.cloudsync.devopsplaybook.io/allowed-sources`). The name
  `allowed-sources` is **reserved**: it is never treated as a provider.
- **Value**: a comma-separated list of provider/source suffixes (`alibaba-kms`,
  `aws-secretsmanager`, `restic`). Entries may also be written as full keys
  (`secrets.cloudsync.devopsplaybook.io/alibaba-kms`); the `<prefix>/` is
  stripped. Entries are trimmed, empty entries dropped and duplicates removed.
  Matching is exact and case-sensitive. There is no wildcard.
- **Absent = unrestricted** (backward compatible). **Present but empty =
  deny every source** in that namespace (fail closed).
- **Enforcement**: the allow-list is checked in the sync cycle, before the
  provider lookup, before any fetch and before any Kubernetes write. A provider
  annotation not on the list is rejected: one error is logged naming the
  namespace, provider and allowed list, the namespace is marked failed, and the
  provider is reported in `disallowedProviders` (job mode exits non-zero and
  `GET /api/status` reports it).
- **Unknown entries** in the list that match no registered provider only log a
  warning naming the namespace and entry; they do not fail the namespace on
  their own.
- **Existing Secrets are never deleted because a source became disallowed.**
  Orphan cleanup keeps building its expected set from every annotation, so
  tightening the allow-list stops new copies from happening without removing
  Secrets already synced.
- **Changes apply on the next cycle**, like every annotation change (the
  namespace list is read once per cycle).

### Annotation allow-list trust boundary

The allow-list is a *guardrail against mistakes and narrower credentials*, not a
replacement for the access controls above: a trusted user who can edit the
annotation can also widen the list. Combine it with the RBAC role, the
`ValidatingAdmissionPolicy` and narrowly scoped credentials.

## How It Works

1. The service runs inside a Kubernetes cluster and periodically scans all namespaces
2. It looks for annotations on namespaces that specify which cloud secrets to sync
3. It fetches the specified secrets from the configured cloud providers
   (Alibaba KMS, AWS Secrets Manager and Restic are supported)
4. It creates or updates Kubernetes Secret resources in the annotated namespaces

## Namespace Annotation Convention

Annotations follow the pattern:

```
secrets.cloudsync.devopsplaybook.io/<provider>: "<secret-name-1>,<secret-name-2>"
```

### Example

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: my-app
  annotations:
    secrets.cloudsync.devopsplaybook.io/alibaba-kms: "my-app-database,my-app-api-config"
    secrets.cloudsync.devopsplaybook.io/aws-secretsmanager: "prod/my-app/database,prod/my-app/api-keys"
    secrets.cloudsync.devopsplaybook.io/restic: "shared-certificates"
    secrets.cloudsync.devopsplaybook.io/allowed-sources: "alibaba-kms,aws-secretsmanager,restic"
```

This will sync:

- `my-app-database` and `my-app-api-config` from **Alibaba KMS**
- `prod/my-app/database` and `prod/my-app/api-keys` from **AWS Secrets Manager**
- `shared-certificates` from **Restic**

The optional `allowed-sources` line is the reserved per-namespace allow-list
(see [Per-namespace source allow-list](#per-namespace-source-allow-list)); it is
not a provider and lists which providers this namespace may use. Leave it out
to keep the namespace unrestricted.

All fetched secrets become Kubernetes Secret resources in the `my-app` namespace, each prefixed with the configured `SECRET_NAME_PREFIX` (default: `cloudsync-`).

### Per-annotation limit

A single annotation may request at most `SYNC_MAX_SECRETS_PER_ANNOTATION`
secrets (default `100`, maximum `1000`). An annotation above the limit is
skipped as a whole: one error is logged with the namespace, provider and
requested count, the namespace is marked failed, and the run cannot report
success (job mode exits `1`). This bounds the cloud API calls and cost a single
annotation can cause. The limit is per annotation, not per cycle: a namespace
can still add up work through several provider annotations. Split large lists
across providers or raise the limit if you really need more.

### Secret naming

The cloud identifier does not need to be a valid Kubernetes name: the controller
normalizes `SECRET_NAME_PREFIX` + identifier into a DNS-1123 subdomain
(lowercase alphanumerics, `-` and `.`, at most 253 characters):

- lowercase; invalid characters are replaced with `-`; repeated separators are
  collapsed and leading/trailing separators are trimmed;
- names longer than 253 characters are truncated and suffixed with
  `-<8 hex chars>` derived from a SHA-256 hash (deterministic);
- already-valid names are unchanged, so existing Secrets are not renamed.

| Cloud identifier       | Kubernetes Secret name            |
| ---------------------- | --------------------------------- |
| `my-app-database`      | `cloudsync-my-app-database`       |
| `prod/my-app/database` | `cloudsync-prod-my-app-database`  |
| `PROD/My-App/DB`       | `cloudsync-prod-my-app-db`        |

The original identifier is always stored in the
`cloudsync.devopsplaybook.io/source-name` annotation. The
`cloudsync.devopsplaybook.io/secret-name` label is set only when the identifier
is also a valid label value (at most 63 characters), so it is omitted for names
such as `prod/my-app/database`.

If two identifiers in the same namespace normalize to the same Kubernetes
Secret name, the controller logs an error and skips both; the rest of the
namespace still syncs.

### Ownership and adoption

Every Secret created by the controller is labeled
`app.kubernetes.io/managed-by=kubernetes-secrets-cloud-sync` (plus an instance
label, see [Orphan cleanup](#orphan-cleanup)). Before writing, the controller
takes one paginated, metadata-only list of the Secrets this instance manages and
uses it to seed the ownership/change check, so an already-managed Secret is not
re-read individually. This LIST-seeded fast path trusts the
`cloudsync.devopsplaybook.io/data-hash` annotation rather than the actual data
(see [Change detection](#change-detection)). A Secret that is not managed by the controller (and names
it has not seen before) is **never overwritten**: unknown, foreign and legacy
names are still read individually, and a Secret that is not managed by the
controller fails to sync with an error in the logs.

To hand an existing Secret over to the controller, add the adoption annotation:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: cloudsync-my-secret
  annotations:
    cloudsync.devopsplaybook.io/adopt: "true"
```

On adoption, and on every later update, labels and annotations not owned by the
controller are preserved, while the `data` section is replaced by the cloud
payload (stale keys are removed). Updates are JSON Patch operations guarded by a
`test /metadata/resourceVersion` operation. A failed `test` (or create conflict)
returns HTTP 422 (409 for create races): the controller re-reads the Secret and,
if the resourceVersion changed, re-asserts ownership and retries once with fresh
metadata comparing actual data. If the resourceVersion is unchanged or the
Secret was deleted, the error is surfaced instead of overwriting.

Ownership includes the instance label: a Secret managed by another controller
instance (different `ANNOTATION_PREFIX`) is refused unless it carries the same
adoption annotation. Secrets written before instance tracking existed (no
`instance` label) stay owned and get the label backfilled on their next write.

### Payload validation and binary secrets

Before writing a Secret, each provider validates the payload:

- data keys must match `[-._a-zA-Z0-9]+`; invalid keys fail the whole Secret
  with an error naming them (no partial write);
- string, number and boolean values are stringified; `null`/`undefined` values
  are skipped; nested objects and arrays are rejected — store JSON as a string
  instead;
- payloads above the Kubernetes 1 MiB Secret limit are rejected.

Binary secrets are supported deliberately: an AWS `SecretBinary` payload and an
Alibaba KMS secret with `secretDataType=binary` are stored base64-encoded under
the data key `binary` (never UTF-8 decoded and never JSON parsed).

Providers differ in how they accept text payloads. The matrix below is the
contract; switching a secret from one provider to another changes which
payloads are accepted, so store flat JSON objects when a secret must move
between providers:

| Payload                                             | AWS Secrets Manager                                                    | Alibaba KMS                                | Restic                                        |
| --------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------- |
| Flat JSON object `{"K":"v"}`                        | one data key per field                                                 | same                                       | same (file `<name>.json`)                     |
| JSON array or scalar (`[1,2]`, `42`, `"x"`, `null`) | stored verbatim under `value`                                          | rejected (`must be a JSON object`)         | rejected (`must contain a JSON object`)       |
| Non-JSON text                                       | stored verbatim under `value`                                          | rejected (`not valid JSON`)                | rejected (`not valid JSON`)                   |
| Empty text payload                                  | treated as absent (`No secret data returned`, unless `SecretBinary` is present) | `No secret data returned`                  | empty/invalid JSON fails the secret           |
| Binary                                              | `SecretBinary` → base64 under `binary`                                 | `secretDataType=binary`, already base64 → `binary` | not supported                          |
| Nested object/array field values                    | rejected                                                               | rejected                                   | rejected                                      |
| `null`/`undefined` field values                     | skipped                                                                | skipped                                    | skipped                                       |
| number/boolean field values                         | stringified                                                            | stringified                                | stringified                                   |
| Payload above 1 MiB                                 | rejected                                                               | rejected                                   | rejected                                      |

### Created Secrets

For a KMS secret named `myapplication` containing:

```json
{
  "LLM_MODEL": "gpt-4",
  "LLM_API_KEY": "sk-...",
  "LLM_API_URL": "https://api.openai.com/v1"
}
```

A Kubernetes Secret named `cloudsync-myapplication` is created with each JSON key as a separate data entry.

## Supported Cloud Providers

| Provider            | Annotation Suffix    | Status    |
| ------------------- | -------------------- | --------- |
| Alibaba KMS         | `alibaba-kms`        | Supported |
| AWS Secrets Manager | `aws-secretsmanager` | Supported |
| Restic              | `restic`             | Supported |

The architecture is designed to be extensible. Additional providers can be added by implementing the `SecretSource` interface.

### Alibaba KMS credentials

`ALIBABA_KMS_REGION` is the only required setting to enable the source. Credentials are resolved in this order:

1. **Static keys**: when both `ALIBABA_KMS_ACCESS_KEY_ID` and
   `ALIBABA_KMS_ACCESS_KEY_SECRET` are set they are used directly. Add
   `ALIBABA_KMS_SECURITY_TOKEN` to authenticate with an STS token instead of a
   long-lived key pair. Static keys take precedence over the default chain.
2. **Default credential chain**: when the static pair is absent, the Alibaba SDK
   resolves credentials from its default chain, matching the AWS behaviour:
   - environment variables `ALIBABA_CLOUD_ACCESS_KEY_ID`,
     `ALIBABA_CLOUD_ACCESS_KEY_SECRET`, `ALIBABA_CLOUD_SECURITY_TOKEN` (STS);
   - RRSA/OIDC: `ALIBABA_CLOUD_ROLE_ARN`,
     `ALIBABA_CLOUD_OIDC_PROVIDER_ARN`, `ALIBABA_CLOUD_OIDC_TOKEN_FILE` (and
     optional `ALIBABA_CLOUD_ROLE_SESSION_NAME`);
   - an ECS instance RAM role (`ALIBABA_CLOUD_ECS_METADATA`);
   - a credentials URI (`ALIBABA_CLOUD_CREDENTIALS_URI`).

Only one of the pair set is treated as an incomplete configuration: the service
logs a value-free warning, ignores the partial pair and uses the default chain.
A security token without the key pair is ignored with a warning. **Role/STS
credentials (ECS RAM role or RRSA/OIDC) are recommended over static keys** so
no long-lived secret has to be stored. Credentials are read at startup
(restart-only).

### Restic Provider

Each sync cycle resolves the **newest matching snapshot** of the configured
restic repository once (`restic snapshots --json`), then streams every requested
`<secret-name>.json` file (optionally under `RESTIC_PATH`) from that snapshot
with `restic dump`. Every unique secret is fetched once per cycle, all secrets
of a cycle come from the same snapshot, no full-snapshot restore is performed
and no plaintext copy is written to disk. Each file must contain a flat JSON
object whose keys/values become the Kubernetes Secret entries.

Snapshot selection can be narrowed with the optional `RESTIC_HOST`, `RESTIC_TAG`
and `RESTIC_SNAPSHOT_PATH` filters (passed to `restic snapshots` as `--host`,
`--tag` and `--path`). Empty filters keep the default behaviour: the newest
snapshot of the whole repository. `RESTIC_SNAPSHOT_PATH` filters *snapshots* by
backed-up path and is unrelated to `RESTIC_PATH`, which selects the folder
inside a snapshot used by `dump`.

The optional `RESTIC_MAX_SNAPSHOT_AGE_SECONDS` guard is **disabled by default**
(`0`). Restic snapshots in this setup are event-driven: they are created when
secrets are pushed, not on a fixed schedule, so between secret changes the
newest snapshot is legitimately old and a fixed freshness window would make
every cycle fail. When set to a positive value (e.g. `172800` for 48 hours),
the newest matching snapshot must not be older than that value, and an older or
unparseable snapshot fails the restic source for the cycle: no stale Secret is
written, the error names the snapshot and its age, and job mode exits non-zero.
Enable it only when the repository is written by a periodic backup pipeline.

Secret names and `RESTIC_PATH` are validated before any restic invocation:
only letters, digits, `.`, `_`, `-` and `/` are accepted, and leading/trailing
slashes, empty segments and `..` segments are rejected (they could otherwise
escape the expected path or turn into glob patterns).

Snapshot ids read from `restic snapshots --json` are shape-validated
(8-64 lowercase hex characters) before being passed to `restic dump`. Snapshots
with an invalid id are ignored during selection, and the cycle fails with a
clear error if no valid snapshot remains.

Every restic invocation is bounded by `RESTIC_TIMEOUT_SECONDS` (default `120`).
The process runs in its own process group, and the **whole group** is killed
with `SIGKILL` on timeout or cycle abort, so helper processes started by restic
(e.g. `rclone`) do not survive. Output is decoded as streamed UTF-8 (multi-byte
characters split across chunks are preserved) and capped at
`RESTIC_MAX_OUTPUT_BYTES` per stream (default 8 MiB); exceeding it fails the
invocation without buffering further. Only transient failures are retried
`RESTIC_RETRIES` times (default `2`) with exponential backoff: timeouts,
repository lock failures (exit 11), temporary spawn errors and network-style
stderr messages. Authentication, configuration and usage errors (wrong
password, missing repository, access denied, invalid arguments, unknown exit
codes) fail immediately. A missing `restic` binary and invalid names are not
retried either.

Per-secret `restic dump` is kept instead of a single
`restic restore --include … --target <dir>`: a restore writes plaintext copies
of every secret to the container filesystem (the `/tmp` emptyDir is disk-backed
by default and `readOnlyRootFilesystem: true` only protects the rest of the
root filesystem), and cleanup can be lost on `SIGKILL`/OOM, leaving secrets
behind. That tradeoff outweighs the speedup for this controller, which
deliberately never writes plaintext to disk. Per-cycle caching adds nothing
because each unique `(provider, secret)` is already fetched once per cycle.
Measured against the 2026-11-01 live baseline (13 namespaces, 47 unique
fetches/80 references, 124,314 ms per cycle for 1 `snapshots` + 47 `dump`
invocations), the design still costs one restic invocation per unique secret;
a local benchmark of 48 sequential `spawnSync` calls took ≈63 ms in total
(≈1.3 ms per process), so process startup is negligible and the cycle time is
dominated by restic opening the repository and index per invocation. The
alternative is not implemented and no unmeasured speedup is claimed.

Alerting tip: because a stale snapshot fails the cycle, alert on the sync job
result *and* on the age of the newest snapshot. Job success alone is not
sufficient to prove that fresh data was applied.

Example file `feedwatcher.json` inside the restic snapshot:

```json
{
  "LLM_MODEL": "gpt-4",
  "LLM_API_KEY": "sk-..."
}
```

With annotation `secrets.cloudsync.devopsplaybook.io/restic: "feedwatcher"`, a Kubernetes Secret named `cloudsync-feedwatcher` is created.

The `restic` CLI must be available on the container `PATH` (included in the provided Docker image). Backend-specific environment variables (e.g. `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` for S3-backed repos) should be provided via the pod environment and will be forwarded to the `restic` process.

### Change detection

Each managed Secret carries a `cloudsync.devopsplaybook.io/data-hash`
annotation (SHA-256 of the canonical payload, independent of key order).
Change detection has two paths:

- **Fast path (metadata-only LIST):** for a managed Secret seeded from the
  per-cycle LIST, the controller trusts the `data-hash` annotation. When it
  equals the desired hash the Secret is reported "unchanged" without a
  per-Secret GET; when it differs, `data` and the new hash are patched without
  a GET; a metadata-only patch is produced when only labels/annotations differ.
  This is deliberate: it avoids one GET per managed Secret per cycle (measured
  baseline: 73 unchanged / 0 updated in 105 s).
- **GET-first path:** unknown, foreign, adopted and legacy Secrets (no
  `data-hash` annotation), and every retry after a patch conflict, are read
  individually and the actual data is compared with the desired payload:
  - payload and metadata unchanged: no API write at all;
  - only metadata changed (labels/annotations): a metadata-only patch, the
    `data` field is left untouched;
  - payload changed (even when the stored hash says otherwise): `data` is
    patched together with the new hash.

The fast path trusts the annotation, so an out-of-band edit of `data` that
leaves the `data-hash` annotation untouched is **not** detected on a normal
cycle. To reconcile such drift, set `SYNC_FULL_VERIFY_EVERY_N_CYCLES` (`N > 0`):
every Nth cycle skips the fast path and does a full GET + actual-data compare
for every managed Secret. `0` (the default) disables it.

Secrets created before this behaviour existed have no `data-hash` annotation:
the first cycle after the upgrade only patches their metadata, and from the
second cycle on unchanged Secrets are no longer written.

Fetching and writing are bounded by `SYNC_FETCH_CONCURRENCY` and
`SYNC_WRITE_CONCURRENCY` (default `4` each), so a cycle no longer runs
hundreds of cloud calls strictly sequentially.

### Sync cycle deadline and retries

`SYNC_CYCLE_TIMEOUT_SECONDS` (default `300`) bounds a whole cycle. When it
expires, the controller aborts the in-flight provider calls and Kubernetes
requests, stops scheduling more work, skips orphan cleanup, and reports the run
as failed (`deadlineExceeded`) so job mode exits non-zero.

Individual Kubernetes requests are bounded by `K8S_REQUEST_TIMEOUT_MS` (default
`30000`). Idempotent calls (GET, PATCH, DELETE) retry up to
`K8S_RETRY_MAX_ATTEMPTS` (default `3`) on `429` and `5xx` responses and on
transient network errors, using exponential backoff with jitter and honoring a
`Retry-After` header (capped at 30s). Creates are never retried, so a
partially-applied write is not duplicated. Patch conflicts — a failed
`test /metadata/resourceVersion` (HTTP 422) and `409` — are handled explicitly
by the write path's re-read-and-retry-once logic, separate from the transient
retry policy; `422` is not a generic retryable error (the generic wrapper retries
only 429/5xx/network/timeout).

AWS Secrets Manager uses the SDK's `NodeHttpHandler` with
`AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS` (default `10000`) and
`AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS` (default `30000`). Alibaba KMS and
Restic already enforce their own per-call timeouts and retries.

A provider that is annotated but not registered, or registered but not
available (missing credentials), is treated as a configuration failure: the
annotation is skipped, the namespace is marked failed, and the occurrence is
counted in `errors`, so the job exits non-zero and `/api/status` reports
`partial` (or `failure`). This is distinct from a secret that the provider
reports as not found, which is logged as a per-secret error.

On `SIGTERM`/`SIGINT` the service waits up to `SHUTDOWN_GRACE_PERIOD_SECONDS`
(default `15`) for the in-flight cycle, flushes telemetry, then exits. In
deployment mode it stops the scheduler and closes the HTTP API first and exits
`0`; in job mode the handlers are installed before the run and it exits `143`
(`SIGTERM`) or `130` (`SIGINT`).


## Orphan cleanup

When `DELETE_ORPHANED_SECRETS` is enabled, Secrets managed by this controller
instance that are no longer referenced by any namespace annotation are deleted.
Cleanup is instance-scoped: created Secrets carry
`cloudsync.devopsplaybook.io/instance=<id>` (8 hex characters derived from
`ANNOTATION_PREFIX`), and only Secrets with that label are cleanup candidates.
A second installation, or a prefix change, therefore never deletes the other
instance's Secrets. Secrets created before this label existed stop being
auto-deleted (safe default).

Safety controls:

- `ORPHAN_CLEANUP_DRY_RUN=true` logs the candidates and deletes nothing.
- `ORPHAN_CLEANUP_MAX_DELETIONS` (default `50`): when more orphans than this
  are found, nothing is deleted, an error is logged, and the run is marked with
  `cleanupAborted` so job mode and `/api/status` do not report success.
- A preview of the candidates (up to 20, plus a count of the rest) is logged
  before any deletion.

## Configuration

Configuration can be set via `config.json` or environment variables:

| Key                                    | Default                               | Description                                  |
| -------------------------------------- | ------------------------------------- | -------------------------------------------- |
| `SYNC_CRON_SCHEDULE`                   | `*/5 * * * *`                         | Cron schedule for periodic sync              |
| `JOB_MODE`                             | `false`                               | Run sync once on startup and exit            |
| `ANNOTATION_PREFIX`                    | `secrets.cloudsync.devopsplaybook.io` | Annotation key prefix (lowercase DNS-label segments separated by `/` or `.`, no leading/trailing `/`; invalid fails startup) |
| `SECRET_NAME_PREFIX`                   | `cloudsync-`                          | Prefix for created Kubernetes secret names   |
| `DELETE_ORPHANED_SECRETS`              | `false`                               | Delete managed secrets no longer annotated   |
| `ORPHAN_CLEANUP_DRY_RUN`               | `false`                               | Preview orphan deletions without deleting    |
| `ORPHAN_CLEANUP_MAX_DELETIONS`         | `50`                                  | Abort cleanup above this many orphans        |
| `SYNC_FETCH_CONCURRENCY`               | `4`                                   | Max concurrent cloud secret fetches (1-32)   |
| `SYNC_WRITE_CONCURRENCY`               | `4`                                   | Max concurrent Kubernetes Secret writes      |
| `SYNC_FULL_VERIFY_EVERY_N_CYCLES`      | `0`                                   | Every N cycles force a full GET + data compare, bypassing the data-hash fast path; 0 disables (0-1000) |
| `SYNC_ALLOWED_PARTIAL_FAILURES`        | `0`                                   | Job-mode error budget (0-10000)              |
| `SYNC_CYCLE_TIMEOUT_SECONDS`           | `300`                                 | Whole-cycle deadline (1-7200)                |
| `SYNC_MAX_SECRETS_PER_ANNOTATION`      | `100`                                 | Max secret names per annotation (1-1000)     |
| `SHUTDOWN_GRACE_PERIOD_SECONDS`        | `15`                                  | Max wait for an in-flight cycle on shutdown  |
| `K8S_REQUEST_TIMEOUT_MS`               | `30000`                               | Per-request Kubernetes timeout               |
| `K8S_RETRY_MAX_ATTEMPTS`               | `3`                                   | Attempts for idempotent Kubernetes calls     |
| `AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS`| `10000`                               | AWS SDK connect timeout                      |
| `AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS`| `30000`                               | AWS SDK request timeout                      |
| `ALIBABA_KMS_REGION`                   |                                       | Alibaba Cloud region (enables Alibaba KMS)   |
| `ALIBABA_KMS_ACCESS_KEY_ID`            |                                       | Alibaba access key ID (optional, role/STS preferred) |
| `ALIBABA_KMS_ACCESS_KEY_SECRET`        |                                       | Alibaba access key secret (optional)         |
| `ALIBABA_KMS_SECURITY_TOKEN`           |                                       | STS token for the static key pair (optional, restart-only) |
| `AWS_SECRETSMANAGER_REGION`            |                                       | AWS region (enables AWS Secrets Manager)     |
| `AWS_SECRETSMANAGER_ACCESS_KEY_ID`     |                                       | AWS access key ID (optional, IRSA preferred) |
| `AWS_SECRETSMANAGER_SECRET_ACCESS_KEY` |                                       | AWS secret access key (optional)             |
| `RESTIC_REPOSITORY`                    |                                       | Restic repository URL (enables restic)       |
| `RESTIC_PASSWORD`                      |                                       | Restic repository password                   |
| `RESTIC_PATH`                          |                                       | Optional sub-folder inside the snapshot      |
| `RESTIC_OPTIONS`                       |                                       | Extra CLI args appended to every restic call |
| `RESTIC_HOST`                          |                                       | Only snapshots of this host (`--host`)       |
| `RESTIC_TAG`                           |                                       | Only snapshots with this tag (`--tag`)       |
| `RESTIC_SNAPSHOT_PATH`                 |                                       | Only snapshots of this path (`--path`)       |
| `RESTIC_MAX_SNAPSHOT_AGE_SECONDS`      | `0`                                  | Max age of the newest snapshot; `0` disables |
| `RESTIC_MAX_OUTPUT_BYTES`              | `8388608`                             | Max stdout/stderr bytes per invocation       |
| `RESTIC_TIMEOUT_SECONDS`               | `120`                                 | Per-invocation restic timeout (SIGKILL)      |
| `RESTIC_RETRIES`                       | `2`                                   | Retries for transient restic failures        |
| `LOG_LEVEL`                            | `info`                                | Log level                                    |
| `API_HOST`                             | `127.0.0.1`                           | HTTP API listen address (deployment mode)    |
| `API_PORT`                             | `8080`                                | HTTP API port (validation, 1-65535)          |
| `API_AUTH_TOKEN`                       |                                       | Bearer token for `POST /api/sync` (env-only, restart-only) |
| `API_SYNC_MIN_INTERVAL_SECONDS`        | `10`                                  | Manual-sync cooldown; `0` disables (0-3600)  |

### Configuration reload

In deployment (long-lived) mode the service polls `config.json` every
10 seconds and reloads it once changes settle (1 second debounce). Reloads are
serialized, so overlapping file events never run concurrently.

Applied on the next cycle without a restart:

- `SYNC_CRON_SCHEDULE` (the cron job is rescheduled in place; an invalid
  expression is rejected and the previous schedule stays active);
- `DELETE_ORPHANED_SECRETS`, `ORPHAN_CLEANUP_DRY_RUN`,
  `ORPHAN_CLEANUP_MAX_DELETIONS`;
- `SYNC_FETCH_CONCURRENCY`, `SYNC_WRITE_CONCURRENCY`,
  `SYNC_FULL_VERIFY_EVERY_N_CYCLES`, `SYNC_ALLOWED_PARTIAL_FAILURES`,
  `SYNC_CYCLE_TIMEOUT_SECONDS`, `SYNC_MAX_SECRETS_PER_ANNOTATION`,
  `SHUTDOWN_GRACE_PERIOD_SECONDS`;
- `RESTIC_REPOSITORY`, `RESTIC_PASSWORD`, `RESTIC_PATH`, `RESTIC_OPTIONS`,
  `RESTIC_HOST`, `RESTIC_TAG`, `RESTIC_SNAPSHOT_PATH`,
  `RESTIC_MAX_SNAPSHOT_AGE_SECONDS`, `RESTIC_MAX_OUTPUT_BYTES`,
  `RESTIC_TIMEOUT_SECONDS`, `RESTIC_RETRIES`;
- `API_SYNC_MIN_INTERVAL_SECONDS` (read per request, so the new cooldown
  applies to the next `POST /api/sync`).

Each reload recomputes the effective configuration from the environment >
`config.json` > declared defaults, so removing a key (and its environment
variable) restores the field's default — including clearing removed
credentials from memory on the next cycle. An invalid `ANNOTATION_PREFIX`
rejects the reload (the previous configuration is kept) and makes startup fail.

A sync cycle takes an immutable snapshot of the effective configuration when it
starts and uses only that snapshot until it finishes. A reload that lands
mid-cycle therefore cannot change repositories, credentials, limits or
concurrency under a running recipe: the changes become visible, consistently
and all at once, on the next cycle. A manual `POST /api/sync` is a cycle too and
snapshots the configuration when it begins.

Restart-only settings (`JOB_MODE`, `ANNOTATION_PREFIX`, `SECRET_NAME_PREFIX`,
`API_HOST`, `API_PORT`, `API_AUTH_TOKEN`, `K8S_REQUEST_TIMEOUT_MS`,
`K8S_RETRY_MAX_ATTEMPTS`, cloud regions, credentials (including
`ALIBABA_KMS_ACCESS_KEY_ID`, `ALIBABA_KMS_ACCESS_KEY_SECRET` and
`ALIBABA_KMS_SECURITY_TOKEN`) and HTTP timeouts, `LOG_LEVEL` and all
`OPENTELEMETRY_*` keys) are read once at startup. When a
reload changes one of them, the service logs a warning naming the key and
asking for a restart; values are never logged. `API_AUTH_TOKEN` is read from the
environment only: a value in `config.json` is ignored with a warning so the
token is never baked into the image or a ConfigMap.

The watcher is skipped entirely in job mode, which exits after a single run.

An invalid `SYNC_CRON_SCHEDULE` at startup fails fast: the process logs the
expression and exits with code 1 instead of silently running without a
schedule.

### Job mode exit codes

`JOB_MODE=true` runs one sync and exits. The exit code is `1` when any of the
following is true, and `0` otherwise:

- listing namespaces failed (the run never got a work list);
- the cycle deadline (`SYNC_CYCLE_TIMEOUT_SECONDS`) was exceeded
  (`deadlineExceeded`);
- `errors > SYNC_ALLOWED_PARTIAL_FAILURES` (default `0`, i.e. any error fails
  the job); unavailable/unknown providers, aborted orphan cleanup above the
  deletion threshold, and per-secret failures all count as errors;
- secrets were requested but none could be fetched (`requestedSecrets > 0 &&
  succeededSecrets === 0`).

A one-line summary (namespaces, scheduled secrets, succeeded, errors, failed
namespace count and duration) is logged before exiting. Raise
`SYNC_ALLOWED_PARTIAL_FAILURES` only when a small, known number of permanent
failures should not fail the whole job.

Signals are handled during the run as well: the `SIGTERM`/`SIGINT` handlers are
installed before the job starts. A signal received while the cycle is running
drains the in-flight run for up to `SHUTDOWN_GRACE_PERIOD_SECONDS`, flushes
telemetry and exits with the conventional signal exit code (`143` for
`SIGTERM`, `130` for `SIGINT`), never `0`, so an evicted job is not reported as
a successful one. A run that completes on its own keeps the `0`/`1` policy
above.

## Observability

When `OPENTELEMETRY_COLLECTOR_HTTP_*` endpoints are configured, the service
exports traces and logs. Each cycle is wrapped in a `sync-run` span with
attributes for namespace/secret counts, successes, errors, failed namespaces,
duration and whether the namespace listing succeeded; child spans cover each
source `beginCycle`/`fetchSecret`/`endCycle` and every Kubernetes API call.
Spans are parented explicitly by argument, and while a span is active the work
under it runs in that span's context, so log records emitted inside it carry
the active `traceId`/`spanId` and can be correlated with the trace.
HTTP requests under `/api` are traced with `@devopsplaybook.io/otel-utils-fastify`
server spans; `/api/status` is excluded to keep probe traffic out of the
traces, and unmatched routes use a bounded span name. No custom metrics are
emitted: the Fastify plugin is registered without a meter.

On `SIGTERM`/`SIGINT` the service drains the in-flight sync for up to
`SHUTDOWN_GRACE_PERIOD_SECONDS` and shuts the logger, tracer and meter down
before exiting, so buffered telemetry is flushed. Deployment mode exits `0`
after stopping the scheduler and closing the API. Job mode installs the
handlers before the run and exits `143`/`130` on a signal; a completed run
exits `0`/`1`.

Run a **single replica**. Overlap protection (`noOverlap` plus a single-flight
runner) only applies inside one process; two replicas would write the same
Secrets concurrently and could race on orphan cleanup. For CronJobs keep
`concurrencyPolicy: Forbid`.

### Log redaction

Secret values are never logged. Provider credentials, `RESTIC_PASSWORD`,
`RESTIC_REPOSITORY` and the whole `RESTIC_OPTIONS` string are masked in the
startup configuration dump (`********************`), because options can carry
credentials such as `--sftp.password` or key paths. Restic output is sanitized
before it reaches logs or error messages: URL userinfo
(`scheme://user:pass@host`) becomes `scheme://***@host`, the configured
repository, password and `RESTIC_OPTIONS` strings are replaced with `***`, and
the value of any option flag whose name contains `password`, `passwd`,
`secret`, `token`, `key`, `credential` or `auth` is masked
(`--sftp.password=***`, `--token ***`). Other flags stay readable for
diagnostics. To inspect the real `RESTIC_OPTIONS`, read the mounted Secret
directly; the configuration dump never shows it.

## API Endpoints

The HTTP API is available in **deployment mode only**. Job mode
(`JOB_MODE=true`) runs one sync and exits without listening.

The server binds to `API_HOST` (default `127.0.0.1`, loopback) on `API_PORT`
(default `8080`); both are read at startup, so changing them requires a
restart.

Binding safety is enforced at startup: a blank `API_HOST`, or any non-loopback
address (`0.0.0.0`, `::`, a pod IP, a hostname, an RFC1918 address) without
`API_AUTH_TOKEN`, makes the process exit with code `1` before the API or any
sync starts. Only `localhost`, `::1`, `[::1]`, `0:0:0:0:0:0:0:1` and
`127.0.0.0/8` count as private.

`POST /api/sync` is protected as follows:

- **Authentication (optional).** Set `API_AUTH_TOKEN` (environment variable
  only, never `config.json`) to require `Authorization: Bearer <token>` on
  `POST /api/sync`. Missing or wrong tokens get `401` with
  `WWW-Authenticate: Bearer realm="kubernetes-secrets-cloud-sync"` and
  `{"status":"unauthorized","message":"A valid bearer token is required"}`;
  the response does not reveal whether the header was absent or wrong.
  `GET /api/status` stays open (probes depend on it) and never exposes secret
  values, but it does reveal run state — never expose it publicly either.
- **Single flight.** While a sync is in progress the endpoint returns `409`
  with `{"status":"already_running"}` (checked after authentication).
- **Cooldown.** A second accepted manual trigger within
  `API_SYNC_MIN_INTERVAL_SECONDS` (default `10`, `0` disables) returns `429`
  with `Retry-After: <seconds>` and
  `{"status":"rate_limited","message":"A manual sync was requested recently; retry later"}`.
  Rejected (unauthenticated) requests do not consume the cooldown. The guard is
  in-process, which matches the single-replica requirement; it is not a
  distributed rate limiter.

Unhandled errors (thrown route errors, validation failures, Fastify plugin
errors) return `{"status":"error","message":"<message>"}` with the error's 4xx
status code, or `500` with the generic `"Internal Server Error"` message;
internal 5xx details are never sent to clients and stay in the server logs.
This local handler is a deliberate divergence from
`FastifyErrorHandlerRegister` in `@devopsplaybook.io/common-utils` (which stays
a devDependency): the shared helper returns a different
`{statusCode, error, message, code?}` body, and promoting `common-utils` to a
runtime dependency would pull its native `better-sqlite3` dependency into the
production image, where `npm ci --omit=dev` has no build toolchain and the
build fails. The explicit endpoints above keep their own response bodies
(401, 409, 429, 202, and the `GET /api/status` 200/503 snapshot).

The safest pattern is to keep the loopback default and never expose the port:
reach the API through `kubectl exec`/`kubectl port-forward` when needed. If a
Service or remote caller is required, bind `0.0.0.0`, provide a token and
restrict the port with a NetworkPolicy:

```yaml
env:
  - name: API_HOST
    value: "0.0.0.0"
  - name: API_AUTH_TOKEN
    valueFrom:
      secretKeyRef:
        name: kubernetes-secrets-cloud-sync-api
        key: token
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: kubernetes-secrets-cloud-sync-api
  namespace: kubernetes-secrets-cloud-sync
spec:
  podSelector:
    matchLabels:
      app: kubernetes-secrets-cloud-sync
  policyTypes: ["Ingress"]
  ingress:
    - from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
      ports:
        - protocol: TCP
          port: 8080
```

### `GET /api/status`

Readiness and diagnostics endpoint. It returns `200` with `status: "ok"` while
the configuration is valid and `503` with `status: "degraded"` when a critical
configuration value is invalid (an invalid `SYNC_CRON_SCHEDULE` introduced by
a hot reload, or a failed configuration reload). It also reports the last sync:

```json
{
  "status": "ok",
  "service": "kubernetes-secrets-cloud-sync",
  "version": "0.24.0",
  "mode": "deployment",
  "running": true,
  "uptimeSeconds": 12,
  "config": { "valid": true, "issues": [] },
  "scheduler": { "cron": "*/5 * * * *" },
  "sync": {
    "inFlight": false,
    "lastStart": "2026-10-23T18:00:00.000Z",
    "lastEnd": "2026-10-23T18:00:02.000Z",
    "lastOutcome": "success",
    "lastError": null,
    "lastResult": {
      "namespaces": 2,
      "secrets": 5,
      "requestedSecrets": 5,
      "skippedSecrets": 0,
      "succeededSecrets": 5,
      "errors": 0,
      "failedNamespaces": [],
      "namespaceListSucceeded": true,
      "unknownProviders": [],
      "unavailableProviders": [],
      "disallowedProviders": [],
      "cleanupAborted": false,
      "deadlineExceeded": false,
      "durationMs": 2000
    }
  }
}
```

`sync.lastResult.secrets` counts the unique `(provider, secret)` pairs
*scheduled* for fetch this cycle and is the denominator of `succeededSecrets`.
`requestedSecrets` counts every pair referenced by annotations, and
`skippedSecrets` the requested pairs that were never scheduled (unknown,
unavailable or disallowed provider, over-limit annotation, or a name
collision). `unknownProviders` lists providers with no registered source,
`unavailableProviders` registered providers whose `isAvailable()` returned
false, and `disallowedProviders` providers that annotations referenced but the
namespace's [allow-list](#per-namespace-source-allow-list) rejected.
`cleanupAborted` is true when orphan cleanup stopped early (deletion threshold
or cycle deadline), and `deadlineExceeded` is true when the cycle deadline
aborted the run.

`sync.lastOutcome` is `success` for a clean run, `partial` when some operations
failed but data was synced, and `failure` when the namespace listing failed or
nothing requested could be fetched. `sync.lastError` is the failed run's error
message, truncated to 256 characters. `sync.inFlight` and the last-run fields are
informational: a failed sync does **not** change the status code, so a cloud
outage never causes a pod restart. The state is in-memory and resets when the
process restarts. Requests are traced, except `GET /api/status` itself (probe
noise), and no custom metrics are emitted. The endpoint is intentionally
unauthenticated: never expose it outside the cluster.

### `POST /api/sync`

Starts a sync immediately and returns `202` with `{"status":"accepted"}`. The
sync runs through the same single-flight runner as cron ticks and the initial
sync, so it can never overlap with them. The request body is ignored. See the
authentication and cooldown rules above.

```bash
curl -s localhost:8080/api/status
curl -X POST -H "Authorization: Bearer $API_AUTH_TOKEN" localhost:8080/api/sync
```

### Kubernetes probes

Because `API_HOST` now defaults to `127.0.0.1`, kubelet HTTP probes (which
connect to the pod IP) cannot reach the API. Choose one of these patterns:

- **Loopback (default, recommended).** Keep `API_HOST=127.0.0.1`, rely on the
  image `HEALTHCHECK` (it probes `127.0.0.1`) or switch the Kubernetes probes
  to `exec`:

  ```yaml
  readinessProbe:
    exec:
      command: ["node", "-e", "fetch('http://127.0.0.1:8080/api/status').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
    periodSeconds: 10
  livenessProbe:
    tcpSocket:
      port: 8080
    periodSeconds: 20
  ```

- **Bind `0.0.0.0` with a token.** Set `API_HOST=0.0.0.0` and `API_AUTH_TOKEN`
  (from a Secret) and use HTTP probes. `GET /api/status` remains open, so the
  probes work without credentials:

  ```yaml
  readinessProbe:
    httpGet:
      path: /api/status
      port: 8080
    periodSeconds: 10
  livenessProbe:
    tcpSocket:
      port: 8080
    periodSeconds: 20
  ```

Liveness deliberately uses a TCP check: `GET /api/status` returns `503` for an
invalid configuration, and restarting the container cannot fix a configuration
error, so using the HTTP status for liveness would cause a restart loop.

## Deployment to Kubernetes

The service is designed to run inside a Kubernetes cluster as a CronJob (job mode) or as a long-running Deployment.

### Required RBAC Permissions

Because the service scans all namespaces for annotations and creates secrets in arbitrary namespaces, it needs a **ClusterRole**. Below are the minimum required permissions:

The controller lists namespaces, reads (`get`) a Secret before writing and
updates it with a JSON `patch`; `update` is not used. Keep `list` for
namespaces and `get`, `list`, `create`, `patch`, `delete` for Secrets when
reviewing the deployed ClusterRole.

| Resource     | Verbs                                        | Reason                                                                |
| ------------ | -------------------------------------------- | --------------------------------------------------------------------- |
| `namespaces` | `list`                                       | Scan all namespaces for sync annotations                              |
| `secrets`    | `get`, `list`, `create`, `patch`, `delete`   | Read for the ownership guard, create/patch synced secrets, list managed secrets for orphan cleanup, delete orphans |

### Full Deployment Example

Create the following manifests and apply them with `kubectl apply -k .` (via kustomize) or individually.

#### `namespace.yaml`

```yaml
kind: Namespace
apiVersion: v1
metadata:
  name: kubernetes-secrets-cloud-sync
  labels:
    name: kubernetes-secrets-cloud-sync
  annotations:
    # Optional: sync secrets into the tool's own namespace as well
    secrets.cloudsync.devopsplaybook.io/restic: "my-shared-secret"
```

#### `rbac.yaml`

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: kubernetes-secrets-cloud-sync
  namespace: kubernetes-secrets-cloud-sync
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: kubernetes-secrets-cloud-sync
rules:
  - apiGroups: [""]
    resources: ["namespaces"]
    verbs: ["list"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["get", "list", "create", "patch", "delete"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: kubernetes-secrets-cloud-sync
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: kubernetes-secrets-cloud-sync
subjects:
  - kind: ServiceAccount
    name: kubernetes-secrets-cloud-sync
    namespace: kubernetes-secrets-cloud-sync
```

#### `cronjob.yaml`

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: kubernetes-secrets-cloud-sync
  namespace: kubernetes-secrets-cloud-sync
  labels:
    app: kubernetes-secrets-cloud-sync
spec:
  schedule: "0 */6 * * *"
  concurrencyPolicy: Forbid
  successfulJobsHistoryLimit: 1
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      template:
        metadata:
          labels:
            app: kubernetes-secrets-cloud-sync
        spec:
          serviceAccountName: kubernetes-secrets-cloud-sync
          containers:
            - image: your-registry/kubernetes-secrets-cloud-sync:latest
              name: kubernetes-secrets-cloud-sync
              envFrom:
                - secretRef:
                    name: kubernetes-secrets-cloud-sync-config
              env:
                - name: JOB_MODE
                  value: "true"
                - name: DELETE_ORPHANED_SECRETS
                  value: "true"
              resources:
                limits:
                  memory: 500Mi
                  cpu: 200m
                requests:
                  memory: 50Mi
                  cpu: 50m
              imagePullPolicy: Always
          restartPolicy: Never
```

> **Note:** Environment variables from `envFrom.secretRef` can hold cloud credentials (e.g. `AWS_SECRETSMANAGER_ACCESS_KEY_ID`, `ALIBABA_KMS_ACCESS_KEY_SECRET`) and other sensitive configuration. For AWS, IRSA (IAM Roles for Service Accounts) is the recommended alternative. For Alibaba Cloud, prefer an ECS RAM role or RRSA/OIDC (see [Alibaba KMS credentials](#alibaba-kms-credentials)) so no static key has to be stored.

#### `kustomization.yaml` (optional)

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
resources:
  - namespace.yaml
  - rbac.yaml
  - cronjob.yaml
```

### Deploy

```bash
kubectl apply -k .
```

### Annotate Namespaces to Sync Secrets

Once the service is running, annotate any namespace to start syncing secrets into it:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: my-application
  annotations:
    secrets.cloudsync.devopsplaybook.io/aws-secretsmanager: "prod/my-app/database,prod/my-app/api-keys"
    secrets.cloudsync.devopsplaybook.io/restic: "my-common-secrets"
```

### Running as a Long-Lived Service

If you prefer a Deployment (e.g. to expose the HTTP API for manual sync triggers)
instead of a CronJob. With the loopback default, kubelet HTTP probes cannot
reach the API, so this example binds `0.0.0.0`, provides a bearer token from a
Secret and relies on the NetworkPolicy from the [API section](#api-endpoints)
to restrict port 8080:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: kubernetes-secrets-cloud-sync
  namespace: kubernetes-secrets-cloud-sync
spec:
  replicas: 1
  selector:
    matchLabels:
      app: kubernetes-secrets-cloud-sync
  template:
    metadata:
      labels:
        app: kubernetes-secrets-cloud-sync
    spec:
      serviceAccountName: kubernetes-secrets-cloud-sync
      containers:
        - image: your-registry/kubernetes-secrets-cloud-sync:latest
          name: kubernetes-secrets-cloud-sync
          envFrom:
            - secretRef:
                name: kubernetes-secrets-cloud-sync-config
          env:
            - name: SYNC_CRON_SCHEDULE
              value: "*/5 * * * *"
            # Non-loopback bind requires a token or startup fails.
            - name: API_HOST
              value: "0.0.0.0"
            - name: API_AUTH_TOKEN
              valueFrom:
                secretKeyRef:
                  name: kubernetes-secrets-cloud-sync-api
                  key: token
          ports:
            - containerPort: 8080
          readinessProbe:
            httpGet:
              path: /api/status
              port: 8080
            periodSeconds: 10
          livenessProbe:
            tcpSocket:
              port: 8080
            periodSeconds: 20
          resources:
            limits:
              memory: 500Mi
              cpu: 200m
            requests:
              memory: 50Mi
              cpu: 50m
```

Keep the loopback default and use `exec` probes (or the image `HEALTHCHECK`)
when no Service or remote trigger is needed. Never publish this Deployment
through an Ingress or a LoadBalancer Service.

### Upgrade notes (0.24.0)

- **Fastify error handler divergence documented (not adopted).** Adopting
  `FastifyErrorHandlerRegister` from `@devopsplaybook.io/common-utils` was
  evaluated and rejected: it would change the documented
  `{"status":"error","message"}` body to
  `{"statusCode","error","message","code"?}` and promoting `common-utils` to a
  runtime dependency pulls its native `better-sqlite3` dependency into the
  Alpine `prod-deps` image stage, where `npm ci --omit=dev` has no build
  toolchain and fails. The local handler stays, keeps 5xx responses free of
  internal messages, and the divergence is documented in `src/Api.ts`,
  `AGENTS.md` and the API section of this README. No dependency or runtime
  behaviour change.
- **`/api/status` documentation alignment.** The README example now includes
  the `unknownProviders`, `unavailableProviders`, `cleanupAborted` and
  `deadlineExceeded` fields returned by `SyncRunResult`, and the
  `skippedSecrets` comment in `src/types.ts` mentions the disallowed-provider
  reason.
- **Bounded `lastError`.** `GET /api/status` truncates `sync.lastError` to 256
  characters (longer messages end with `...`); short messages are unchanged.

### Upgrade notes (0.22.0)

- **JSON Patch conflict retry fixed (422).** A failed `test
  /metadata/resourceVersion` operation returns HTTP 422 from the Kubernetes API
  (not 409), so the documented retry never triggered and a concurrent write
  failed the Secret. On 422 the controller now re-reads the Secret and, only if
  the resourceVersion changed, re-asserts ownership and retries the patch once
  with fresh metadata and an actual-data compare. An unchanged or deleted
  Secret surfaces the error instead of overwriting/recreating. The existing 409
  create-race and patch handling is unchanged, and `422` remains non-retryable
  in the generic request-retry wrapper.
- **Hash fast-path semantics documented honestly.** The LIST-seeded fast path
  trusts the `data-hash` annotation and avoids one GET per managed Secret per
  cycle; out-of-band `data` edits that leave the annotation untouched are not
  detected on a normal cycle. Actual data is compared on the GET-first path, on
  conflict retries and on full-verification cycles.
- **Opt-in periodic full verification.** New `SYNC_FULL_VERIFY_EVERY_N_CYCLES`
  (default `0` = disabled, clamped `0-1000`, live-reloadable): every Nth cycle
  forces a full GET + data compare for managed Secrets. In job mode only cycle
  1 runs, so `N=1` verifies each run and `N>1` never triggers. Default
  behaviour is unchanged; no new OpenTelemetry metric; no config migration.

### Upgrade notes (0.21.1)

- **Dependency and image refresh.** Every direct npm dependency moved to the
  latest version published on the registry; no upstream major exists for any of
  them (`node-cron` 5.0.1 is tagged on GitHub but has never been published to
  npm, so 4.7.0 stays the installable head). The security-relevant move is
  `fastify` 5.12.9 → 5.12.10, which fixes CVE-2026-154395 (HTTP/2 stream-reset
  DoS, high). `@kubernetes/client-node` 2.0.3 drops the deprecated cloud-auth
  plugins; the controller only calls `KubeConfig.loadFromDefault()` and runs
  in-cluster on the service-account identity, so no call site changes.
  `@devopsplaybook.io/otel-utils-fastify` 1.16.0 adds an **opt-in** `slowList`
  deferred-tracing option and changes nothing by default; this service keeps
  excluding `GET /api/status` from spans the way it did before.
  `@devopsplaybook.io/otel-utils` 1.22.2 and `common-utils` 2.25.0 are
  dependency-only and test-helper refreshes respectively. The `glob`/
  `minimatch` overrides were raised to 15.0.20 / 11.0.31, `ws` to 8.23.4 and
  `semver` to 7.8.6, so `npm audit` reports **0 vulnerabilities in both the
  production and the full tree**. `node:26-alpine` was re-pinned from the
  26.15.0 build to 26.15.1 (still the current LTS head; 27.x only exists as
  alpha), and `restic/restic` 0.20.0 is still the latest release. The
  `common-utils` reusable-workflow pins and `actions/checkout` (v7.0.1) were
  left on their current refs.
- **One Jest configuration migration was required.** `fastify`'s transitive
  `light-my-request` 6.8 now requires `cookie` 2, which is ESM-only, and the
  suite runs as CommonJS — `app.inject()` failed to load it and the whole
  `src/Api.spec.ts` suite broke. `jest.config.js` now transpiles that one
  package (`^.+\\.js$` through `@swc/jest`, with `transformIgnorePatterns`
  limited to `cookie`) instead of pinning an older `cookie`. No production
  code, API, configuration or sync behaviour changed.

### Upgrade notes (0.20.1)

- **Dependency and image refresh.** Every direct npm dependency moved to its
  latest published version; no upstream major exists for any of them. The
  largest jumps are the shared OpenTelemetry libraries
  (`@devopsplaybook.io/otel-utils` 1.14.5 → 1.17.2 and
  `@devopsplaybook.io/otel-utils-fastify` 1.11.4 → 1.14.2), which cross several
  minors but stay semver-compatible and need no call-site change. The
  `glob`/`minimatch` overrides were raised to 15.0.5 / 11.0.13 (`glob` major:
  internal rewrite onto `path-scurry` 4 with iterators instead of streams;
  Jest still discovers and runs the whole suite identically), the
  `node:26-alpine` base image was re-pinned to the current digest, and
  `restic/restic` 0.20.0 is still the latest release. The pinned `common-utils`
  reusable workflows were advanced to `main`.
- **Two upstream behaviour changes to be aware of.** `otel-utils` now throws at
  configuration time when an OTLP collector header or bearer token contains
  control characters (previously silently accepted), adds the
  `telemetry.sdk.*` resource attributes, and makes `forceFlush` a no-op after
  `shutdown()`. `otel-utils-fastify` matches the `rootApiPath` boundary against
  the percent-decoded path, so encoded targets under `/api` are traced, and
  throws with a non-4xx status are logged at error level with a stack.
- No configuration, API or sync-logic change; no custom metric added.

### Upgrade notes (0.20.0)

- **Documentation only.** README and AGENTS refreshed to the current release:
  the `/api/status` example version, upgrade notes for 0.16.0–0.18.0, and the
  dependency-audit expectation (0 known advisories). No configuration, API or
  runtime behaviour changed; no custom metric added.

### Upgrade notes (0.19.0)

- **Per-namespace source allow-list (opt-in).** Namespaces may set
  `secrets.cloudsync.devopsplaybook.io/allowed-sources` to restrict which
  providers the controller may use for them. Namespaces without the annotation
  behave exactly as before. `allowed-sources` is now a **reserved** annotation
  name and is never treated as a provider. See
  [Per-namespace source allow-list](#per-namespace-source-allow-list).
- **Alibaba KMS availability is region-only.** The static access key pair is
  now optional: when it is absent (or incomplete) the source authenticates
  through the Alibaba SDK default credential chain (env/STS, ECS RAM role,
  RRSA/OIDC, credentials URI). A namespace annotated for `alibaba-kms` with a
  region but unresolvable credentials now fails at fetch time instead of being
  pre-skipped. The static-key path (optionally with the new
  `ALIBABA_KMS_SECURITY_TOKEN`) keeps working unchanged; an incomplete pair
  logs a warning and falls back to the default chain.
- **No custom metric added.** The allow-list and credential changes surface only
  through logs, the existing result fields (`disallowedProviders`) and span
  attributes.

### Upgrade notes (0.18.0)

- **One immutable config snapshot per cycle.** A hot reload can no longer swap
  the restic repository/credentials, limits or concurrency under a running
  sync cycle; the new values apply uniformly on the next cycle (a manual
  `POST /api/sync` is a cycle too).
- **Result counts split.** `lastResult.secrets` now counts only scheduled
  `(provider, secret)` pairs and remains the `succeededSecrets` denominator;
  new `requestedSecrets` (every pair referenced by annotations) and
  `skippedSecrets` (requested but never scheduled) were added. Job exit codes
  and the API outcome now use `requestedSecrets`. Consumers that read `secrets`
  as "requested" should switch to `requestedSecrets`.
- **Reliability fixes.** A cycle deadline that fires during namespace listing is
  reported once; the 409 re-read/update fallback is reused when a 404 recreate
  loses the create race; provider retry backoff is abortable and its timer is
  unref'd. No custom metric added.

### Upgrade notes (0.17.0)

- **Lower Kubernetes API load (behaviour unchanged).** The controller takes one
  paginated, metadata-only cluster-wide LIST per cycle to seed the
  ownership/change check and skips the per-Secret GET for already-managed
  Secrets; unknown, foreign and legacy names are still read individually and
  are never overwritten. Orphan deletion uses bounded concurrency. No custom
  metric added.

### Upgrade notes (0.16.1)

- **Dependency and image refresh.** Direct npm dependencies moved to their
  latest minor/patch versions (no majors), the `glob`/`minimatch` overrides
  were bumped, and the `restic` CLI image moved to `restic/restic:0.20.0`
  (re-pinned by digest; `snapshots --json` / `dump` behaviour unchanged). No
  configuration or API changes.

### Upgrade notes (0.16.0)

- **CI workflow pin refreshed.** The pinned `common-utils` PR-verify and
  merge-build reusable workflows were advanced to the layer-cache commit.
  CI-only; no runtime change.

### Upgrade notes (0.15.0)

- **Job mode handles signals.** `SIGTERM`/`SIGINT` handlers are installed before
  the single run, so an eviction during a job drains the in-flight cycle for up
  to `SHUTDOWN_GRACE_PERIOD_SECONDS`, flushes telemetry and exits `143`
  (`SIGTERM`) or `130` (`SIGINT`). A completed run keeps the `0`/`1` exit-code
  policy; job manifests that treated any non-zero exit as success must be
  reviewed.
- **Logs correlate with traces.** Work under a span runs in that span's context,
  so log records emitted during a cycle carry the active `traceId`/`spanId`.
  Spans are still parented by argument. No custom metric was added.
- **Provider payload behavior is documented and tested, not changed.** AWS still
  stores non-JSON text under `value`, Alibaba and Restic still require a JSON
  object; see the provider payload matrix above.
- **The Alibaba SDK typings are no longer hand-declared.** `declarations.d.ts`
  was removed and the build uses the types shipped by the SDK packages, so an
  incompatible SDK upgrade fails the build.
- **Supply chain pinned.** The node base image and `restic` 0.20.0 image are
  pinned by digest (restic comes from the official image instead of an apk
  package), and the reusable workflows plus `actions/checkout` are pinned to
  commit SHAs. Dependabot opens weekly update PRs for npm, Docker and GitHub
  Actions; see [Supply chain pinning](#supply-chain-pinning).
- **Dev dependency advisories reduced.** npm `overrides` for `glob`/`minimatch`
  dropped `npm audit` from 19 advisories (1 low, 18 moderate) to 5 low, all the
  dev-only `deepmerge@4.3.1` advisory (since withdrawn, so the full audit now
  reports 0). `npm audit --omit=dev` stays clean and is the blocking CI gate.

### Upgrade notes (0.14.0)

- **`API_HOST` defaults to `127.0.0.1`** (class default and `config.json`).
  Deployments that relied on pod-IP probes, a Service or remote manual sync must
  either set `API_HOST=0.0.0.0` with `API_AUTH_TOKEN` and a NetworkPolicy, or
  keep loopback and switch to `exec`/Docker healthcheck probes.
- **A non-loopback bind without a token now fails startup** (exit `1`) by
  design. Job mode is unaffected because it never starts the API.
- **`POST /api/sync` requires a bearer token when `API_AUTH_TOKEN` is set** and
  is rate-limited to one accepted trigger per
  `API_SYNC_MIN_INTERVAL_SECONDS` (default `10`); tune or disable it with `0`.
- **Annotations above `SYNC_MAX_SECRETS_PER_ANNOTATION`** (default `100`) now
  fail that annotation with a clear error and mark the run partial.
- **`RESTIC_OPTIONS` is no longer printed** in the configuration dump.
- **`.env`, `.env.*` and `*.env` files are now ignored** by git and Docker; keep
  real deployment secrets in Kubernetes Secrets, not repository files.

### Container image and security hardening

The `Dockerfile` builds in four stages: a builder compiles TypeScript, a
dedicated stage installs production dependencies only (`npm ci --omit=dev`), a
`restic` stage provides the CLI from the official `restic/restic:0.20.0` image,
and the runtime image copies those `node_modules`, `dist` and the `restic`
binary. Every `node:26-alpine` stage is pinned by digest, so the base OS and
Node version only change when the digest is bumped. The image contains no
devDependencies (no Jest/TypeScript/SWC) and runs as the unprivileged `node`
user (uid/gid 1000), with `/opt/app` owned by it.

The image defines a Docker `HEALTHCHECK` that calls `GET /api/status` on
`127.0.0.1:${API_PORT:-8080}`, so an unreachable or `503 degraded` API reports
the container as unhealthy. It is skipped when `JOB_MODE` is `true`/`1` (job
mode does not listen and exits). Kubernetes ignores image healthchecks; the
probes documented above remain the Kubernetes health gate. If the API port is
changed via `config.json` instead of the `API_PORT` environment variable, the
healthcheck keeps probing the default port: set `API_PORT` as an environment
variable or override the healthcheck.

Recommended pod and container `securityContext` (documentation only — adapt it
to your own manifests):

```yaml
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
  containers:
    - name: kubernetes-secrets-cloud-sync
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities:
          drop: ["ALL"]
      volumeMounts:
        - name: tmp
          mountPath: /tmp
      env:
        # restic needs a writable cache when the root filesystem is read-only.
        - name: RESTIC_CACHE_DIR
          value: /tmp/restic-cache
  volumes:
    - name: tmp
      emptyDir: {}
```

With `readOnlyRootFilesystem: true` the `/tmp` `emptyDir` is required: restic
writes its cache there, and the controller itself does not write to disk. The
mounted `config.json` must be readable by uid/gid 1000 (mode `644` is fine).

### Supply chain pinning

The Docker base image and the restic image are pinned to multi-arch digests,
and the reusable workflows plus `actions/checkout` are pinned to commit SHAs.
Dependabot (`.github/dependabot.yml`) opens weekly pull requests for npm,
Docker and GitHub Actions. If Dependabot cannot update a cross-repository
reusable workflow (it may not follow branch-ref comments), refresh the pins
manually:

```bash
# node:26-alpine digest
token=$(curl -s 'https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull' | sed -E 's/.*"token":"([^"]+)".*/\1/')
curl -sI -H "Authorization: Bearer $token" \
  -H 'Accept: application/vnd.oci.image.index.v1+json' \
  https://registry-1.docker.io/v2/library/node/manifests/26-alpine | grep -i docker-content-digest

# restic/restic:0.20.0 digest (same pattern, repository:restic/restic:pull)
# common-utils main commit used by the reusable workflows
git ls-remote https://github.com/devopsplaybook-io/common-utils.git refs/heads/main
```

### Dependency security

`npm audit --omit=dev` is the blocking CI gate and reports no vulnerabilities.
The full audit (including devDependencies) also reports **0 known advisories**:
the former low `deepmerge@4.3.1` advisory (GHSA-gcqx-w48m-w2h4) pulled in by the
Jest coverage toolchain has been withdrawn. Keep the exact `glob`/`minimatch`
overrides in `package.json` when regenerating the lockfile — they keep the rest
of the Jest/SWC chain clean — and re-fix anything new the audit reports rather
than documenting it.

## Development

```bash
npm install
npm run dev
```

## Build

```bash
npm run build
```
