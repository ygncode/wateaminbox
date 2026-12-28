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

### What the webhook answers

Meta treats every answer other than `200` as a failure of the whole app, so
the route answers `503` only for a fault that will pass:

| Situation | Answer |
| --- | --- |
| Events stored (applied, or queued in the event inbox) | `200` |
| Asset not connected here, paused, or its account is not connected | `200`, dropped |
| Workspace deleted | `200`, dropped; its binding is released |
| Workspace suspended | `200`, dropped; the binding is kept (see below) |
| An item that cannot be read, or an event the database will never accept | `200`; the item is dropped, counted and logged, the rest of the delivery is kept |
| Database unreachable, a connection lost in mid-query, workspace flags unreadable, tenant indexes not ready | `503`, Meta redelivers |
| The account is being connected at this moment (binding `pending` for under 2 minutes) | `503`, Meta redelivers |
| Bad or missing signature | `401` |

Every event of a delivery is written to the workspace's event inbox in one
statement before anything is applied. The request then applies events for up
to 4 seconds and answers; whatever is left is applied by the event retry
queue, in delivery order, within seconds. A large batch therefore cannot keep
Meta waiting, and a crash after the answer loses nothing.

What a delivery contains but is not stored is counted. Each request logs one
line (`Meta webhook delivery had items that were not stored`) with a count
per reason, for example `whatsapp:message:sender_missing`,
`messenger:messaging:kind_not_read` (a kind of event this version does not
read, such as an opt-in or a handover notice) or
`whatsapp:delivery:account_paused`. Each array of a delivery is read up to
1000 items; anything beyond that is counted as well. Two things are left
out of the count on purpose: WhatsApp webhook fields other than `messages`,
and an item that repeats one already read in the same delivery.

Text from a webhook is cleaned before it is stored: NUL characters are
removed, an unpaired UTF-16 surrogate becomes U+FFFD, and a text that is cut
to its length limit is never cut inside a character. PostgreSQL rejects the
first two, and a rejected message would otherwise fail on every redelivery.

**Suspended and deleted workspaces.** Deleting a workspace releases its
Meta bindings, erases the stored access tokens and removes the webhook
subscription when no other account uses it, so the same number or Page can
be connected to another workspace. A suspended workspace keeps its accounts
and bindings, but messages that arrive while it is suspended are
acknowledged and **not stored**; they are not delivered again when the
workspace is reactivated.

A failure is treated as permanent only when it is certain to repeat: data
PostgreSQL rejects (SQLSTATE classes 22, 23 and 54), an event that
contradicts what is stored, or a normalizer that cannot read the bytes.
Every other failure while reading or writing the database answers `503`,
including driver errors that carry no error code, such as "Connection
terminated unexpectedly".

**Rate limiting.** The callback URL is exempt from the API's global
per-address limit, because every workspace's traffic arrives from the same
few Meta addresses. Requests with a valid signature are never limited.
Requests that fail verification are limited to 60 per minute per address. A
request without a well-formed `X-Hub-Signature-256` header is counted and
refused before its body is read; one with a well-formed header is always
read and checked, so genuine traffic is never refused by the limit.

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
| `META_WEBHOOK_PUBLIC_URL` | Optional. The public HTTPS origin Meta calls back on, when that is not `CHANNEL_INGRESS_PUBLIC_URL` or `APP_URL`. Affects only Meta. |
| `CHANNEL_INGRESS_PUBLIC_URL` | Optional. The public HTTPS origin every provider calls back on, when that is not `APP_URL`. Also used by Telegram: see the warning below. |

> **Changing `CHANNEL_INGRESS_PUBLIC_URL` on a deployment with connected
> Telegram bots moves their webhooks too.** Each bot's webhook is registered
> under that origin. After a change, the Telegram webhook watch reports every
> connected bot as taken over until it is reconnected. To give Meta a
> different origin, set `META_WEBHOOK_PUBLIC_URL` and leave
> `CHANNEL_INGRESS_PUBLIC_URL` as it is.

The first three must be set together. A partial or malformed configuration
stops the API at startup with a message naming the variable, rather than
running with the channels silently off.

Access tokens are stored encrypted, so the credential keyring must be
configured as well: `CHANNEL_CREDENTIAL_ENCRYPTION_KEYS` and
`CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION` (see
[channel-neutral spine operations](../operations/channel-neutral-spine.md)).

**Production Compose** (`compose.production.yml`): put the two secrets in
files and name them in `.env`; the app ID is not a secret. The API container
runs as uid and gid 1000, not as root, and must be able to read both files:
give them mode `0640` and group 1000. If your deployment adds another group to
the API container (`group_add`), use that group instead. With mode `0600` and a
different owner, the API stops at startup with `cannot read`.

