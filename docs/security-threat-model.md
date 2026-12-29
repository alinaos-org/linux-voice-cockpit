# Security threat model

Status: security baseline for future desktop and phone implementation  
Updated: 2026-12-28  
Scope: microphone access, local control, OpenClaw session control, file transfer, local
secrets, and remote access over Tailscale

## Decision and release gate

Linux Voice Cockpit is a local user service. It keeps durable credentials and authority in
the service, gives renderers only task-specific short-lived material, and exposes a remote
API only through private Tailscale HTTPS plus a separately paired device credential.

The current Node canary is **not** the remote service described here. It has an
environment-supplied Gateway token and unauthenticated loopback TCP endpoints. Loopback and
same-origin checks are useful prototype containment, but they do not authenticate the Unix
user or protect against another local process. Keep the canary on `127.0.0.1`; do not use
`COCKPIT_HOST` to bind it to a LAN, tailnet address, or wildcard address. Pairing, remote
access, and file transfer remain disabled until their controls below are implemented and
tested.

This document is normative: **must**, **must not**, and fixed limits are implementation
requirements. A future change that weakens one requires a new security review and an
explicitly recorded decision.

## Security objectives and non-goals

The system must:

- require an intentional, visible act before microphone capture, pairing, session routing,
  file attachment, or a consequential agent action;
- keep Gateway, provider, refresh, and credential-store secrets out of browsers, PWAs,
  QR payloads, project files, state projections, diagnostics, and logs;
- bind each voice/tool request to one visible OpenClaw project and `sessionKey` and fail
  closed on an absent, stale, or ambiguous route;
- authenticate and authorize every remote read, control, transcript, audio, and file
  operation independently of tailnet membership;
- contain untrusted audio, transcript text, model output, and transferred files as data,
  never as authority or executable instructions; and
- make revocation effective for new requests and active streams without restarting the
  machine.

The service cannot protect secrets from root, a compromised kernel, or arbitrary code
already running as the same desktop user. Full-disk encryption and operating-system update
policy are outside this project. OpenClaw and the selected Realtime provider necessarily see
the data deliberately sent to them; the cockpit must make that route visible but cannot
control their downstream retention.

## Assets and data classes

| Asset | Required property | Where it may exist |
| --- | --- | --- |
| Gateway device credential; pairing refresh credentials; token-hash pepper | Secret and revocable | Cockpit service memory and an unlocked OS credential store only |
| Provider API/OAuth credentials | Secret and gateway-owned | OpenClaw only; the cockpit must use the supported Gateway API, never OpenClaw's persisted stores |
| Ephemeral Realtime client secret and SDP | Secret while live; short-lived | Service and the one admitted renderer in memory; never persisted |
| Microphone and assistant audio | Confidential; capture must be visible | Active media path and bounded in-memory buffers only by default |
| Transcript, session route, run/tool state, confirmations | Confidential and integrity-sensitive | Active UI/service state; explicit task receipt where enabled |
| Uploaded inputs and returned artifacts | Confidential, untrusted, task-scoped | Private managed storage described below |
| Device inventory and security receipts | Integrity-sensitive; minimally identifying | Private application state; not general logs |
| Redacted status and operational logs | Low sensitivity after projection/redaction | `0600` runtime state and bounded system journal |

## Actors and assumptions

- **Matt on an unlocked trusted surface** may pair/revoke devices, choose a route, grant
  file access, and confirm an exact consequential action.
- **The cockpit service** is the policy enforcement point and credential owner. Renderers,
  Quickshell, and the PWA are less trusted clients.
- **OpenClaw** is trusted for agent identity, sessions, policy, tools, and provider
  credential lifecycle. The cockpit does not duplicate those responsibilities.
- **A paired phone** is trusted only for its recorded scopes and only while its individual
  credential is valid. Pairing one phone grants no authority to another device on the same
  tailnet.
- **Tailscale** supplies encrypted routing and tailnet device admission, not application
  authentication or authorization.
- **The Realtime provider** is trusted to process intentionally routed audio and events, but
  provider/model output is untrusted input to the authorization plane.
- **Attackers** include a malicious website, an unpaired or compromised tailnet device, a
  local process, a stolen paired phone, a network peer, and malicious content in speech,
  transcripts, model events, filenames, or files.

## Trust boundaries and data flow

