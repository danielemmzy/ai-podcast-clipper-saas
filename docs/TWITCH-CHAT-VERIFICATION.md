# Twitch chat replay: Client-ID requirement and verification

Status: **blocked on operator input.** The parser, pagination, timeout and
failure handling are implemented and covered by mocked tests. No live Twitch
chat request has been made, and none should be made until the operator supplies
a Client-ID and explicitly approves one verification run.

## 1. What the code actually requires

`createTwitchGqlChatFetcher` (in
`ai-podcast-clipper-frontend/src/lib/sources/twitch-chat.ts`) sends a `POST` to:

```
https://gql.twitch.tv/gql
```

with the header:

```
Client-ID: <twitch-application-client-id>
```

The exact requirement is:

- **A Twitch application Client-ID.** It is the public identifier from a Twitch
  application registered at <https://dev.twitch.tv/console/apps>. It is not a
  user OAuth token, not a client secret, and not a password.
- The application only needs to exist; no scopes, redirect URI or user consent
  are used by the VOD-comments query.
- The VOD must be a normal, public VOD with chat replay retained. A clip, a live
  channel, a deleted VOD, or a VOD whose chat was disabled returns no usable
  replay; the fetcher correctly reports `null` and the pipeline continues.
- The VOD id is the numeric id from the `/videos/<id>` URL. The fetcher rejects
  anything else locally, before the network.

The module does **not** read environment variables. The composition root reads
the value and injects it:

```ts
const chatFetcher = createTwitchGqlChatFetcher({
  clientId: process.env.TWITCH_CLIENT_ID ?? "",
});
```

An empty or whitespace-only value throws at construction, so a missing
Client-ID is a configuration error rather than a silent anonymous request.

## 2. Supplying it through an ignored local file

Use the frontend's local env file:

```
ai-podcast-clipper-frontend/.env.local
```

Add one line:

```
TWITCH_CLIENT_ID="<operator-supplied value>"
```

That file is already ignored by both the repository root `.gitignore`
(`ai-podcast-clipper-frontend/.env*.local`) and the frontend `.gitignore`
(`.env*.local`). Confirm without printing the value:

```powershell
git check-ignore -v ai-podcast-clipper-frontend/.env.local
```

Rules for handling the value:

1. Never commit it, paste it into a ticket, chat, log, test fixture or error
   message.
2. Never print `process.env.TWITCH_CLIENT_ID`, `env.TWITCH_CLIENT_ID`, or a
   request object that contains it. The fetcher never includes the header in an
   error, and its errors are deliberately generic.
3. Do not reuse another person's Client-ID. If the operator does not have one,
   the chat half stays unverified and URL ingestion keeps `chatReplay: false`.
4. Do not add the variable to `.env.example` with a real value. A placeholder is
   acceptable only if it is obviously fake and empty.

## 3. Behaviour the mocked tests pin down

`tests/sources/twitch-chat.test.ts` covers:

- GraphQL pagination with `hasNextPage` / `endCursor`, and cursor forwarding.
- Normalisation of `contentOffsetSeconds` into the `{ comments: [...] }` shape
  the pure parser consumes.
- Half-open window counting, including the 30 s overlap.
- Unavailable chat: HTTP 4xx/5xx, a thrown transport error, `video: null`,
  `comments: null`, a GraphQL `errors` payload, and non-JSON bodies all return
  `null` instead of failing the chunk.
- HTTP 429 is treated as unavailable chat, with exactly one request and no
  retry loop.
- A request that outlives `timeoutMs` is aborted and returns `null`.
- A page that claims `hasNextPage: true` but supplies no cursor stops cleanly
  rather than re-requesting page one.
- `maxPages` bounds a cursor that never advances, and `maxComments` caps a
  very large replay.
- Invalid VOD ids never reach the network.
- A missing Client-ID throws at construction; a padded Client-ID is trimmed
  before it is sent.

These are the properties a live run is meant to confirm, not re-derive.

## 4. The one approved live check (not yet run)

When the operator supplies the Client-ID and explicitly approves **one** live
chat request:

1. Put the value in `.env.local` as above. Do not export it in a shell history
   that will be shared.
2. Use a known public VOD with retained chat (for example the media-verified VOD
   `2929918154`) and a small window, e.g. `0–60 s` and `60–120 s`.
3. Print only: the VOD id, the window boundaries, the two counts, and whether
   the result was `null`. Never print headers, the request body, or the
   environment.
4. Expect counts, not a specific number: chat volume is live data. A successful
   run proves the Client-ID is accepted and the offsets map into the windows.
5. Delete the temporary script/output afterwards. Do not add a long-lived
   chat-verification script to the repository unless it reads the env var
   directly and redacts it by construction.

If the run returns `null`, classify it before changing code:

| Symptom | Likely cause | Action |
|---|---|---|
| HTTP 401/403 | Client-ID rejected or wrong app | Ask the operator to check the app; do not retry with another id |
| HTTP 429 | Rate limited | Wait; chat is optional and the chunk continues |
| Empty `comments` | Chat disabled or not retained | Treat as a silent chat, not a bug |
| Timeout | Network or endpoint slow | Re-run once only with explicit approval |

## 5. What is still missing

- The operator-supplied Client-ID.
- Explicit approval for the single live chat request.
- A composition root that injects the fetcher into `createYtDlpAdapter` for
  Twitch. Until then the default registry still reports
  `chatReplay: false`, by design.