```sh
sudo install -m 640 -o "$(id -u)" -g 1000 /dev/null secrets/meta_app_secret
sudo install -m 640 -o "$(id -u)" -g 1000 /dev/null secrets/meta_webhook_verify_token
# write the values into the files without echoing them, then in .env:
META_APP_ID=1234567890123456
META_APP_SECRET_FILE=/absolute/path/to/secrets/meta_app_secret
META_WEBHOOK_VERIFY_TOKEN_FILE=/absolute/path/to/secrets/meta_webhook_verify_token
```

**Local development**: set `META_APP_ID`, `META_APP_SECRET` and
`META_WEBHOOK_VERIFY_TOKEN` in `.env`, and point `META_WEBHOOK_PUBLIC_URL`
(or `CHANNEL_INGRESS_PUBLIC_URL`, if Telegram should use the tunnel as well)
at an HTTPS tunnel to the API. Meta will not call `localhost`.

## 3. Point Meta's webhooks at the server

The callback URL is:

```text
https://<your public origin>/api/channel-ingress/meta
```

Enter it exactly like this, **without a trailing slash**: with one, the
server answers `404` and Meta cannot verify the URL.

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
workspace that has not been given `meta_cloud` (or has no `neutral` write
authority) is not offered it: WhatsApp Business, Messenger and Instagram stay
under "Coming soon" in its picker, as they do on a deployment with no Meta
app, and the connect routes answer 404. A workspace that has the provider but
cannot use it yet (indexes not reconciled, no credential encryption key) sees
the tile disabled with the reason.

### Enabling it for some workspaces first

Set the `META_*` variables for the deployment, then add `meta_cloud` to each
chosen workspace with `set-channel-spine-flags.ts` as above (`--providers`
replaces the list, so name every provider the workspace keeps). Leave
`meta_cloud` out of `CHANNEL_SPINE_DEFAULT_PROVIDERS` so new workspaces do not
get it. Every other workspace keeps seeing "Coming soon".

## WhatsApp Business Platform (Cloud API)

### What you need from Meta

- A **WhatsApp Business Account** (WABA) with a registered phone number, in
  the business that owns the app (or shared with it).
- A **system user access token** that does not expire: in Business settings →
  Users → System users, create a system user, assign it the app and the WABA
  with full control, and generate a token for **your app** with the
  permissions `whatsapp_business_messaging` and
  `whatsapp_business_management`. The temporary token on the API Setup page
  expires within a day and is refused at connect.
- The **WhatsApp Business Account ID** and the **Phone number ID**, both
  shown on the app's WhatsApp → API Setup page. The phone number ID is not
  the phone number.

Webhook field to subscribe (WhatsApp → Configuration): **`messages`**.

### Connecting

Choose **WhatsApp Business**, paste the two IDs and the token. The server:

1. asks Meta which app the token belongs to and refuses one issued for a
   different app (it could send but would never receive);
2. refuses a token that Meta reports as lacking `whatsapp_business_messaging`
   or `whatsapp_business_management` (`WHATSAPP_PERMISSION_MISSING`), or as
   expiring within 24 hours (`WHATSAPP_TOKEN_SHORT_LIVED`);
3. reads the number through the business account, which proves the pair
   belongs together;
4. refuses a number that is already connected to another workspace, or
   already linked to this workspace as WhatsApp Web;
5. stores the token encrypted, creates the account under the workspace's
   connection-slot limit, and subscribes the app to the business account
   (`POST /{waba-id}/subscribed_apps`).

The account is listed with its verified name and display phone number. If
Meta refuses the subscription the account is kept in an error state that
receives nothing; fix the token's permissions and choose **Reconnect**.

**Disconnect** pauses delivery and keeps the token. **Archive & unlink**
erases the token and frees the number. The app's subscription to the business
account is removed only when the last number of that account is gone.

Connect, resume, pause and removal are safe to run at the same time. If an
account is paused or removed while a connect or resume is still waiting for
Meta, the pause or removal wins and the connect or resume answers `409` with
`code: "META_ACCOUNT_STATE_CHANGED"`.

**Replacing an access token.** When Meta stops accepting an account's token
(Graph error 190), the account moves to an error state and the connections
page shows **Replace token**. Paste the same IDs with a new token: the
existing account is updated in place and keeps its conversations. Do not
archive the account to replace a token; that creates a new account and
leaves the old conversations on the archived one. While the token is
invalid the account cannot send, but incoming messages are still stored.

### What works