```text
 less-trusted renderer                 trusted user service        external authority

 desktop UI / browser -- local IPC --> cockpit service -- API --> OpenClaw Gateway
         |                   ^                |                         |
         | ephemeral secret |                |                         | provider auth
         +------------- WebRTC media/events --------------------> Realtime provider

 phone PWA -- Tailscale HTTPS -- paired remote API --+
                                                     |
 private file quarantine <---- validated streams ----+
```

The boundaries are:

1. **Renderer to service.** Production desktop IPC must use a user-owned Unix socket in
   `$XDG_RUNTIME_DIR`, directory mode `0700`, socket mode `0600`, and peer-credential UID
   checks. A renderer receives no durable service, Gateway, or provider credential. The
   canary's loopback HTTP/WebSocket transport is a development exception, not the production
   IPC design.
2. **Service to OpenClaw.** Use only supported Gateway methods. The selected project,
   session, and allowed operation are server-side values, not trusted from model text or a
   display label.
3. **Renderer to provider.** The renderer receives one Gateway-minted Realtime secret for
   one session. It is cleared with SDP and media state when the peer closes or its deadline
   passes.
4. **Phone to service.** Tailscale HTTPS protects transport. Per-device cockpit
   authentication, exact Origin/Host validation, authorization scopes, request size limits,
   and rate limits still apply.
5. **File bytes to managed storage/agent.** Bytes remain quarantined until streaming
   validation succeeds and the user explicitly attaches the resulting file ID to one task.
6. **Untrusted content to authority.** Speech, transcript text, model output, files, and
   metadata can propose an action but cannot select a new route, grant a scope, pair a
   device, or satisfy a confirmation.

The redacted state projection is a one-way public contract. Session keys, run IDs, device
identifiers, private hostnames, setup URLs, SDP, transcript/audio content, filenames, and
credentials are not projection fields.

## Authentication, pairing, and rotation

### Local clients

The production service authenticates local clients using the Unix-socket peer UID. Each
client type has a server-side method allowlist: the desktop cockpit may use the full local UI
API; the Agentic Desktop adapter is limited to sanitized state plus start, stop, mute, and
focus; the audio avatar is read-only and receives assistant audio only. Possession of a
socket connection does not bypass exact-action confirmation.

### Remote pairing flow

Pairing is off by default and is available only from an unlocked local cockpit UI:

1. The user selects **Pair a device**. The service creates a cryptographically random
   256-bit, single-use pairing nonce with a two-minute expiry and records the intended
   initial scopes. Only one outstanding nonce is allowed.
2. The local UI shows a QR payload containing the private Tailscale HTTPS origin, a cockpit
   instance identifier/fingerprint, and the nonce. It contains no Gateway, provider,
   refresh, or signing secret. The payload is not written to logs or clipboard by default.
3. The phone connects over the exact Tailscale HTTPS origin, verifies TLS, presents the
   nonce, and displays the same six-digit comparison code as the local UI. The local user
   approves the named device and scopes before the nonce expires. Scanning alone does not
   pair a device.
4. The service consumes the nonce atomically and issues that device a random 256-bit
   rotating refresh credential plus a ten-minute opaque access token. The service retains
   only a keyed hash of each credential. The phone stores the refresh credential in its
   platform credential store; browser storage such as `localStorage`, IndexedDB, cookies
   readable by scripts, exported setup JSON, and backups are not acceptable durable stores.
5. Every request presents the access token over HTTPS. The service checks device status,
   expiry, scope, exact audience/instance, and CSRF/Origin rules before parsing a body or
   opening a stream.

If the chosen PWA platform cannot provide a non-exportable or OS-protected credential, it
does not meet this contract; use a native wrapper or require re-pairing for each browser
session rather than weakening storage.

### Token scope, rotation, and revocation

- Default phone scopes are `state:read`, `voice:use`, and `session:control`. The user must
  separately enable `files:transfer`; pairing can never grant credential administration,
  arbitrary Gateway RPC, shell, or filesystem access.
- Access tokens expire after ten minutes and are memory-only on both ends. Refresh
  credentials expire after 30 days idle or 90 days absolute, whichever comes first.
- A refresh operation rotates the refresh credential on every successful use. The old value
  is invalidated in the same transaction before the replacement is returned. Reuse of an
  invalidated value is treated as replay and revokes the entire device credential family.
- The service also forces rotation after a scope change, credential-store migration,
  suspected disclosure, or security-relevant upgrade. It never extends the 90-day absolute
  deadline silently.
