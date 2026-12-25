# Meta channels: WhatsApp Business Platform, Messenger, Instagram

WATeamInbox connects to Meta's three messaging products through one provider,
`meta_cloud`, with one adapter per channel:

| Channel | What it connects | Section |
| --- | --- | --- |
| `whatsapp` | A WhatsApp Business Platform (Cloud API) phone number | [WhatsApp Business Platform](#whatsapp-business-platform-cloud-api) |
| `messenger` | A Facebook Page's Messenger inbox | [Facebook Messenger](#facebook-messenger) |
| `instagram` | An Instagram professional account's direct messages | [Instagram messaging](#instagram-messaging) |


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

### Two ways to connect WhatsApp

`whatsapp` is one channel with two providers. They are different products and
are kept apart:

- The same number cannot be connected both ways in one workspace. A Cloud API
  connect is refused while the number is linked as WhatsApp Web, with a
  message saying which connection to remove first.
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
with its section. -->

## Facebook Messenger

Channel `messenger`: one Facebook Page's Messenger inbox per account. People
write to the Page; the team answers from the workspace inbox.

### What you need from Meta

- A **Facebook Page**, and a role on it that allows messaging (full control,
  or the Messages task).
- The **Messenger** product added to your Meta app (use case "Engage with
  customers on Messenger from Meta").
- The permissions **`pages_messaging`** and **`pages_manage_metadata`**. The
  second is what lets the server subscribe the Page to the app's webhooks.
  While the app is in Development mode they work for people with a role on
  the app; serving the public needs Advanced Access through App Review.
  `pages_show_list` is needed only to list your Pages while generating the
  token.
- The **Page ID**: Meta Business Suite → Settings → Page details (or the
  Page's About → Page transparency). It is a number, not the Page name.
- A **long-lived Page access token** for that Page, generated from **your
  app**. Two ways to get one:
  - *System user (recommended for production)*: Business settings → Users →
    System users → add the Page and the app as assets → Generate token for
    your app with the two permissions. Then exchange it for the Page's own
    token: `GET /{page-id}?fields=access_token` with the system user token.
    A token made from a non-expiring system user token does not expire.
  - *Your own account*: in the app dashboard, Messenger → API setup →
    Generate token for the Page gives a Page token; or exchange a user token
    for a long-lived one (`GET /oauth/access_token` with
    `grant_type=fb_exchange_token`) and read the Page token from
    `GET /me/accounts`. A Page token made from a long-lived user token does
    not expire, but stops working if that person loses their role on the
    Page or changes their password.

  A user or system-user token pasted as it is will be refused: only the
  Page's own token can send as the Page.

Webhook fields to subscribe in the app dashboard (Messenger → API setup →
Webhooks, after entering the callback URL from
[section 3](#3-point-metas-webhooks-at-the-server)):

`messages`, `messaging_postbacks`, `message_deliveries`, `message_reads`,
`message_echoes`, `message_reactions`, `messaging_referrals`.

The server subscribes each connected Page to the same fields itself; the app
dashboard only has to offer them.

### Connecting

Choose **Messenger**, paste the Page ID and the Page access token. The
server:

1. asks Meta which app the token belongs to and refuses one issued for a
   different app (it could send but would never receive);
2. requires Meta to report both `pages_messaging` and
   `pages_manage_metadata`, and refuses a token that expires within a day;
3. reads the Page the token speaks for and refuses the pair if it is not the
   Page whose ID you gave;
4. refuses a Page that is already connected to another workspace;
5. stores the token encrypted, creates the account under the workspace's
   connection-slot limit, and subscribes the Page to the app
   (`POST /{page-id}/subscribed_apps`).

**Disconnect** pauses delivery, removes the Page's subscription and keeps the
token. **Archive & unlink** erases the token and frees the Page.

If Meta reports a revoked or expired token, the account shows an error. In
**Settings → Connections**, connect the same Page again with a new Page token.
Do not archive first: replacing the token on the existing account preserves
its conversations, assignments and notes. Re-enter the Human Agent setting
if the Page was using it.

### What is received

| From Messenger | In the inbox |
| --- | --- |
| Text | Text. |
| Image, video, audio, file | The file, fetched from Meta's CDN shortly after the message arrives (the links expire). A message with several files becomes one inbox message per file; the text stays with the first. |
| Sticker, thumbs-up | A sticker image. |
| Shared link or post (`fallback`) | Its title and URL, as text. |
| Location | A map link, with the coordinates kept for display. |
| Quick-reply tap | The button's text; the payload is kept in the message's provider metadata. |
| Postback (button, Get Started, persistent menu) | The button's title as a message from the person. It counts as them writing, so it opens the reply window. |
| Referral (m.me link, ad, chat plugin) | A system line such as `[Came from an ad ("Winter sale")]`. It is context, not a customer message: no unread count, and it does not open the reply window. |
| Reply to a message | Shown as a reply to that message. |
| Reaction, and taking one back | Shown on the message. |
| Delivery and read receipts | Move the Page's sent messages to delivered / read. Messenger reports reads as "everything up to this time", which is applied to the messages stored for that conversation. |
| Echo of a message sent from here | Nothing new: it is matched to the message already stored. |
| Echo of a message sent elsewhere (Meta Business Suite, the Page inbox, another app or bot) | An outbound message, with no teammate named as its sender. |
| Anything else | A placeholder line saying the message is unsupported. |

The person's **name** and **profile picture** come from Meta's user profile
API, which the webhook does not include. Meta withholds profiles in some
cases (the person's settings, regional rules, an app without the Business
Asset User Profile Access feature); the conversation then shows without a
name and can be renamed by hand.

### What can be sent

- **Text** up to 2000 characters, and **replies** to a specific message.
- **Image, video, audio and file** attachments up to 25 MB, uploaded with
  the message (nothing has to be publicly reachable). Messenger attachments
  carry no caption: text typed with a file is sent as a message of its own
  just before it.
- **Seen** receipts: opening a conversation shows the person their messages
  were seen (`mark_seen`).
- Not available: reactions from the Page (the API has none), editing or
  deleting a sent message, templates, typing indicators (the API has one; the
  inbox does not forward typing to channels yet), and **starting a
  conversation**. A Page can only answer someone who wrote first, so "Add
  contact" is not offered on a Messenger account.

### The messaging window

Meta lets a Page send free-form messages for **24 hours** after the person's
last message (a text, a file, a quick reply or a postback). Inside it,
messages are sent with `messaging_type: RESPONSE`.

Outside it the composer is replaced by a notice, the API refuses the send
with `409 MESSAGING_WINDOW_CLOSED`, and the transport refuses again at
dispatch (a scheduled message can outlive the window) with the error
`messenger_window_closed`, without contacting Meta. The window reopens when
the person writes again.

**Human Agent (optional, off by default).** With Meta's **Human Agent**
permission (`human_agent`, requested through App Review), a person on your
team may answer for up to **7 days**. Tick **Reply for up to 7 days (Human
Agent)** when connecting the Page: replies between 24 hours and 7 days are
then sent with `messaging_type: MESSAGE_TAG` and `tag: HUMAN_AGENT`. The
choice is stored on the account (`provider_metadata.humanAgent`); to change
it, disconnect the Page and connect the same Page again without archiving it. Turn it on only if the
permission was granted: without it Meta refuses every tagged message and
those sends fail. Meta's policy allows the tag only for a human answering a
person's enquiry, never for automated or promotional messages.

### Things to know

- **Echoes and duplicates.** Every message this server sends carries a
  private reference in the Send API's `metadata` field, which Messenger
  returns on the message's echo. That is how an echo of our own send is told
  apart from a message somebody sent from the Page inbox. Other tools sending
  for the same Page should not use metadata starting with `wateaminbox:`.
- **A send whose answer was lost** cannot be retried (the Send API has no
  idempotency key) and is shown as "unconfirmed". The webhook saves the echo
  before acknowledging it; even after a restart it can confirm the original
  message. Delivery and read receipts are saved the same way. A receipt for
  an unknown message can wait up to ten minutes for that message to appear.
- **Handover protocol.** If another app is the Page's primary receiver, this
  server still reads the conversation through the `standby` channel, but
  Meta may refuse sends until the thread is passed to this app.
- **One Page, one account**, across all workspaces of the deployment.
- **Send failures** are named: `messenger_window_closed`,
  `messenger_recipient_unavailable` (the person blocked the Page or deleted
  the conversation), `messenger_permission_denied`,
  `messenger_token_invalid`, `messenger_media_rejected`,
  `messenger_media_too_large`, `messenger_rate_limited` (throughput;
  retryable), `messenger_sending_restricted` (policy restriction; not
  retried), `messenger_send_outcome_unknown`. A recipient who cannot receive
  messages right now is not reported as having a closed reply window.

## Instagram messaging

Channel `instagram`: the direct messages of one Instagram professional
account per connection. People write to the account; the team answers from
the workspace inbox.

### Which Instagram API this uses

Meta offers two ways to reach Instagram messages. This release implements the
first:

- **Through the linked Facebook Page** (Messenger Platform support for
  Instagram, "Instagram API with Facebook Login"). The account is linked to a
  Facebook Page, a **Page access token** sends and reads, requests go to
  `graph.facebook.com`, and webhooks arrive with `object: "instagram"` named
  by the Instagram professional account ID. **Supported.**
- **Instagram API with Instagram Login** (`graph.instagram.com`, an Instagram
  user access token, no Page). **Not supported yet.** It is a separate
  product with its own app ID, app secret and token type, so the checks a
  connect relies on here (which app issued the token, which secret signs the
  webhooks) do not carry over unchanged. Paste a Page access token, not an
  Instagram Login token. The Graph client already accepts
  `graph.instagram.com` as an origin, and the node messages are posted to is
  a per-account value, so it can be added without changing this flow.

### What you need from Meta

- An **Instagram professional account** (Business or Creator) **linked to a
  Facebook Page**, and a role on that Page that allows messaging.
- In the Instagram app: **Settings → Messages and story replies → Message
  controls → Connected tools → Allow access to messages** switched on. With
  it off, Meta delivers nothing and refuses every send.
- In your Meta app, the **Messenger** product with **Instagram settings**
  (use case "Manage messaging & content on Instagram").
- The permissions **`instagram_basic`**, **`instagram_manage_messages`** and
  **`pages_manage_metadata`** on the token. `pages_show_list` and
  `pages_read_engagement` are needed to list your Pages while generating the
  token and to read customer profiles. While the app is in Development mode
  they work for people with a role on the app; serving the public needs
  Advanced Access through App Review.
- The **Facebook Page ID** of the linked Page: Meta Business Suite → Settings
  → Page details. It is the Page's number, not the Instagram account's ID and
  not a username. The server finds the Instagram account from the Page.
- A **long-lived Page access token** for that Page, generated from **your
  app**:
  - *System user (recommended for production)*: Business settings → Users →
    System users → add the Page, the Instagram account and the app as assets
    → Generate token for your app with the permissions above. Then read the
    Page's own token with `GET /{page-id}?fields=access_token` using the
    system user token. A token made from a non-expiring system user token
    does not expire.
  - *Your own account*: the app dashboard's Messenger → Instagram settings
    page generates a Page token for a linked account; or exchange a user
    token for a long-lived one and read the Page token from
    `GET /me/accounts`. Such a token stops working if that person loses their
    role on the Page or changes their password.

  A user or system-user token pasted as it is will be refused: Instagram
  messages are sent with the Page's own token.

### Webhook fields

In the Meta app dashboard, open **Webhooks**, choose the **Instagram** object
(not Page), set the callback URL and verify token from
[section 3](#3-point-metas-webhooks-at-the-server), and subscribe to:

| Field | What it brings |
| --- | --- |
| `messages` | Messages, attachments, story replies and mentions, unsends, and echoes of what the account itself sent |
| `messaging_postbacks` | Icebreaker and button taps |
| `messaging_seen` | Read receipts |
| `message_reactions` | Reactions and their removal |
| `messaging_referral` | `ig.me` link and ad referrals |
| `message_edit` | Edits of a sent message, where Meta offers the field for your app |

These are app-level and are switched on once in the dashboard; no API call
can do it for you. Fields you leave off simply never arrive. `standby` is
read too if you subscribe to it (another app holding the conversation under
the handover protocol).

Per account, the server does one more thing at connect: it installs the app
on the linked Page (`POST /{page-id}/subscribed_apps`), because Meta only
delivers an account's Instagram events while the app is installed on its
Page. If the app is already installed there (the same Page is connected as
Messenger, for example) nothing is changed. It asks for the Page field
`messages`, and falls back to `feed` when the token has no `pages_messaging`.

### Connecting

Choose **Instagram**, paste the Page ID and the token. The server:

1. asks Meta which app the token belongs to and refuses one issued for a
   different app (it could send but would never receive);
2. refuses a token whose listed permissions lack one of the three above, one
   that expires within a day, and one that is not the Page's own token;
3. reads the Instagram professional account linked to the Page and refuses a
   Page that has none;
4. refuses an account that is already connected to another workspace;
5. stores the token encrypted, creates the account under the workspace's
   connection-slot limit, and installs the app on the Page as described
   above.

The account is listed under its Instagram name and `@username`. **Disconnect**
pauses delivery and keeps the token. **Archive & unlink** erases the token;
the app is uninstalled from the Page unless a Messenger account on the same
Page still needs it.

### What is received

- Text, images, videos, audio and files. Media URLs on Instagram's CDN
  expire, so files are fetched by the attachment queue as soon as the message
  is stored. A message with several files becomes one inbox message per file.
- Shared posts, story mentions and story replies as a line of text with the
  link. **Story media is never downloaded or stored**: Meta's terms forbid
  it, and the link stops working when the story expires or is deleted.
- Reels as their video, with the reel's title as the caption.
- The heart ("like") as a heart, quick-reply and button taps as their text,
  `ig.me` and ad referrals as a context line.
- Replies to a message (shown as a quote), reactions and their removal, read
  receipts ("seen"), edits, and unsent messages (shown as deleted).
- What Instagram itself marks unsupported (disappearing photos, some
  stickers and GIFs, voice formats) as a readable placeholder.
- **Messages sent from the Instagram app** (or Meta Business Suite, or
  another tool) appear as outbound messages with no teammate named. Echoes of
  messages sent from this inbox are recognised and never shown twice.
- The customer's name, `@username` and profile picture, when Meta shares
  them. A customer who has blocked the account, or whose profile Meta
  withholds, shows without a name.

Not delivered by Meta, and so not shown: group conversations, messages in the
Requests folder older than 30 days, and comments (a different product).

### What can be sent

- **Text** up to 1000 characters. Instagram's real limit is 1000 bytes, so a
  long text in a script that needs several bytes per character is delivered
  as up to five consecutive messages.
- **Images** (JPEG, PNG; 8 MB), **video** (MP4, MOV, WebM, OGG, AVI; 25 MB)
  and **audio** (AAC, M4A, WAV; 25 MB). A caption is sent as a text message
  just before the file. Other formats, and documents such as PDF, are
  refused before Meta is contacted.
- A **heart reaction** on a customer's message. The API lets an account
  send no other reaction. Taking the heart back in the inbox removes it
  here only: the inbox does not forward a removed reaction to any
  channel-neutral provider yet, although the adapter can send it.
- A **"seen"** mark when a teammate opens the conversation.

Not available through this API: quoting the message being answered, editing
or unsending a sent message, typing indicators from the inbox, templates, and
starting a conversation. **An account can never write first**; "Add contact"
is refused for Instagram accounts.

Instagram accepts media **only as a link it downloads itself**. The server
hands it a short-lived signed URL to the stored object, so
**`S3_ENDPOINT` must be reachable from the Internet over HTTPS** (true for
R2 and S3; not for a MinIO that only listens on the internal network).
Where it is not, text works and media sends fail, because Meta cannot
fetch the file.

### The messaging window

Instagram accepts a message only for **24 hours** after the customer last
wrote. The inbox shows the composer while the window is open and a notice
once it has closed; the send route answers `409 MESSAGING_WINDOW_CLOSED`, and
the adapter checks again at dispatch (a scheduled message can outlive the
window) and fails the message with `instagram_window_closed` without
contacting Meta.

**Human Agent (optional, off by default).** Tick "Reply for up to 7 days"
when connecting and replies between 24 hours and 7 days after the customer's
last message are sent with the `HUMAN_AGENT` tag. This needs the **Human
Agent** permission approved for your app in App Review; without it Meta
refuses every tagged message. Only messages are covered: reactions
and "seen" stay limited to the 24 hours. The choice is stored on the account
(`provider_metadata.humanAgent`); to change it, archive the account and
connect it again.

### Known limits

- Meta gives an account's own messages no marker, so an echo is matched to
  the send it belongs to by its message ID or, while the send's answer is
  still outstanding, by conversation and text. A send whose answer was lost
  is settled by its echo within 15 minutes; after that it stays
  "unconfirmed".
- Name lookups and the "sent from the Instagram app" list update run just
  after the webhook is answered. If the API stops in that moment the avatar
  pass names the person later.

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