| Direction | Supported |
| --- | --- |
| Inbound | Text, image, video, audio and voice notes, documents, stickers, locations, shared contacts, replies to interactive buttons and lists, template button replies, reactions (added and removed), replies (the quoted message is linked). Anything else, including what WhatsApp itself reports as unsupported, arrives as a readable placeholder instead of being dropped. |
| Delivery | `sent`, `delivered`, `read` and `failed` statuses update the message. A failure keeps WhatsApp's error code and explanation, and the sender sees the reason. |
| Outbound | Text, image, video, audio, documents and stickers (uploaded to WhatsApp, then sent by media ID), replies, reactions, read receipts, and approved templates. |
| Not supported | Editing or deleting a sent message (the Cloud API has neither), typing indicators, groups, blocking from the inbox, interactive messages and catalogs as outbound types, and templates with a media or location header or with copy-code, catalog, flow or one-time-password buttons. |

Only the file types Meta documents for the Cloud API can be sent:

| Sent as | Content types | Limit |
| --- | --- | --- |
| Image | `image/jpeg`, `image/png` | 5 MB |
| Video | `video/mp4`, `video/3gpp` | 16 MB |
| Audio | `audio/aac`, `audio/amr`, `audio/mpeg`, `audio/mp4`, `audio/ogg` | 16 MB |
| Sticker | `image/webp` | 500 KB |
| Document | `text/plain`, PDF, Word (`.doc`, `.docx`), Excel (`.xls`, `.xlsx`), PowerPoint (`.ppt`, `.pptx`) | 100 MB |

A file of any other type, such as a GIF, a ZIP archive, a CSV file or a WebM
voice note recorded in a browser, is refused when it is sent, with HTTP
`400` and `code: "ATTACHMENT_TYPE_UNSUPPORTED"`, before anything is stored.
A file that is too large is refused with `ATTACHMENT_TOO_LARGE`. A document
type attached as an image (a PDF, for example) is sent as a document. The
accepted types are also reported per message type in
`GET /api/channel-accounts/:id/capabilities` (`attachment.acceptedContentTypes`).
WebP is accepted only as a sticker: Meta accepts a static WebP as an image
and rejects an animated one, and the two cannot be told apart without
decoding the file.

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
- It is enforced on the server, twice. Every way to send (the conversation
  route, the older `POST /api/messages` route, **Retry** on a failed
  message, and the MCP `send_message` tool) refuses a free-form message with
  `code: "MESSAGING_WINDOW_CLOSED"` (HTTP `409`) before anything is stored.
  The answer also carries `templatesAvailable`, which is `true` for
  WhatsApp. The adapter checks again at dispatch, so a scheduled message or
  one queued just before the window closed fails with
  `whatsapp_window_closed` instead of reaching Meta.
- A notice from WhatsApp itself, such as "this customer changed their
  number", is stored as a system message. It does not open the window, does
  not count as unread and does not open a case.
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
  send are listed with `sendable: false` and a reason. The list holds up to
  500 templates. A template beyond that is not listed, but it can still be
  sent: the send route asks Meta for it by name.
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
  link. Only the groups the template uses are needed. Numbered values are
  sent to Meta in numeric order, whatever order the template text uses them
  in, so a translated template such as `Bestellung {{2}} für {{1}}` receives
  the right value in each place.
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
- WhatsApp's own ID for a customer can differ from the number that was
  typed (Brazilian numbers with or without the ninth digit, Mexican `521`
  and Argentinian `549` prefixes). The ID that Meta returns for a send is
  recorded as another identifier of the same customer, so the reply arrives
  in the conversation the template was sent from.
- A message that WhatsApp accepted and later reported as failed can be sent
  again with **Retry**. The same message is queued again; no second message
  is added to the conversation.

### Customers without a phone number (usernames and BSUIDs)

WhatsApp users can adopt a username. Meta then stops including the phone
number in webhooks for a customer who has had no contact with the business
number in the last 30 days, and identifies them by a **business-scoped user
ID** (BSUID, for example `US.13491208655302741918`) instead. Meta has sent
BSUIDs in webhooks since April 2026.

- A message that carries only a BSUID (`from_user_id`, no `from`) is stored
  like any other. The customer is shown by their profile name and
  `@username`.
- A customer is one endpoint. It is keyed by the first identifier the
  account saw: the phone number when Meta shared it, otherwise the BSUID.
  Every other identifier of the same customer (the BSUID of a customer known
  by number, the number of a customer known by BSUID, a new number after a
  number change) is recorded as an alias of that endpoint. Later webhooks
  that carry only one of the identifiers arrive in the same conversation.
