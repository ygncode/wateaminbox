# Meta channels: WhatsApp Business Platform, Messenger, Instagram

WATeamInbox connects to Meta's three messaging products through one provider,
`meta_cloud`, with one adapter per channel:

| Channel | What it connects | Section |
| --- | --- | --- |
| `whatsapp` | A WhatsApp Business Platform (Cloud API) phone number | [WhatsApp Business Platform](#whatsapp-business-platform-cloud-api) |

<!-- EXTENSION POINT (table): a channel replaces only its own slot line.
messenger-row-slot
instagram-row-slot
-->

This is separate from the **WhatsApp Web** connection (`whatsapp_linked_device`),
which links a phone by QR code. See
[Two ways to connect WhatsApp](#two-ways-to-connect-whatsapp).

WATeamInbox is not affiliated with Meta. You bring your own Meta app, and your
use of these APIs is governed by Meta's terms and messaging policies.

## How it fits together

Meta delivers webhooks to **one callback URL per app**, not per account. So a
deployment is configured with exactly one Meta app, and every account any
workspace connects belongs to that app:

```text
Meta ──POST /api/channel-ingress/meta──▶ API
        1. verify X-Hub-Signature-256 with the app secret (raw body)
        2. per entry: which asset is this about? (phone number ID, Page ID, ...)
        3. look the asset up in channel_external_bindings ──▶ workspace + account
        4. normalize ──▶ channel event inbox ──▶ inbox, realtime, push
```

- The signature is checked on the exact bytes received, before anything in
  the body is read.
- The payload never chooses a workspace. It names an asset; the binding
  written when an authenticated operator connected that asset is the only
  thing that maps it to a workspace. An asset is bound to at most one account
  across **all** workspaces.
- A delivery for an asset nobody here has connected (or one that is paused)
  is acknowledged with `200` and dropped. Meta retries anything else for
  hours and then disables the app's subscription, which would take every
  connected account offline.
- Events are idempotent. Meta redelivers; a message is stored once.

Accounts are connected with **credentials you paste** (IDs and an access
token). Embedded Signup and Facebook Login are not implemented.

## 1. Create and configure the Meta app

1. At <https://developers.facebook.com/apps>, create an app of type
   **Business** and attach it to your Meta Business portfolio.
2. Add the products you need (WhatsApp; others as their sections describe).
3. Under **App settings → Basic**, note the **App ID** and **App secret**.
4. Choose a **verify token**: any random string of 16 to 256 printable
   characters without spaces, for example `openssl rand -hex 24`. You will
   give the same value to this server and to Meta.

While the app is in **Development** mode it only works with people who have a
role on the app (and, for WhatsApp, with numbers added as test recipients).
Serving real customers requires **Live** mode, and the permissions listed for
each channel need Meta's App Review unless every asset belongs to the same
business that owns the app.

## 2. Configure the server

All of this is optional. With none of it set, the Meta channels are off: no
adapter is registered, the provider is listed as unavailable and the webhook
answers `404`.

| Variable | Meaning |
| --- | --- |
| `META_APP_ID` | The app's numeric ID. |
| `META_APP_SECRET` | The app secret. Verifies webhook signatures and is sent as `appsecret_proof` on Graph calls. |
| `META_WEBHOOK_VERIFY_TOKEN` | The verify token you chose. |
| `META_GRAPH_API_VERSION` | Optional pinned Graph API version (`v24.0` style). Empty uses the version this release was written against. |
| `CHANNEL_INGRESS_PUBLIC_URL` | Optional. The public HTTPS origin Meta calls back on, when that is not `APP_URL`. |

The first three must be set together. A partial or malformed configuration
stops the API at startup with a message naming the variable, rather than
running with the channels silently off.

Access tokens are stored encrypted, so the credential keyring must be
configured as well: `CHANNEL_CREDENTIAL_ENCRYPTION_KEYS` and
`CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION` (see
[channel-neutral spine operations](../operations/channel-neutral-spine.md)).

**Production Compose** (`compose.production.yml`): put the two secrets in
files and name them in `.env`; the app ID is not a secret.

```sh
install -m 600 /dev/null secrets/meta_app_secret
install -m 600 /dev/null secrets/meta_webhook_verify_token
# write the values into the files without echoing them, then in .env:
META_APP_ID=1234567890123456
META_APP_SECRET_FILE=/absolute/path/to/secrets/meta_app_secret
META_WEBHOOK_VERIFY_TOKEN_FILE=/absolute/path/to/secrets/meta_webhook_verify_token
```

**Local development**: set `META_APP_ID`, `META_APP_SECRET` and
`META_WEBHOOK_VERIFY_TOKEN` in `.env`, and point
`CHANNEL_INGRESS_PUBLIC_URL` at an HTTPS tunnel to the API. Meta will not
call `localhost`.

## 3. Point Meta's webhooks at the server

The callback URL is:

```text
https://<your public origin>/api/channel-ingress/meta
```

The connect dialog shows the exact URL for your deployment. In the Meta app
dashboard, open the product's **Webhooks / Configuration** page, enter the
callback URL and the verify token, and choose **Verify and save**. Meta calls
the URL once with a challenge; the server answers only when the token
matches. Then subscribe to the webhook fields each channel's section lists.

The edge in front of the API must pass `GET` and `POST` on that path through
unchanged, including the `X-Hub-Signature-256` header and the raw body. Meta
sends deliveries of up to 3 MB.

## 4. Enable the provider for a workspace

Like every channel-neutral provider, a workspace uses the Meta channels only
with `neutral` write authority and `meta_cloud` among its enabled providers:

```sh
bun run apps/api/src/scripts/set-channel-spine-flags.ts \
  --company <workspace uuid> --dual-write --shadow --reads \
  --authority neutral --providers whatsapp_linked_device,meta_cloud
```

`--providers` replaces the list, so name every provider the workspace should
keep. `CHANNEL_SPINE_DEFAULT_PROVIDERS` sets what new workspaces start with.
The tenant's concurrent indexes must exist
(`reconcile-channel-spine-indexes.ts --apply`).

Then **Settings → Connections → Add connection** offers the channel. A
workspace that may not use it sees the tile disabled with the reason.

## WhatsApp Business Platform (Cloud API)

### What you need from Meta

- A **WhatsApp Business Account** (WABA) with a registered phone number, in
  the business that owns the app (or shared with it).
- A **system user access token** that does not expire: in Business settings →
  Users → System users, create a system user, assign it the app and the WABA
  with full control, and generate a token for **your app** with the
  permissions `whatsapp_business_messaging` and
  `whatsapp_business_management`. The temporary token on the API Setup page
  works for a first test but expires within a day.
- The **WhatsApp Business Account ID** and the **Phone number ID**, both
  shown on the app's WhatsApp → API Setup page. The phone number ID is not
  the phone number.

Webhook field to subscribe (WhatsApp → Configuration): **`messages`**.

### Connecting

Choose **WhatsApp Business**, paste the two IDs and the token. The server:

1. asks Meta which app the token belongs to and refuses one issued for a
   different app (it could send but would never receive);
2. reads the number through the business account, which proves the pair
   belongs together;
3. refuses a number that is already connected to another workspace, or
   already linked to this workspace as WhatsApp Web;
4. stores the token encrypted, creates the account under the workspace's
   connection-slot limit, and subscribes the app to the business account
   (`POST /{waba-id}/subscribed_apps`).

The account is listed with its verified name and display phone number. If
Meta refuses the subscription the account is kept in an error state that
receives nothing; fix the token's permissions and choose **Reconnect**.

**Disconnect** pauses delivery and keeps the token. **Archive & unlink**
erases the token and frees the number. The app's subscription to the business
account is removed only when the last number of that account is gone.

### What works

| Direction | Supported |
| --- | --- |
| Inbound | Text, image, video, audio and voice notes, documents, stickers, locations, shared contacts, replies to interactive buttons and lists, template button replies, reactions (added and removed), replies (the quoted message is linked). Anything else, including what WhatsApp itself reports as unsupported, arrives as a readable placeholder instead of being dropped. |
| Delivery | `sent`, `delivered`, `read` and `failed` statuses update the message. A failure keeps WhatsApp's error code and explanation, and the sender sees the reason. |
| Outbound | Text, image, video, audio, documents and stickers (uploaded to WhatsApp, then sent by media ID), replies, reactions, read receipts, and approved templates. |
| Not supported | Editing or deleting a sent message (the Cloud API has neither), typing indicators, groups, blocking from the inbox, interactive messages and catalogs as outbound types, and templates with a media or location header or with copy-code, catalog, flow or one-time-password buttons. |

Media is sent in the formats WhatsApp plays (JPEG/PNG images, MP4/3GPP video,
AAC/AMR/MP3/M4A/OGG audio, WebP stickers). A file in another format, such as
a WebM voice note recorded in a browser or a GIF, is delivered as a document
rather than refused. Size limits are WhatsApp's: 5 MB images, 16 MB audio and
video, 100 MB documents, 500 KB stickers.

Inbound media is downloaded after the message arrives: the media ID is
resolved to a short-lived URL with the account's token, and that URL is then
fetched with the same token. A media ID that has expired is recorded as a
failed attachment rather than retried for ever.

Opening a conversation in the inbox sends WhatsApp a read receipt for the
newest message, which marks it and everything before it as read on the
customer's phone.

### The 24-hour customer-service window

WhatsApp lets a business send a free-form message only within 24 hours of the
customer's last message. Outside that window it accepts only a template that
Meta approved in advance.

- The window is measured from the customer's most recent inbound message in
  the conversation.
- It is enforced on the server, twice. The send route refuses a free-form
  message with HTTP `409` and `code: "MESSAGING_WINDOW_CLOSED"` before
  anything is stored. The adapter checks again at dispatch, so a scheduled
  message or one queued just before the window closed fails with
  `whatsapp_window_closed` instead of reaching Meta.
- In the inbox the composer is replaced by a notice with a **Send a
  template** button. The window reopens as soon as the customer writes.
- `GET /api/channel-accounts/:id/capabilities?conversationId=<id>` reports
  the state for one conversation (`constraints.messagingWindowOpen`, and
  `templateRequired` on the text type).

### Template messages

Templates are created and approved in WhatsApp Manager, not here.

- `GET /api/channel-accounts/:id/templates` lists the account's **approved**
  templates with their text, variables and buttons. The list is read from
  Meta and cached for one minute per account. Templates this version cannot
  send are listed with `sendable: false` and a reason.
- To send one, post to the usual send route with `messageType: "template"`:

  ```json
  {
    "messageType": "template",
    "template": {
      "name": "order_update",
      "language": "en_US",
      "header": { "1": "#1042" },
      "body": { "1": "Ada", "2": "Friday" },
      "buttons": { "1": "abc123" }
    }
  }
  ```

  `header` and `body` map each variable (`{{1}}`, or a named parameter) to
  its value; `buttons` maps a URL button's index to the dynamic end of its
  link. Only the groups the template uses are needed.
- The request names a template and fills it in; it cannot supply the text.
  The server looks the template up on Meta's side, checks that every variable
  has a value WhatsApp will accept (not empty, no line breaks or tabs), and
  stores the resulting text as the message, so the thread shows what the
  customer actually received.
- A template can also start a conversation with a number that has never
  written: **Add contact** on a WhatsApp Business account opens the
  conversation by phone number, and the first message must be a template.
  The Cloud API cannot check beforehand whether a number is on WhatsApp; if
  it is not, the template fails with a delivery error that says so.

Template sends are subject to Meta's own messaging limits, quality rating
and per-conversation pricing, none of which this application tracks.

### Two ways to connect WhatsApp

`whatsapp` is one channel with two providers. They are different products and
are kept apart:

- The same number cannot be connected both ways in one workspace, in either
  order. A Cloud API connect is refused while the number is linked as
  WhatsApp Web, and a QR pairing is refused for a number that is connected as
  WhatsApp Business; each says which connection to remove first. (Meta
  itself only allows a number on one of the two at a time, except through
  its coexistence onboarding, which is not implemented here.)
- Identities are scoped per account, as everywhere in the spine. A customer
  of a Business Platform number is the endpoint
  `(whatsapp, meta_cloud, account, "whatsapp-cloud-user", <wa_id>)`; a
  customer of a linked phone is keyed by their JID under that connection.
  Nothing merges them automatically: the spine auto-links only on an exact,
  previously verified endpoint identity, and treats a matching phone number
  as evidence.
- That evidence is recorded. Both providers store the customer's phone number
  (digits, international format) as the endpoint's normalized address, so
  when the same person writes to a linked phone and to a Business Platform
  number, the contact profile **suggests** merging the two customers. An
  operator confirms the merge; it is audited and reversible.

<!-- EXTENSION POINT (sections): a channel replaces only its own slot line
with its section.
messenger-section-slot
-->

<!--
instagram-section-slot
-->

## Operations

- **Token expired or revoked**: sends fail with `whatsapp_token_invalid` (or
  the channel's equivalent). Archive & unlink the account and connect it
  again with a new token.
- **Rotating the app secret**: Meta signs with the new secret immediately.
  Update `META_APP_SECRET` and restart the API; deliveries in between fail
  verification with `401` and Meta retries them.
- **Rate limits**: Graph rate-limit answers are retried with the delay Meta
  asks for. Other failures are not retried blindly: Meta's send APIs have no
  idempotency key, so a send that got no answer is marked "unconfirmed"
  instead of being sent twice.
- **Media**: inbound files are fetched after the message arrives, through the
  attachment queue, with the account's token, only over HTTPS and only from
  Meta's own hosts (`*.fbcdn.net`, `*.fbsbx.com`, `*.cdninstagram.com`,
  `*.facebook.com`, `*.instagram.com`, `*.whatsapp.net`, `*.whatsapp.com`).
  The API container needs outbound HTTPS to those and to
  `graph.facebook.com`.
- **Logs** never contain an access token, the app secret or the verify token.

## Adding another Meta channel (for contributors)

The shared code is written once against `MetaChannelModule`
(`apps/api/src/channel-spine/providers/meta/module.ts`). A channel adds:

1. `packages/adapter-meta/src/<channel>/`: normalizer, adapter (extends
   `MetaChannelAdapter`), transport, tests; one export line in
   `packages/adapter-meta/src/index.ts`.
2. `apps/api/src/channel-spine/providers/meta/<channel>.ts`: a
   `create<Channel>MetaModule(app, graph)` factory; one line in
   `META_MODULE_FACTORIES` in `modules.ts`.
3. Web: one entry in `META_CONNECT_DEFINITIONS`
   (`apps/web/src/components/connections/meta-connect-fields.ts`), the
   catalog entry in `channel-catalog.tsx`, and `connections.meta.<channel>.*`
   strings in every locale.
4. The adapter in `metaAdapters` in `adapter-conformance.test.ts`.

Connect, pause, resume, removal, the webhook, the global binding, attachment
fetch and avatars need no change.
