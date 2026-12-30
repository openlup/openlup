# Run OpenLup on your own host

Compose a host that serves your application, connects its durable data and runs
only the background work you select. Make the selected ports, configuration and
startup checks explicit before accepting traffic.

## Select the bundle

Pass `PLATFORM_BUNDLE` explicitly in the server environment. The available
identifiers are `node-postgres`, `node-supabase` and `vercel-supabase`; an absent
selection resolves to the last of these. Resolution also falls back for an
unknown value, but readiness refuses that value. Self-host bundles require
`APP_BASE_URL`. Selected scheduling requires `CRON_SECRET`, and Node scheduling
also requires `DATABASE_URL` for its cluster lock. Missing capability settings
are reported together as `OPENLUP_E_ENV_MISSING`. An unknown `PLATFORM_BLOB`
also refuses admission.

## Compose the host

Use `createBundleComposer` and `createNodeHost` from
`@openlup/platform/composition`. Supply the HTTP runtime, data, migration and
other ports your selected bundle needs. The host's `createHttpRuntime` dependency
receives the composed ports, declared scheduler jobs and a static asset reader;
your application supplies its routes, dispatcher and security policy.

The composer supplies a default blob binder. HTTP, scheduler, data, migrations,
analytics and transactional slots remain null until you supply their binders;
`createDataBindings` builds a data binder around your database client factory.
Pass the environment explicitly. Also supply the BFF not-found response,
preflight/per-request hooks, request-reference policy, health payload, exact or
rule-based entrypoints, job declarations and direct bindings, and any host
admission check. Ledger adapters need your release correlation and failure
messages; a custom migration source needs its catalogue, lock and inventory
projection. These values belong to your application.

Call the returned host's `serveNode` with its runtime `env`. It checks bundle
readiness and requires an HTTP port. For a listening PostgreSQL bundle with a
migration port, it awaits migration replay before host admission, HTTP runtime
construction and serving. A readiness or admission failure stops startup. Bind
the [database connections](connect-postgresql.md) for their respective work.