- Identifiers are learned from messages (`from` with `from_user_id`), from
  the status webhooks of sent messages (`recipient_id` with
  `recipient_user_id`), from send answers, and from WhatsApp's
  `user_changed_number` and `user_changed_user_id` system messages.
- Replies are addressed to the phone number when it is known (`to`), and
  otherwise to the BSUID (`recipient`). Meta does not accept a BSUID for
  one-tap, zero-tap and copy-code authentication templates; such a send
  fails with `whatsapp_recipient_needs_phone_number` (Meta error 131062).
- If a customer wrote once with only a BSUID and once with only a phone
  number before any webhook carried both, the account holds two
  conversations for them. When a later webhook shows they are the same
  person, both endpoints receive the phone number, and the contact profile
  suggests merging the two customers. The conversations are not merged
  automatically.
- Parent BSUIDs (`US.ENT.…`, for businesses with several portfolios) are
  stored on the endpoint but are not used to identify or address a customer.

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
  `(whatsapp, meta_cloud, account, "whatsapp-cloud-user", <wa_id or BSUID>)`; a
  customer of a linked phone is keyed by their JID under that connection.
  Nothing merges them automatically: the spine auto-links only on an exact,
  previously verified endpoint identity, and treats a matching phone number
  as evidence.
- That evidence is recorded. Both providers store the customer's phone number
  (digits, international format) as the endpoint's normalized address, so
  when the same person writes to a linked phone and to a Business Platform
  number, the contact profile **suggests** merging the two customers. An
  operator confirms the merge; it is audited and reversible.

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
   `pages_manage_metadata` (`MESSENGER_PERMISSION_MISSING`), and refuses a
   token that expires within a day (`MESSENGER_TOKEN_SHORT_LIVED`);
3. reads the Page the token speaks for and refuses the pair if it is not the
   Page whose ID you gave;
4. refuses a Page that is already connected to another workspace;
5. stores the token encrypted, creates the account under the workspace's
   connection-slot limit, and subscribes the Page to the app
   (`POST /{page-id}/subscribed_apps`).

**Disconnect** pauses delivery and keeps the token. **Archive & unlink**
erases the token and frees the Page. The app's installation on the Page is
shared with the Instagram account linked to the same Page: it is removed
only when neither a Messenger account nor an Instagram account still uses
it, in any workspace.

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
  just before it. If the file then fails, the message is marked failed with
  `messenger_attachment_failed_after_caption`, whatever the reason was, and
  **Retry** sends the file alone: the customer does not get the caption a
  second time.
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
  A receipt that names a caption sent ahead of a file is complete once the
  file's message is updated; the caption is not a stored message.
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
pauses delivery and keeps the token. **Archive & unlink** erases the token.
The app's installation on the Page is shared with a Messenger account on
the same Page: it is removed only when neither still uses it, in any
workspace. Pausing or removing either account leaves the other receiving.

If Meta reports the token as revoked or expired, sends fail with
`instagram_token_invalid` and the account shows an error with **Replace
token**. Connect the same Instagram account again with a new Page token: the
existing account is updated in place and keeps its conversations. Do not
archive it first. Messages from customers are still received meanwhile.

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
- When a message goes out in several parts (a caption and its file, or a
  long text in pieces) and a later part fails, the message is marked failed
  with `instagram_partially_sent`, whatever the reason was. **Retry** sends
  only the parts that were not delivered.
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
(`provider_metadata.humanAgent`); to change it, disconnect the account and
connect the same account again without archiving it. Archiving would create
a new account and leave the conversations on the old one.

### Known limits

- Meta gives an account's own messages no marker, so the server decides
  from what it has stored whether an echo is a message this inbox sent. An
  echo whose ID a send already has is that send. While a send to the same
  person is still in flight, the echo is held (a few seconds) until the
  send has its ID, and nothing is guessed from the text. Only a **text**
  send whose answer was lost ("unconfirmed") is matched by conversation and
  text, and settled by its echo, within 15 minutes; after that it stays
  "unconfirmed". The remaining case that cannot be told apart: a text send's
  answer is lost **and** a teammate types the identical text in the
  Instagram app within those 15 minutes. One of the two is then taken for
  the other.
- A photo, video or audio send whose answer was lost is never settled by an
  echo, because Instagram gives nothing to tell one file from another. The
  send stays "unconfirmed" for a person to check, and the echo is stored as
  a message of its own. If the unconfirmed file did go out, the conversation
  shows it twice: once unconfirmed and once as the stored echo.
