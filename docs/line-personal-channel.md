# Personal LINE channel (`line_personal`)

A workspace can attach a **personal LINE account** the way LINE's own desktop
client does: scan a QR with the phone, and the account becomes one more inbox
in WATeamInbox. This is not the official LINE Messaging API (that is the
separate, unbuilt `line_messaging` provider).

## Is this a supported product channel?

No, on purpose:

- LINE's terms do not allow third-party clients or inboxes on this protocol.
  Accounts can be flagged, sessions ended, and the protocol changed without
  notice. The provider is therefore **off by default** and only reachable on a
  server started with `LINE_PERSONAL_ENABLED=true` **and** a workspace flagged
  for `line_personal` in `channel_spine_workspace_flags`.
- It signs in as a secondary device of a personal account. Using LINE on the
  same account elsewhere may end the session; the account is then
  `status: error`, `provider_status: signed_out`, and only a new QR scan
  brings it back.

Enable it for an isolated test tenant with the operator script:

```sh
bun run apps/api/src/scripts/set-channel-spine-flags.ts \
  --company <uuid> --dual-write --reads --authority neutral \
  --providers line_personal
```

## What v1 does

| Capability | State |
| --- | --- |
| QR login with PIN step | implemented |
| Session survives a restart without a scan | implemented |
| 1:1 text, both directions | implemented |
| Group text, both directions | implemented |
| Images, both directions | implemented |
| Initial history | last 50 messages per chat, up to 25 chats |
| Older history | on demand, one page per request, from the chat's scroll-up |
| Read receipts, typing, reactions, edit, delete | not implemented (`unsupported`) |

## Limits worth knowing

- **One personal LINE account per workspace** in v1. A second connect attempt
  while one is connecting or connected is refused, because a second session for
  the same phone's LINE login is how an account gets flagged.
- The account keeps its connection slot while it is `connecting`, so a QR that
  is never scanned still occupies one until it is removed.

## How it runs

- **One live session per account, across replicas.** A personal LINE account
  can only be signed in once, but the API runs more than one replica. Each
  account is claimed with a lease in `<tenant>.line_session_leases`
  (migration 119); a replica renews every 30 s and stops listening the moment
  it loses the lease. A send that lands on a replica without the session
  answers `line_session_not_ready` as a **transient** failure, so the outbound
  queue retries instead of failing the message.
- **Credentials.** The session's auth token, refresh token, sequence counter
  and Letter Sealing keys are separate AES-GCM credentials under
  `line_personal:<key>` in `channel_account_credentials`. Nothing is stored in
  plaintext and no migration is needed for the new kinds.
- **Events.** There is no webhook: the session normalizes each message into the
  same `NormalizedChannelEvent` the other adapters produce and applies it
  through `applyNormalizedChannelEvent`, so dedupe, suppression, fanout and the
  inbox all work unchanged. Live messages arrive as `line:message:<id>`;
  imported ones as `line:history:<id>:<digest>`, because the same message can
  arrive both ways with a slightly different payload and a reused event id with
  a different payload is quarantined.
- **Imported history is not news.** Backfilled messages carry
  `payload.historySync`, and the event processor stores them without touching
  unread counts, opening cases or sending push.
- **Login prompts are stored on the account row** (`provider_metadata.lineLogin`)
  because the QR is issued to the process holding the connection while the
  browser may ask a different replica: `GET /channel-accounts/:id/line-login`
  answers from the row, and `POST /channel-accounts/:id/line-login/restart`
  issues a fresh code.
- **Media.** Inbound images are downloaded live and stored through the normal
  media pipeline, so authorization, quota and cleanup apply unchanged. Media
  of imported history is not downloaded — storing the key material needed to
  fetch it later would put Letter Sealing keys in a table the inbox can read.
- **Outbound images** are uploaded over LINE's E2EE object path for 1:1 and
  group chats; a room (`r…` mid) takes the plain object path, which has never
  been exercised.

## What is still unverified

Nothing here has been run against a live LINE account since the evaluation, by
instruction. Unverified behaviours, in order of risk:

1. Images in either direction (code path implemented, never exercised).
2. Sending in a Letter Sealing *group* (1:1 sealed sends were accepted during
   the evaluation; group sends were only tested unsealed).
3. Reconnect after a dropped connection, and conflict with LINE Desktop signed
   in on the same account.
4. The exact delivered-time anchor for older history when the oldest stored
   message is one of our own sends (it falls back to the stored occurrence
   time; duplicates are absorbed by message identity dedupe).