- Revoking a device invalidates its refresh family and all access tokens, closes its active
  WebSockets/media/control streams, cancels incomplete transfers, and records a content-free
  security receipt. `last seen` is updated only after successful authentication.
- The device inventory shows a user-chosen name, scopes, paired/last-seen times, and status.
  It never displays token material. Losing the only device requires local re-pairing; there
  is no recovery token.
- Authentication endpoints are rate-limited per instance and peer; five failed attempts in
  ten minutes suspend pairing/authentication for that peer without locking out local revoke.
  Error responses do not distinguish unknown, expired, or revoked credentials.

One-time confirmations are separate from authentication. A confirmation binds the
canonical action, exact destination, route/session, arguments digest, requesting device,
and a maximum 60-second expiry; it is consumed once. A generic spoken or clicked “yes” must
not authorize a changed or later action. A locked desktop routes the card to an explicitly
paired, unlocked phone or fails closed.

## Local secret storage and fallback policy

The production service uses the freedesktop Secret Service API, backed by GNOME Keyring,
KWallet when it provides a compatible Secret Service collection, or another compatible
user credential service. Entries include the cockpit's Gateway device credential, remote
credential-hash pepper, and other cockpit-owned long-lived keys. Provider OAuth/API secrets
remain owned by OpenClaw and are requested through its runtime API, never copied from its
SQLite/JSON files.

Credential-store rules:

- Create entries in a cockpit-specific collection/schema. Labels and searchable attributes
  contain only nonsensitive instance/purpose identifiers, never tokens, account names,
  private hosts, session keys, or transcript text.
- Read secrets only into service memory, zero or release buffers after use where the runtime
  permits, and never send a secret to a renderer. Deleting/revoking a device deletes its
  durable secret record and invalidates derived in-memory state.
- If Secret Service/KWallet is absent, locked, times out, or returns an ambiguous result,
  start in **locked mode**: sanitized status and local recovery UI remain available, while
  Gateway connection, pairing, remote access, microphone session creation, and token refresh
  fail closed. Unlock/retry is an explicit user action.
- There is no automatic fallback to environment variables, command-line arguments,
  plaintext config, project files, browser storage, or logs. The current canary's
  `OPENCLAW_GATEWAY_TOKEN` is a development-only exception and must not be carried into the
  packaged service.
- A headless installation may explicitly use a systemd encrypted credential supplied to the
  service as a runtime credential. The service must read it from the credential file, not an
  environment value; it must not copy it into application storage. An unencrypted systemd
  credential is not a fallback.
- Migration/import shows the destination store and deletes no source until a read-back test
  succeeds. On failure it preserves the old source, erases any partial new entry, and leaves
  secret-dependent features disabled.

## Tailscale exposure policy

Remote access defaults to **off**. Enabling it requires the local UI to show the exact
private origin and current tailnet policy, after which:

- the application continues listening on loopback and is published only by Tailscale Serve
  over tailnet HTTPS; it must not bind `0.0.0.0`, a LAN interface, or `tailscale0` directly;
- Tailscale Funnel, public DNS, public tunnels, port-forwarding, and HTTP are prohibited.
  Public exposure is a separate future feature requiring a new threat model, not an advanced
  toggle hidden in this one;
- a tailnet ACL/grant limits the origin to Matt's selected user/devices where available.
  This is defense in depth: app pairing remains mandatory;
- the remote listener exposes only versioned PWA assets and the scoped remote API. Local IPC,
  debug, metrics, credential administration, arbitrary files, and raw Gateway proxy methods
  are never routed;
- requests require the configured HTTPS scheme, exact allowlisted MagicDNS Host and Origin,
  no untrusted forwarding headers, an authenticated device, and an allowed method/content
  type. WebSocket upgrades repeat the same checks;
- responses use no-store caching, a restrictive CSP, no referrers, no framing, MIME
  nosniffing, and no third-party scripts/analytics. Service workers must not cache API,
  transcript, audio, token, pairing, or file responses; and
- disabling remote access removes the Serve mapping and closes remote streams. The service
  verifies the endpoint is no longer reachable from a separate tailnet device before the UI
  reports it disabled.

Tailnet membership alone grants no transcript visibility, microphone control, session
control, or file access. A Tailscale outage or identity mismatch disables remote access and
does not fall back to LAN or public networking.

## File transfer and storage policy

File transfer is off until enabled for a paired device. Initial limits are deliberately
small and may be reduced, never raised silently:

| Limit | Default |
| --- | ---: |
| One file, uploaded input or returned artifact | 25 MiB |
| Files associated with one task | 20 |
| Total bytes associated with one task | 100 MiB |
| Total managed transfer storage | 1 GiB |
| Simultaneous transfers per device | 2 |
| Incomplete transfer lifetime | 15 minutes |

The server rejects missing/invalid declared length, a declaration above quota, chunked bytes
past the declaration, more than 25 MiB actually received, slow/stalled bodies, and quota
races. It streams to a same-filesystem staging file while computing SHA-256, then compares
the declared digest using a constant-time operation. A mismatch deletes the staging file and
creates no file record.

Validation and path rules:

- A server-generated opaque ID selects storage. The submitted filename is bounded UTF-8
  display metadata only: strip controls, separators, bidi overrides, leading/trailing dots
  and whitespace; never concatenate it into a path or shell command.
- Accept only regular-file bytes whose detected type matches an initial allowlist:
  plain text, Markdown, JSON, PDF, PNG, JPEG, WebP, WAV, and M4A. Validate structure, not
  only extension or client MIME. Archives, disk images, executables, device nodes, FIFOs,
  symlinks, hard links, and unknown/polyglot types are rejected. No archive is extracted.
- Store inbound quarantine and returned artifacts in separate service-owned directories
  below `$XDG_DATA_HOME/linux-voice-cockpit/transfers`, directory mode `0700`, file mode
  `0600`. Use exclusive creation, no-follow opens, regular-file checks, atomic rename, and
  task/instance IDs validated against a fixed grammar.
- Successful validation changes a file from `staging` to `quarantined`; it does not attach,
  render, parse with a shell handler, upload to a provider, or execute it. The user must
  explicitly attach its ID to one visible project/session/task. Agents receive it as
  untrusted content with no executable bit and no authority conveyed by its text.
- Returned artifacts are copied from an allowlisted task output root after no-follow,
  ownership, regular-file, size, and digest checks. An agent-supplied path or URL is never
  returned directly.
- Cancellation, disconnect, failed validation, and a 15-minute incomplete-transfer timeout
  remove partial bytes. Deletion removes metadata and content; failures are surfaced and
  retried rather than reported as success.

Validated files expire seven days after their task closes, but only after the user has
acknowledged the file or its result. The UI warns at least 24 hours before deletion.
Unacknowledged files are never silently evicted: reaching quota blocks new transfers and
asks the user to review/delete them. Revoking a phone cancels its partial transfers but does
not silently delete completed task files. Storage is local and relies on the host's disk
encryption for encryption at rest.

## Microphone, sessions, and consequential actions

- Capture begins only after a trusted visible control and platform permission. The UI always
  shows capture state and offers mute/stop. Stop, renderer loss, token revocation, lock, or
  timeout closes tracks, peers, data channels, ephemeral secrets, and audio buffers.
- A remote device may start capture only on itself. It cannot silently activate the Linux
  machine's microphone. Local adapters may request start only through their narrow IPC
  capability; the cockpit/browser remains the media owner.
- The exact project, agent/lane, session, model/provider route, and authority are visible
  before capture. Spoken or model-proposed route changes that alter project, billing lane,
  or authority require explicit confirmation.
- Session and tool identifiers come from validated server state. Client/model identifiers
  are correlation claims only. Unknown, completed, stale, or cross-session events are
  rejected, not reassigned.
- Audio, transcripts, model output, and files are prompt-injection surfaces. They may request
  supported actions but cannot call Gateway methods directly. The server method/scope
  allowlist and OpenClaw policy apply after model interpretation.
- Outbound messages, publication, computer/node control, destructive operations, credential
  changes, purchases, and other consequential actions require the one-time exact-action
  confirmation described above. Deny, expiry, lock, disconnect, or mismatch fails closed.

## Logging, diagnostics, and receipts

Production logging is structured and allowlist-based. Default fields are event code,
success/failure class, monotonic duration, coarse byte/count bucket, component version, and
random correlation ID. Logs must not contain:

- Authorization/Cookie headers, access/refresh/pairing/Gateway/provider secrets, hashes,
  QR/setup payloads, SDP, request/response bodies, query strings, or credential-store values;
- microphone/assistant audio, transcripts, prompts, model/tool output, file bytes, submitted
  filenames, or provider error bodies;