- Echoes, reactions, read receipts, unsends, edits and name lookups are
  written to the workspace's event inbox before the webhook is answered and
  applied from there moments later, so a restart does not lose them. A
  reaction, receipt, unsend or edit for a message that is not stored (sent
  before the account was connected) is given up after at most 10 minutes.
- Meta error 613 is retried only when it carries the throttle subcode
  (2534040). Any other 613 is a restriction on the account: the message
  fails with `instagram_sending_restricted` and is not retried.

## Operations

- **Token expired or revoked**: sends fail with `whatsapp_token_invalid` (or
  the channel's equivalent). On all three channels the account then shows
  an error with **Replace token**. Connect the same asset again with a new
  token; the existing account is updated and keeps its conversations. Do not
  archive the account first. The account is marked only when the refused
  request carried the token the account currently holds, so a request that
  was still on its way with an old token cannot disable a token that
  replaced it.
- **Rotating the app secret**: Meta signs with the new secret immediately.
  Update `META_APP_SECRET` and restart the API; deliveries in between fail
  verification with `401` and Meta retries them.
- **Rate limits**: Graph rate-limit answers are retried with the delay Meta
  asks for. A message is given up on once it is more than 24 hours old
  (counted from when it was queued, or last retried by a person) **and** has
  been attempted at least 5 times; it is then marked failed with the
  rate-limit reason. This limit applies to every channel provider's
  transient failures, not only to Meta. WhatsApp error 131048 ("spam rate
  limit") is a restriction on the business number, not a throughput limit:
  it is not retried, and the message fails with
  `whatsapp_spam_rate_limited`. Other failures are not retried blindly:
  Meta's send APIs have no idempotency key, so a send that got no answer is
  marked "unconfirmed" instead of being sent twice.
- **Slow sends**: a media upload to Meta is given 45 seconds. The outbound
  dispatcher sends for up to 4 channel accounts at once, one message at a
  time per account and in order, and extends the lease of a send that is
  still running. A slow upload therefore delays later messages of the same
  account only.
- **Statuses for unknown messages**: a status or reaction that names a
  message this workspace does not hold (sent by another tool on the same
  number, or before the account was connected) is retried for one hour
  from when it was first received and then quarantined in the event inbox
  with `message_dependency_expired`. This limit applies to every channel
  provider.
- **Media**: inbound files are fetched after the message arrives, through the
  attachment queue, with the account's token, only over HTTPS and only from
  Meta's own hosts (`*.fbcdn.net`, `*.fbsbx.com`, `*.cdninstagram.com`,
  `*.facebook.com`, `*.instagram.com`, `*.whatsapp.net`, `*.whatsapp.com`).
  The API container needs outbound HTTPS to those and to
  `graph.facebook.com`.
- **Logs**: the application never logs an access token or the app secret.
  Meta sends the verify token in the query string of the webhook handshake
  (`hub.verify_token`); the API request log and the bundled HAProxy log
  replace the query string of `/api/channel-ingress/meta`, and of mistyped
  forms of it, with a placeholder. A proxy or CDN of your own in front of the deployment logs
  that URL according to its own configuration. The verify token only
  protects the handshake; deliveries are authenticated by the app secret.
- **Outbound proxies**: at connect, the server asks Meta's `debug_token`
  endpoint about the pasted access token, and that endpoint takes the token
  as a query parameter. Every other Graph call sends the token only in the
  `Authorization` header. If outbound HTTPS from the API passes through a
  TLS-inspecting proxy that logs URLs, that proxy records the token at
  connect time.

## Known limits and follow-ups

- **Event inbox rows are never deleted.** Nothing removes `applied` or
  `quarantined` rows from a workspace's `channel_event_inbox`, except
  permanently deleting the channel account. This was already so for
  Telegram and the gateways. The Meta channels add about three rows per
  inbound message, one per delivery status, and one per follow-up job
  (echo, receipt, reaction); follow-up rows of Instagram hold the message
  text. The growth has not been measured. Deleting settled rows after a
  period longer than Meta's 7-day redelivery window is planned as a
  separate change.
- **The quarantine query lists follow-up jobs too.** Rows whose
  `external_event_scope` is `messenger:follow-up:v1` or
  `instagram:follow-up:v1` are follow-up jobs, not provider events. A
  quarantined one with `message_dependency_missing` is a receipt, reaction
  or echo for a message this workspace does not hold.
- **Nothing here was run against the live Meta API.** Request and response
  shapes, error codes and the default Graph version come from Meta's
  documentation. In particular, that removing the app from a Page
  (`DELETE /{page-id}/subscribed_apps`) also stops the linked Instagram
  account's deliveries is taken from that documentation; the code keeps the
  installation while either channel uses the Page.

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