For the native starter, provision one PostgreSQL database per store and deploy
the same checkout attempt limits to every process serving that store. Apply the
[checkout attempt database forward](../../upgrade/database-migrations.md#check-application-compatibility)
before updating application files or starting the updated host.

Build your browser application separately and make its output available to the
host. `distDir` selects the static root and defaults to `dist` in the process
working directory. The supplied reader prefers `spa-fallback.html`, then
`index.html`, for client-route fallback. With `createNodeHttpRuntime` from
`@openlup/platform/http`, explicitly declare prerendered and client routes:
unknown routes and missing assets return 404, and unknown API paths never fall
through to browser HTML. `port` and `host` options select the listener address.

## Declare HTTP admission

`createNodeHttpRuntime` applies your security headers first, then handles
trailing-slash redirects, the CSP report entrypoint, exact entrypoints, the BFF
router, path entrypoints, BFF dispatch, robots content and scheduled routes.
Unknown API paths return `NOT_FOUND` before legacy redirects, fallback
entrypoints or static documents. Your host supplies authorization, content
security policy, production-host policy, robots content and deadlines.

Buffered bodies expose the original bytes as an async iterable alongside the
parsed body, so signature verification does not depend on the route name.
The CSP report handler and exact entrypoints marked `rawStream: true` keep the
live stream instead. Buffered body overflow returns `REQUEST_BODY_TOO_LARGE`;
retain explicit body and deadline policies for stream-first handlers too.
Missing static assets return 404. Only declared documents and client-route
fallbacks may serve browser HTML.

## Supply configuration and storage

Pass sensitive configuration only to the server runtime. Browser-public values
are build inputs; do not embed database credentials, signing keys or provider
secrets in browser assets. Bind identity, storage, delivery and provider ports
for each capability you use.

For filesystem object storage, the default blob binder reads `BLOB_FS_ROOT` and
`BLOB_FS_BASE_URL`; both must be set or the port stays unbound. Keep durable
objects in the selected storage boundary separately from the built browser
assets. `PLATFORM_BLOB` selects an allowed storage override for the bundle.
The [configuration catalogue](https://github.com/openlup/openlup/blob/openlup-core-v1.26.0/config/environment-variables.json)
records registered keys; each selected adapter owns its additional runtime
inputs. Do not assume one deployment's environment is a package-wide contract.

Other `bindBlobPort` selections take these server inputs:

| Capability identifier | Settings and injected dependency |
| --- | --- |
| `s3` | `BLOB_S3_BUCKET`, optional `BLOB_S3_BASE_URL`; optional custom `s3ClientFactory` |
| `supabase` | `BLOB_SUPABASE_BUCKET` and a structural `supabaseStorageClient` factory |
| `vercel-blob` | `BLOB_READ_WRITE_TOKEN` and the injected `vercelBlob` module |

Without `BLOB_S3_BASE_URL`, `bindBlobPort` derives the endpoint's path-style
address for `urlFor` and `upload`; that address identifies the object location
and is not a public read grant. Use `read`, `signedReadUrl` and
`signedUploadUrl` for private bucket access.

The default `s3` client reads `BLOB_S3_REGION`, `BLOB_S3_ENDPOINT`,
`BLOB_S3_FORCE_PATH_STYLE`, `BLOB_S3_CHECKSUMS` and the paired
`BLOB_S3_ACCESS_KEY_ID` / `BLOB_S3_SECRET_ACCESS_KEY`. A single credential
refuses with `blob_s3_credentials_incomplete`. Setting `BLOB_S3_CHECKSUMS=when_required` sets `requestChecksumCalculation` and
`responseChecksumValidation` to `WHEN_REQUIRED` for direct S3 client operations
(leaving it unset preserves the SDK default for direct operations; presigning
always uses `requestChecksumCalculation: "WHEN_REQUIRED"` so signed uploads
never embed an empty-body checksum). The default client loads
the optional `@aws-sdk/client-s3` peer on first storage use and
`@aws-sdk/s3-request-presigner` on first presign use. Install each peer only
when selecting those capabilities. Blob declarations use structural types and
need no storage SDK types.

PostgreSQL adapters require the optional `pg` runtime peer and `@types/pg`
declarations. The scheduler lock also loads its driver on first operation.
Missing selected peers generally report `OPENLUP_E_PEER_MISSING` with the
package/capability and an install instruction; broken SDKs, missing transitive
dependencies and provider failures propagate unchanged. The qualified migration
runner has its [own module-loading boundary](../../upgrade/database-migrations.md#select-the-complete-catalogue).
Blob `exists` returns false when storage confirms the key is absent. Other
failures reject with `blob_exists_unavailable` and retain the original error as
the cause. Blob `list` sorts keys after collecting all pages. Invalid
continuation is reported with `blob_list_pagination_invalid`. The Supabase
adapter passes `limit` and `offset` to the bucket's `list` and stops on a short
page. A client that ignores paging returns its first page again on the second
request; only that exact repeat (same names and folder flags, in order) ends
the folder with the first page. Any other repeat or overlap is refused with
`blob_list_pagination_invalid`.

The Vercel adapter's `listDetailed(prefix)` also collects all pages and
rejects invalid continuation. It returns entries with `pathname`, `url` and
`uploadedAt` in provider order.

To use the composer's `supabase` binding, inject `createSupabaseClient`; it
uses data-gateway settings, the service-role key and disabled session
persistence/refresh. A blank `SUPABASE_URL` falls back to `VITE_SUPABASE_URL`.
Without that client the storage port remains unbound. A custom `blob` binder
overrides the default. The Supabase blob adapter returns a plain object that
keeps `storage.from(bucket)` lazy and always exposes `read` and
`signedReadUrl`; presence-based discovery on this adapter is not a contract,
and an injected bucket lacking `download` or `createSignedUrl` rejects at call
time with `*_unavailable`. Jobs and the HTTP runtime receive the composed blob
port.

### Constrain signed S3 uploads

Pass `noOverwrite: true` to `signedUploadUrl` for atomic create-only PUT, or
`contentLengthBytes` for exactly that many bytes in one PUT. You can combine
them. Check your application's size limit before minting the grant. The API
accepts nonnegative safe integers, including zero.

On the server, set `BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS` to a comma-separated
list of `no_overwrite` and `content_length` for the constraints you verified.
Both explicit and derived base URLs use this setting, including bindings with
an injected S3 client. If you call `createS3BlobStorage` directly, pass the
same set as `verifiedSignedUploadConstraints`. The default is empty.
This setting permits callers to request those constraints per grant; it does
not add them to grants whose call omits `noOverwrite` and `contentLengthBytes`.

Before enabling a constraint, keep passing conformance evidence for the
endpoint, bucket, signer and service configuration. Confirm successful PUT
and byte-for-byte readback. For create-only, require a duplicate PUT refusal
with the original bytes intact and one winner under concurrent PUTs. For
exact length, require wrong-length and incomplete PUTs to leave no object.
Repeat qualification after changes to the deployment. Unknown constraint names
refuse S3 binding. An invalid length refuses with
`blob_signed_upload_length_invalid`. Unverified constraints or missing signing
support refuse with `blob_signed_upload_constraint_unsupported`.

For browser uploads, mint the grant on the server using the known-size
`File` or `Blob` size. Set the script-controlled grant headers and let the
browser set the signed `Content-Length` from the body.
[Fetch forbidden request headers](https://fetch.spec.whatwg.org/#forbidden-request-header).

```ts
async function putSignedFile(
  grant: { url: string; method: "PUT"; headers: Record<string, string> },
  file: File | Blob,
) {
  const headers = new Headers(grant.headers);
  headers.delete("Content-Length");
  const response = await fetch(grant.url, { method: grant.method, headers, body: file });
  if (!response.ok) throw new Error(`Upload refused (${response.status})`);
}
```

In the bucket's CORS rules, allow the application's origin, `PUT`,
`Content-Type` and, for create-only uploads, `If-None-Match`. Non-browser
clients should supply the returned headers with the exact-size body.

### Constrain signed Cloud Storage uploads

Compose the experimental `@openlup/platform/blob/gcs` entry with the
[Cloud Storage XML client settings](run-managed-sql-on-plain-postgresql.md#first-target-cloud-sql-and-cloud-storage)
for the same private bucket and HMAC pair. Use path-style addressing and
`BLOB_S3_CHECKSUMS=when_required`. Select `PLATFORM_BLOB=s3` for this binder.

```ts
import { createS3ClientFromEnv } from "@openlup/platform/blob";
import { createGcsBlobStorage } from "@openlup/platform/blob/gcs";
import { createBundleComposer } from "@openlup/platform/composition";

export function configureBlob(
  env: Record<string, string | undefined>,
  config: { bucket: string; accessKeyId: string; secretAccessKey: string },
) {
  const { bucket, ...pair } = config;
  const blob = createGcsBlobStorage(createS3ClientFromEnv(env), {
    bucket,
    signing: { algorithm: "GOOG4-HMAC-SHA256", ...pair },
    verifiedSignedUploadConstraints: new Set(["no_overwrite", "content_length_range"]),
  });
  const compose = createBundleComposer({
    blob: (capability) => capability === "s3" ? blob : null,
  });
  return { blob, compose };
}

export function issueUpload(blob: ReturnType<typeof configureBlob>["blob"], key: string) {
  return blob.signedUploadUrl(key, {
    expiresInSeconds: 120,
    contentType: "application/octet-stream",
    noOverwrite: true,
    maxBytes: 4096,
  });
}
```

Keep the typed handle in the server's grant issuer. Authorize the key and
apply quotas before minting. Minting does no storage I/O. The endpoint
enforces `x-goog-if-generation-match: 0` against live generations. A
competing PUT fails without changing the generation or bytes. Deleting the
live generation separately allows an unexpired grant to recreate it.
Treat failed PUTs as failures and keep provider error codes.

Start with GOOG4 range or AWS4 exact length. A max-only grant requires
`content_length_range`. With `content_length` verified, request
`maxBytes: 4, contentLengthBytes: 3` to sign an exact three-byte body within
the cap. Bounds are inclusive and accept zero. AWS4 range requires separate
qualification. An empty verification set permits unconstrained grants.

Before attesting, qualify the requested combinations for the endpoint,
bucket, algorithm, HMAC identity and service and client configuration.
Requalify and create a fresh factory after changes, including key rotation.
From a built checkout, supply the process-scoped `BLOB_S3_*` bucket and HMAC
inputs for a disposable private bucket with versioning and soft delete off.
The principal must be able to overwrite, read and delete test objects.

```sh
node --import tsx packages/platform/test/blob/gcs.live.ts --live --algorithm GOOG4-HMAC-SHA256 --size range
node --import tsx packages/platform/test/blob/gcs.live.ts --live --algorithm AWS4-HMAC-SHA256 --size exact
```

The opt-in runner requires `412 PreconditionFailed` and unchanged generation,
size and bytes on replay. A `403 AccessDenied` leaves the mode unqualified.

Use the [signed-file helper above](#constrain-signed-s3-uploads) with a
known-size `File` or `Blob`. Fetch supplies Host and Content-Length. Allow
the application's origin, `PUT`, `Content-Type`, and the selected
`x-goog-if-generation-match` and `x-goog-content-length-range` headers in
bucket CORS. Test preflight and a PUT from that origin. Non-browser callers
send the returned header values with the corresponding body.

## Select background work

Compose domain and custom jobs with `composeStoreJobs` and the typed builders in [Background jobs](background-jobs.md) (see all defaults and linked policies in the [Jobs catalogue](jobs-catalogue.md)), and inspect any store graph read-only with `npx openlup jobs doctor --app <module> --json`.

Supply `cron` to `serveNode` to register in-process timers. Use the deployment's
job declarations or an explicit `schedulerJobs` selection. A matching
`scheduledJobHandlers` entry runs directly; otherwise the host invokes the job's
HTTP entrypoint using its configured application base URL and cron bearer
secret. Ensure that entrypoint is mounted and reachable. Without `cron`, this
host registers no timers.

For transport-neutral jobs, pass `{ id, schedule, lease?, run }` values to
`createScheduledJobRegistry` from `@openlup/platform/scheduler`. Without contributions it returns an empty registry
and refuses duplicate IDs with `scheduled_job_duplicate:<id>`. Bind the
registry to the Node host to invoke `run` directly without an HTTP secret, or
use `createScheduledJobHttpEntry` behind the cron guard. A declared lease
requires a job-lease port: a claim held elsewhere skips work, and a refused
finish fails with `scheduled_job_finish_refused:<id>`.

The HTTP entry accepts GET and POST and reads `CRON_SECRET` (plus optional
`CRON_SECRET_PREVIOUS`) per request. Missing, blank or non-string `CRON_SECRET`
returns 503 even when `CRON_SECRET_PREVIOUS` is set; blank `CRON_SECRET_PREVIOUS`
values are ignored. A mismatched bearer returns 401. Configure
`CRON_SECRET_PREVIOUS` alongside `CRON_SECRET` for overlapping secret rotation
across `createScheduledJobHttpEntry`, `authorizeCron`, and the scheduler
adapters, then remove `CRON_SECRET_PREVIOUS` once old callers finish migrating.
For signed triggers, verify signatures in your host before calling
`runScheduledJob`, binding signatures to the request with freshness and replay
protection. `resolveInvocation` only supplies metadata after authorization.

HTTP 200 means the job completed or skipped. A summary with `failures`
still counts as completion. If a watchdog must deliver an alarm, await
delivery inside `run` and throw if the required sink is missing or delivery
fails. The entry returns 500 with `scheduled_job_failed`. Keep optional
diagnostics in `onError` or the backstop reader.

`scheduledJobsFromContribution` converts cadence schedules only when an exact
cron expression exists; other cadences throw
`scheduled_job_cadence_unsupported:<seconds>`. A callable that reports a failed
outcome fails its job. Schedules are authored in UTC. When using
`createNodeScheduler` directly, set `timezone: "UTC"`; `createNodeHost` supplies
no timezone, so configure its scheduler process to use UTC. An optional
`schedulerProfile` can project declared jobs and validate admission before
registration.

When you supply `cron`, `createNodeHost().serveNode` defaults to
`lockMode: "cluster"` on `node-cron` bundles.
Other scheduler capabilities default to `lockMode: "process"`.
A configured `DATABASE_URL` supplies the default lock.
To override it, pass a session-affine `AdvisoryLock` as `advisoryLock`.
Cluster mode refuses with `OPENLUP_E_SCHEDULER_CLUSTER_LOCK_REQUIRED`
before timer registration unless the resolved lock declares `durability: "cluster"`.
Set `lockMode: "process"` for an intentional single-instance host whose
scheduler profile permits it.
Built-in `node-cron` bundles require `DATABASE_URL` in either mode.

Direct `createNodeScheduler` calls default to `lockMode: "process"`.
Pass a custom `AdvisoryLock` to `createNodeScheduler` as `lock`.
If no lock resolves, process mode uses a no-op lock that permits concurrent callbacks.

Bundle readiness also checks required scheduler configuration and reports missing
settings as `OPENLUP_E_ENV_MISSING`. Keep each
job's durable lease and replay behavior; a timer is not evidence that work
succeeded. Wire [diagnostic retention](diagnostics-and-retention.md) explicitly
if you collect that history, and install a shutdown handler that awaits
[the host drain](shutdown.md).

## Keep provider authority at the host

Select adapters explicitly and supply their credentials, outbound-access policy,
callback verification and payload mapping on the server. Store canonical
outcomes through the selected data ports; a provider response alone does not
establish a durable platform outcome. Importing a package or constructing an
inert binding does not mount application routes or activate providers.

A new mail network adapter must
compose `createGuardedEmailTransport` from
`@openlup/platform/communications` with an explicit host admission policy;
malformed or unknown admission decisions refuse with
`email_egress_policy_invalid` before sender entry.

This self-host recipe is for evaluation and carries no installation,
upgrade or host-support guarantee. Keep migration state, background-work policy,
storage ownership and required provider capabilities explicit; stop admission
when a required dependency is missing rather than substituting business behavior.