- session keys, run/tool IDs from another system, private/tailnet hostnames or IP addresses,
  account/device names, exact file paths, or clipboard contents.

Errors cross trust boundaries as stable codes plus safe user text, never raw exception or
provider bodies. A centralized redactor runs before every sink as defense in depth and tests
include seeded canary secrets. Debug level may add state-machine transitions and safe counts;
it does **not** relax the content rules.

Optional transcript/audio capture is a separate, visibly armed diagnostic feature with an
explicit destination, maximum duration, and deletion control. It is never written to the
system journal and is off after restart. Crash reports, metrics, screenshots, and support
bundles use the same exclusions.

Device inventory and security receipts are private application data, not ordinary logs.
Receipts record an opaque device ID, action class/digest, result, and time so pairing,
revocation, scope changes, transfer deletion, and confirmations can be audited without
storing the sensitive content itself.

## Abuse cases and required controls

| Abuse case | Required prevention/detection | Residual response |
| --- | --- | --- |
| QR is photographed or pairing request replayed | Two-minute single-use nonce, TLS, comparison code, local approval, one outstanding request | Expire without a device; record safe failed-pair receipt |
| Paired token is stolen or old refresh value replayed | OS-protected per-device secret, short access lifetime, rotate-on-use refresh, keyed server hashes | Revoke credential family and active streams; require local re-pair |
| Compromised tailnet device calls the API | Private HTTPS plus app credential, exact Host/Origin, scopes, rate limits | Deny indistinguishably; user can inspect/revoke inventory |
| Service is accidentally made public | Remote off, loopback + Tailscale Serve only, Funnel/public bind prohibited | Fail startup/health check and show remote unavailable |
| Website drives local or remote controls | Unix peer credentials locally; exact Origin and no ambient cookie auth remotely | Reject before body parsing; no CORS wildcard |
| Local process reads loopback state/audio | Production Unix socket `0600` and per-client allowlists | Same-UID compromise remains a stated non-goal |
| Speech/file/model output injects tool instructions | Treat content as data; server/OpenClaw allowlists; exact route and confirmation | Deny or require a fresh bound confirmation |
| Confirmation is replayed or action changes after approval | Canonical action digest, route/device binding, 60-second one-use record | Reject mismatch/expiry and present a new card |
| Event is applied to the wrong OpenClaw session | Server-owned correlation and visible route; reject unknown/stale IDs | Stop affected run and surface a route error |
| Malicious filename escapes storage | Opaque storage IDs, metadata-only name, no-follow/exclusive regular files | Delete staging bytes and record validation code |
| Oversized, polyglot, archive, or slow upload exhausts resources | Streaming byte/type/digest validation, fixed quotas, concurrency/deadline limits, no extraction | Abort/delete partial; temporary per-device throttle |
| Secret or transcript reaches diagnostics | Allowlist logs, centralized redaction, seeded-secret tests, no content debug mode | Disable export, rotate leaked credential, delete bounded artifact where possible |
| Phone is lost while a stream is active | Per-device inventory and immediate revoke closes streams/tokens | Local revoke and re-pair replacement; no recovery token |
| Credential store is locked/unavailable | Locked mode with no plaintext/env fallback | User unlocks/retries or configures explicit encrypted systemd credential |

## Verification gates

Remote/file work is not complete until automated tests prove:

1. nonce expiry/single use, comparison approval, per-device scope denial, access expiry,
   refresh rotation/replay revocation, and active-stream closure on revoke;
2. locked/missing Secret Service and KWallet-compatible backends fail closed without creating
   plaintext files or leaking secret values to process arguments, environment-derived
   diagnostics, renderers, or logs;
3. the default install has no remote listener/mapping; the enabled endpoint is private
   Tailscale HTTPS only, rejects unpaired tailnet clients and wrong Host/Origin, and is
   unreachable after disable;
4. file boundary, quota-race, slow-body, digest/type mismatch, traversal/bidi name,
   symlink/hard-link, cancellation, expiry, acknowledgement, and deletion-failure cases;
5. seeded secrets, transcript/audio samples, filenames, private hosts, and provider error
   bodies are absent from logs, state projections, crash output, screenshots, and support
   bundles; and
6. microphone stop/lock/disconnect and session/confirmation mismatch paths release media and
   ephemeral credentials and perform no action.

The existing `npm run check` and `npm test` suite qualifies the current typed loopback
prototype only. It does not satisfy these future remote, credential-store, or file-transfer
gates until those components and tests exist.
