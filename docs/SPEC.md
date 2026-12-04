# Gino's Split Lab (code name Evenly): product and engineering spec (v1)

吉諾分帳所 / Gino's Split Lab (code name Evenly, its name until 2026-10-16) is a free Splitwise-style web app for recording shared costs on trips and
while living together, and working out who pays whom. Owner: Gino Chang. Users: Gino and his
friends (Taiwanese and international), mostly on iPhones (Safari, often added to the Home
Screen), sometimes on a laptop.

Primary jobs, in order:
1. Record an expense in under 10 seconds on a phone.
2. See at a glance who owes whom and how much, per group and overall, per currency.
3. Settle up: record a payment and see the other person's Venmo / Zelle / LINE Pay / bank info.

Writing rules for every file in this repo: never use the em dash or en dash characters (a hook
rejects them; use commas, colons, parentheses, 「」); US spelling in English.

## 1. Architecture

- `src/shared/` pure TypeScript used by both sides (no DOM, no Workers APIs). DONE and tested:
  `currencies.ts`, `money.ts`, `alloc.ts`, `split.ts`, `balances.ts`, `settle.ts`, `summary.ts`,
  `dates.ts`, `categories.ts`, `receipts.ts` (an entry's receipt photos, `photosOf`), `types.ts`
  (the API contract). Read them before writing code; do not
  change their exported signatures without telling the integrator.
- `src/worker/` Cloudflare Worker (Hono 4 router, zod 3 validation, D1, Workers AI to read receipt
  photos, Workers KV to keep them with their expenses, Web Push, and APNs for the iPhone app's
  notifications). Deployed as `evenly-api` (production) and `evenly-api-staging`, each together
  with the built web app (section 8.8). Config in `wrangler.toml`, schema in `migrations/`. Crons,
  production only: daily `0 9 * * *` and the push sender every minute (`* * * * *`).
- `src/web/` React 19 single-page app, built by Vite 7, hash routing (`#/g/<id>`). PWA with a
  hand-written service worker (`public/sw.js`) and IndexedDB cache + outbox for offline use.
- One origin: the Worker serves the app (Workers Static Assets, `wrangler.toml [assets]`, directory
  `./dist`) and `/api` on https://split.ginochang.com, so the session can live in an HttpOnly
  cookie (section 3). `run_worker_first = ["/api/*", "/", "/index.html"]`: the API and page loads
  of the app itself run the Worker (it renews the session cookies on the page's own answer); every
  other path is a file. `not_found_handling = "none"`: a path with no file reaches the Worker,
  which sends a page load to `/` (302, query kept) and answers anything else, a missing `/assets/`
  file included, with a JSON 404 (never index.html, which a cache would keep under that file's
  name). Staging serves its own app the same way on
  https://evenly-api-staging.richlovegod.workers.dev/. The custom domain has been the Worker's since
  the cutover of 2026-10-17 (wrangler.toml `routes`; before it, GitHub Pages served the app there).
  Since iPhone builds after 1.1 call `/api` on it, the ginochang.com zone's security settings stand
  in front of the app's API too, and must not challenge `/api/*` there (section 8.8).
- https://evenly-api.richlovegod.workers.dev stays on (`workers_dev = true`) for app builds from
  before the move, still open on phones, which call it cross-origin with a Bearer token, and for
  the App Store iPhone app 1.0 and 1.1, which call it with a Bearer token too and would fail every
  request without it until their users update. iPhone builds after 1.1 call `/api` on
  https://split.ginochang.com (a Bearer token, no cookies, no Origin; review A2-04). Keep
  `workers_dev` on until 1.0 and 1.1 are gone from phones.
- GitHub Pages gets no new builds (`scripts/deploy-web.sh` is retired) and only redirects: the
  `gh-pages` branch stays as it is, since its `CNAME` file keeps GitHub answering
  https://richlovegod.github.io/evenly/<path> with a 301 to https://split.ginochang.com/<path>.
- Imports between folders are relative (`../../shared/split`), no path aliases.
- Tests: Vitest for `src/shared` and pure web/worker helpers (`tests/`), Node scripts for API tests
  against staging, Playwright WebKit (iPhone 14) for UI flows.

## 2. Money rules (implemented in src/shared)

- Every amount is an integer in the currency's minor units (`currencies.ts` decimals; TWD, JPY,
  KRW, VND, IDR, HUF use 0). Never store floats for money.
- An expense has its own `currency` and an `fxRate` (1 major unit of expense currency = fxRate major
  units of the group currency, 1 when equal). Balances are always computed in the group currency
  with `balances.toBase()`, which converts the total once and then allocates it back over payers
  and sharers, so every expense nets to exactly 0.
- Shares come from `split.computeSharesFor(expenseId, total, split)`: rounding leftovers follow a
  fair, stable order hashed from the expense id (`alloc.fairOrder`), so re-saving never moves a
  unit and leftovers do not always land on the payer (Splitwise dropped "the payer absorbs it" as
  unfair to people who pay often). The server recomputes shares and never trusts the client.
- Payers: `split.checkPayers(total, payers)` (positive amounts that sum to the total).
- A payment (settle up) is an entry with `kind: 'payment'`, `payers = [{sender, amount}]`,
  `split = {method: 'exact', entries: [{memberId: recipient, value: amount}]}`, category `payment`,
  description `''` (the UI renders "A 付給 B").
- Refunds (退款, since 2026-10-26): `kind: 'refund'`, money coming back (a deposit returned, an item
  sent back, a booking cancelled), exactly a negative expense. Stored like an expense with positive
  amounts: `payers` are who got the money back (default me), the split whose money it is (default
  everyone equally), any split method, a category, a description (required, like an expense's).
  `balances.toBase()` gives it with every amount negated, so nets, plans and spending take it off
  with no case of their own; `memberEffect()` negates `paid` and `owed` the same way;
  `spendTotals()` skips payments only, so a refund subtracts from `spent`, from its category, and
  from the receivers' `paid` and everyone's `share`. Example: Gino got back a ¥30,000 deposit that
  four people paid equally: Gino -22,500, each of the other three +7,500, and the plan is three
  transfers of ¥7,500 from Gino. A refund in another currency uses the expense rules (one
  conversion, then allocated back). It never repeats (the Worker stores `repeat: 'none'`).
  `refundOf` links a refund started from an expense (記一筆退款) to that expense; no math reads it.
  The words: rows 「Gino 收到退款 ¥30,000」 / "Gino got back ¥30,000" with a 退款 tag; my effect
  你可以拿回 / "You get back" (above zero) and 你要還 / "You owe" (below zero), not 你借出 / 你借入
  (nobody lent or borrowed anything); the feed and notifications 「Gino 新增了退款「押金」 ¥30,000」 /
  `Gino added the refund "Deposit" (¥30,000)`, the description without its 「退款：」 prefix
  (`shared/refunds.ts`). Clients from before refunds see each one as the expense with the same
  effect (section 6, Compatibility).
- Settle-up plan: `settle.settlementPlan()`: simplified (group.simplify, default on) or pairwise.
- Group summary for dashboards: `summary.computeGroupSummary()`; the Worker stores it in
  `groups.summary` after every change, tagged with the group version (`forVersion`) and
  `SUMMARY_VERSION`; a stale summary is recomputed on read.

## 3. Accounts and identity

- A new account needs an email, confirmed with a 6-digit code sent to it (since 2026-10-25;
  "Email codes" below), because device-only accounts were lost with the device. The welcome page
  takes a name and an email and mails a code (`POST /api/auth/email/start`); the code
  (`POST /api/auth/email/verify`) makes the account with that email confirmed, or, when an
  account has the email already, signs in to it (the app says 歡迎回來，{name}). Signing in on
  another device is the same code, no password. The invite and claim pages ask for the email the
  same way when nobody is signed in (a sheet, 用 Email 加入), then join.
- Sign in with Google (the web app since 2026-10-25, the iPhone app from 1.1; "Google" below):
  使用 Google 帳戶登入 on the welcome page and 登入 signs in to the account linked to that Google
  account, or links the account that has its email, or makes one with Google's name and the email
  confirmed. Sign in with Apple (the web and the iPhone app, since 2026-10-29; "Apple" below) does
  the same with an Apple ID, and its button comes first (App Review requires Apple's once the app
  offers Google's). Either can also be linked from 我的 > 登入方式 to the account signed in, whatever
  its email ("Linking from 我的" below). Email codes and passwords stay.
- `POST /api/auth/signup {name}` makes an account from a name alone (a "device-only" account)
  and nothing else: an email or a password in the body is 400 `email_requires_code` and makes
  nothing. An email nobody confirmed would let someone make an account with another person's
  address and a password of their own, which that person's first code sign-in would then land in.
  Signup stays for older clients, the native iOS app until it moves to email codes (it sends a name
  only), and every test script; the web app no longer calls it. Accounts from before keep
  working, and the app nudges (not forces) the ones without a confirmed email to add or confirm
  one ("換手機或清除瀏覽器資料後，用它收驗證碼就能登入").
- Email: the sign-in identifier (NFKC, trimmed, lowercase, at most 120 characters; one account
  each). `users.email_verified_at` says when a code confirmed it (UserDTO `emailVerified`); a code
  sign-in also confirms an email set before email codes (signup and `POST /api/me/credentials`
  took one without a code then), and the first sign-in that proves such an email takes the
  account over ("An unconfirmed email" below). An email is added or changed only with a code
  (`POST /api/me/email/start` and `/verify`); `POST /api/me/credentials` sets or changes the
  password and never the email. The only email the service sends is the code.
- Password: optional, for an account with a confirmed email, and kept by accounts that had one
  (the App Review demo account, appreview@ginochang.com, signs in with it). `POST /api/auth/login`
  is unchanged. A forgotten password needs no reset email: the password form offers 忘記密碼？用驗證碼登入.
  Its side effect (review A8-06): with a forgotten password, changing the password and deleting the
  account are blocked in both apps, since `POST /api/me/credentials` and `DELETE /api/me` ask for
  the current one. For now the delete flow's wrong-password message names gino@ginochang.com (the
  web's AccountActions, the iPhone's 刪除帳號), who can make a reset link or delete the account. The
  preferred later fix is a server decision: a fresh code to the confirmed email stands in for the
  password (for example `POST /api/me/delete/start`, then `DELETE /api/me {code}`), or such a code
  clears the password.
  Passwords >= 8 characters.
  The typed password never leaves the device: the browser sends a key derived with PBKDF2-SHA256,
  210,000 iterations, salted with the email (`src/web/lib/crypto.ts`), and the Worker stores
  PBKDF2-SHA256 of that key, 4,000 iterations, 16-byte salt (a stored hash keeps its own count, up
  to the Workers maximum of 100,000). Since the key is salted with the email, a new email removes
  the password (`passwordCleared`; the app warns first).
- Sessions: 32 random bytes, base64url (43 characters); the DB stores only SHA-256(token), which is
  the session id. A session lasts 365 days after its last use (`last_used_at` and `expires_at` are
  written at most once an hour). How a request carries it depends on where the API is
  (`config.ts` AUTH_MODE, section 8.1).
- Cookie mode (the app on the Worker's own origin, production and staging): the Worker sets and
  clears two cookies, never page script, both `__Host-` (Secure, `Path=/`, no `Domain`, so sibling
  `*.ginochang.com` sites cannot set or overwrite them), SameSite=Lax, Max-Age one year:
  `__Host-evenly_session=<token>` (HttpOnly) and `__Host-evenly_user=<user id>`, a readable marker
  that tells the page at start who is signed in, with no request and offline. Safari's 7-day limit
  on storage a script can write does not touch them. Requests carry no token; they name the
  account the tab expects in `X-Evenly-User`.
- Renewal on page loads only: a top-level load of `/` or `/index.html` (`Sec-Fetch-Mode: navigate`
  with `Sec-Fetch-Dest` `document` or absent, or no `Sec-Fetch-Mode` at all, as from Safari before
  16.4) gets both cookies again for a full year and slides the session. API answers, a fetch of
  `/` (the service worker's install) and frames never renew them: WebKit caps a cookie that such an
  answer sets to 7 days when the connection went to another of the site's addresses (its
  third-party IP defense), and that copy would replace the year-long one. Apart from sign-ins and
  `POST /api/auth/cookie`, an API answer sends them only to put right a marker that does not name
  the session's account.
- Token copy: the app also keeps the token in `localStorage['evenly.token']` (its account in
  `evenly.tokenUser`) but never sends it while the marker names that account. It is used only when
  the cookies are gone and localStorage is not (a Home Screen app whose capped cookie ran out): the
  app then starts on it as Bearer and puts it back into the cookies with `POST /api/auth/cookie`,
  as it does with a token an older build left. A copy recorded for another account than the
  marker's is dropped once GET /api/me with the cookie names the marker's account (until then the
  page only hides another account's copy, cached data and queued changes: a marker alone never
  deletes anything). The page reads the marker by its exact name, trimming only spaces and tabs, and
  treats two such pairs as no marker (a sibling site could plant a look-alike). A browser that keeps no cookies for the site (after a sign-in, a
  request with the cookie alone finds none, even after one `POST /api/auth/cookie`) stays on Bearer
  for good (`localStorage['evenly.auth'] = 'bearer'`).
- Bearer mode (the API on another origin: vite dev, vite preview, tests that set
  `localStorage['evenly.api']`), and old app builds and scripts: `Authorization: Bearer <token>`,
  the token in `localStorage['evenly.token']`. An `Authorization` header wins over a cookie and is
  the only thing the Worker reads; a bad token is signed out, never a fall back to the cookie.
- CSRF: a cookie request with a method other than GET, HEAD or OPTIONS must come from this origin
  (`Sec-Fetch-Site: same-origin`; without that header, an `Origin` equal to the Worker's own), else
  403 `forbidden`, never 401 (a 401 signs the app out). SameSite=Lax still sends the cookie from
  sibling sites such as award.ginochang.com, and `readJson` takes a text/plain body.
- `session_changed`: a cookie request whose `X-Evenly-User` names another account than the cookie's
  session is 401 `session_changed` (another tab switched accounts); the cookies stay. The app also
  checks the marker before each such request and sends nothing when it changed. Either way the tab
  reloads into the browser's sign-in, as other tabs do on the `{type: 'session'}` message that a
  sign-in, sign-out or token move sends, and when they come to the front; a fourth such reload
  within a minute signs the tab out instead.
- A cookie naming a missing, expired or malformed session (or a marker without its session cookie)
  is cleared, both cookies, on that answer, and the request counts as signed out.
- Signup, login, an email code, link and reset from a same-origin request set both cookies and
  delete the session the browser's cookie held before (the device is switching accounts or
  signing in again); from another origin they set no cookies and end nothing. Every caller gets
  the token in `AuthRes`. Signup over a live session cookie is 409 `already_signed_in`
  (`details.userId`) and creates nothing (a lost device-only account never comes back); an email
  code is a sign-in, so it replaces the cookie's session like login does.
- Logout, revoking the current device and `DELETE /api/me` clear both cookies when the cookie holds
  the session that ended. In cookie mode signing out needs a connection, since only the Worker can
  end an HttpOnly session: a failed call (offline, 5xx, 429) is shown on 我的 and nothing is
  cleared; a 401 means it had ended already, except 401 `session_changed`, after which the tab
  reloads.
- Sign in another device: a signed-in device asks `POST /api/auth/link-code` -> 8-character code
  (alphabet without 0/O/1/I/L, shown `XXXX-XXXX`) valid 10 minutes, one use, plus a QR of
  `<APP_URL>#/link/<code>`. The new device opens the link or types the code (`POST /api/auth/link`).
  The account has one open code at a time (a new one replaces it). A code belongs to the session
  that asked for it (`login_codes.session_id`, migration 0017): it ends with that session, by
  logout, signing that device out (我的 > 裝置, `DELETE /api/auth/sessions/:id`), a reset link or
  its expiry (review B1-01: a stolen session signed out could otherwise sign straight back in), and
  `POST /api/auth/link` takes it only while that session is live. Ending any other session of the
  account leaves it working, so signing an old device out on the 裝置 page, or an iPhone's late
  logout retry, does not kill the code shown beside it (review W6-correct-03); a code made before
  0017 names no session and is cancelled by ending any of the account's sessions, as before.
  `POST /api/auth/link-code` answers 401 `unauthorized` when its session ended while it ran, and
  makes no code. A code is deleted when it is spent; the daily job deletes the expired ones nobody
  used (review B4a-03).
- Password reset links (unchanged; an email code needs none): the owner (emails in the
  `OWNER_EMAILS` secret) can make a 30-minute reset link on the admin page (`#/admin`), never
  emailed; the person opens `#/reset/<token>` and sets a new password (all other sessions are
  revoked, and the account's open code to sign in another device with them). A link is deleted when
  it is spent, as a code is.
- Account deletion (`DELETE /api/me`): the user row is deleted, with its profile photo, its
  Google and Apple links (`users.google_sub` and `users.apple_sub` go with the row; Apple's grants
  are revoked once it is gone, "Apple" below) and the codes it asked for to add an email; their members become placeholders (FK `ON DELETE SET
  NULL`), so groups keep their history. Receipt photos the account uploaded stay with their
  expenses: they are the group's, like the expenses themselves.
- Profile photo (optional): a square photo on the account, so every device signed in to it shows
  it (section 6, Profile photo). The person sees it, and so does anyone who shares a group with
  them that they opened themselves (section 4, Payment details and photos).
  The first letter of the name on the member's color stays the fallback everywhere: placeholders,
  people without a photo, and a photo that does not load.

### Email codes
`src/worker/services/emailCodes.ts` (the rules) and `services/email.ts` (the message and Resend).
- A code is 6 digits from crypto random (a draw that would bias the result is drawn again), valid
  10 minutes, at most 5 tries (right or wrong), once. Two purposes: `sign_in` (POST
  /api/auth/email/*, for an address) and `add_email` (POST /api/me/email/*, for an address and the
  signed-in account). A new code for the same address and purpose replaces the older unused ones.
  The table keeps `SHA-256(id + ':' + code)` only (`email_codes`, section 5); the code itself is in
  the email and nowhere else (never logged).
- A try: the address is normalized (NFKC, trimmed, lowercase); the code may be typed in full
  width or with a space or hyphen. One statement takes the try on the newest live code (unused,
  unexpired, with tries left, and for `add_email` made for this account), so parallel guesses
  never pass 5; then SHA-256 and a constant-time comparison, against a dummy when no code waits
  (the same work either way). Wrong, expired, used or dead: 400 `code_invalid`, one failure. A
  right code is spent once the route's own checks pass: verify without an account for the address
  and without a name is 400 `name_required` and leaves the code unspent, so the app asks for a
  name and sends the same code again.
- Limits (`rate_limits`; an address is keyed by the first 32 hex characters of its SHA-256, never
  stored as text): asking for codes, per network (IPv4 as is, an IPv6 address by its /48, auth.ts
  `ipNetKey`; the other limits keep the /64) `EMAIL_IP_PER_HOUR` an hour (default 10) and
  `EMAIL_IP_PER_DAY` a day (default 20; staging 1000 for both, for tests), so one network spends at
  most 20 of the app's 90 a day (review B1-02: a script on 9 IPs could spend them all in a minute),
  and per address 3 in 15 minutes and 10 a day, the same pools for both start routes;
  wrong tries, 10 per address and 30 per IP in 15 minutes, counted on failures only and checked
  before the code is looked at (429 `rate_limited`, `retryAfter`). The whole app sends at most
  `EMAIL_GLOBAL_PER_DAY` a UTC day (default 90, under Resend's 100 a day; staging 10, since the
  quota is the Resend account's), counting only messages that go to Resend (a code that is only
  echoed, or never mailed, uses none): past it, and when Resend says its own daily or monthly quota
  is used up, 503 `email_quota` with `details.retryAfter` (and `Retry-After`) to 00:00 UTC. The send
  that reaches 80% of the day (72 of 90, `EMAIL_WARN_FRACTION`) writes one `console.error` line, with
  no address. The real protection is a Resend plan without the 100-a-day cap, which would let
  `EMAIL_GLOBAL_PER_DAY` rise to about 1,000: Gino's call (check Resend's current pricing).
- Delivery: Resend's REST API (`POST https://api.resend.com/emails`, the `RESEND_API_KEY`
  secret), from `EMAIL_FROM` ("吉諾分帳所 <login@ginochang.com>"), `reply_to` gino@ginochang.com,
  subject 「吉諾分帳所驗證碼：123456」 or "Gino's Split Lab code: 123456" in the person's language
  (the start's `locale`; for `add_email` the account's). Plain text and a small HTML version in the
  picture-book colors with the code large, 10 分鐘內有效 / valid for 10 minutes, and
  不是你本人操作的話，忽略這封信就好 / If this was not you, ignore this email; one link
  (https://split.ginochang.com/), no image, no tags, and nothing a person typed (anyone can make
  the Worker mail any address).
  Resend's open and click tracking are settings of the sending domain and stay off. A 10 s
  timeout; a message that does not go out takes its code with it and is 503 `email_unavailable`.
  Addresses on domains that never get mail (.test, .example, .invalid, .localhost, example.com,
  .net and .org) are given codes but never mailed (only bounces would come of it).
- Test mode: `EMAIL_DEV_ECHO = "1"` (staging vars only) adds the code to the start answer as
  `devCode`, which the UI tests read off the network and the code step shows as 測試模式. Never
  where `ENVIRONMENT` is production (or missing), whatever the flag says. Staging mails through
  Resend as well when it has `RESEND_API_KEY`; without it, staging only echoes. Production without
  the key answers 503 `email_unavailable`, before anything is written.
- Cleanup: the daily job deletes codes that have expired, used or not, so no record lasts much
  past a day; deleting an account deletes its `add_email` codes (and the cascade would).

### An unconfirmed email
Accounts from before 2026-10-25 may hold an email nobody proved (signup and
`POST /api/me/credentials` took one without a code), with a password whoever typed it set. The
first sign-in that proves that address, an email code, Google or Apple (`claimByEmail` in
`routes/auth.ts`), takes the account over: in one batch the email counts as confirmed, the
password goes, every Apple ID or Google account linked before goes (except the one this sign-in
links; Apple's grants are deleted with it and revoked at Apple after the answer), and every session
of the account ends (and with them its push subscriptions and iPhone devices, which belong to
sessions), with its codes to sign in another device and its pending links; Google's or Apple's
link goes in the same batch. Until the email is confirmed the account links nothing from 我的: 409
`email_unconfirmed` (`POST /api/me/apple`, the ticket, the pending `POST`), and the web's link
starts and the iPhone's ticket start end in `email_unconfirmed`, so whoever typed the address in
cannot keep a way in past the takeover. Its answer says `notice: "claimed"` (`EmailVerifyRes`,
`ProviderSignInRes`; the web's redirect `&notice=claimed`) only when that sign-in confirmed the
email and removed something (the password, a link, or a session), and the apps say once:
「為了安全，這個帳號原本的密碼已經清除，其他裝置也已登出。你可以到「我的 › 登入方式」重新設定密碼。」 / "For
your security, this account's old password was removed and its other devices were signed out. You
can set a new password under Me › Sign-in." (the web: a dialog, 知道了 or 設定密碼, which opens
我的). When the page moves on under the dialog (an invite, a join or a claim opening the group, or
登入 opening its page), the dialog is asked again on the new page, at most 6 pages
(`signInNotices.ts` `askOnLandingPage`, `NOTICE_PAGES`): only an answer given on the page where it
is shown opens 我的, and a page change never does (review B7-01). Signing in with the password and confirming the email on 我的 (`POST /api/me/email/verify`,
the account proving its own address) keeps the password, as before, and a sign-in to an email
confirmed earlier takes nothing.

### Google
`src/worker/services/google.ts` (the protocol) and the `/api/auth/google/*` routes in
`routes/auth.ts`; in the app `features/auth/SignInButtons.tsx` and `googleSignIn.ts`. OAuth 2.0's
authorization code flow with PKCE, run by the Worker: no Google script on our pages. The web app
uses it on the Worker's own origin (cookie mode), and the iPhone app through the same pages
("Google in the iPhone app" below); other Bearer clients are untouched.
- Offered when `GOOGLE_CLIENT_ID` (a var; "SET_ME" counts as missing) and the
  `GOOGLE_CLIENT_SECRET` secret are set and the request came to `APP_URL`'s origin, whose callback
  is the one registered at Google (production also answers on workers.dev); local wrangler dev on
  127.0.0.1 or localhost counts too. `GET /api/auth/providers` says so (`{google}`); the app hides
  the button otherwise, in Bearer mode, and inside LINE, Facebook, Instagram and other apps' web
  views, which Google refuses (`disallowed_useragent`; the in-app hint shows there instead).
- Start, `GET /api/auth/google/start?return=<hash route>&locale=&currency=`: a link the button
  opens as a page. Only from a page of this app (`Sec-Fetch-Site: same-origin`; without it, a
  Referer on this origin), else 登入 with `start`. 20 per IP in 15 minutes (`GOOGLE_IP_PER_15M`).
  It keeps the flow, a random state, nonce, PKCE verifier and secret (32 bytes each, base64url; the
  secret never leaves the cookie), the page to come back to (an app hash route of at most 300 path
  and query characters, else `/`; `/welcome` and `/login` become `/`; never a URL), the language
  (`locale`, else Accept-Language) and a new account's currency (`currency`, a known ISO 4217
  code, else none), in
  `__Host-evenly_google` (HttpOnly, Secure, `Path=/`, SameSite=Lax, Max-Age 600; a new start
  replaces it), and answers 302 to `https://accounts.google.com/o/oauth2/v2/auth` with
  `response_type=code`, `client_id`, `redirect_uri=<origin>/api/auth/google/callback`, `scope=openid
  email profile`, `state`, `nonce`, `code_challenge` (S256), `code_challenge_method=S256` and
  `prompt=select_account`.
- Callback, `GET /api/auth/google/callback?code&state` (or `?error=` when the person said no):
  nothing is counted or cleared until the state equals this browser's flow cookie's (constant
  time), so a page elsewhere that loads this address ends no sign-in in progress and spends no
  limit; then the flow cookie is cleared on this answer (one use) and it counts, 20 per IP in 15
  minutes. Google's `error` is `denied` (`access_denied`) or `failed`; no cookie or another state:
  `state`. The code goes to
  `https://oauth2.googleapis.com/token` with the client secret, the same redirect_uri and the
  PKCE verifier (10 s, no redirects); the id_token must be RS256 with a key from
  `https://www.googleapis.com/oauth2/v3/certs` (kept in memory as long as its Cache-Control
  says, at most a day; fetched again for a key id it does not hold), `iss` `accounts.google.com`
  or `https://accounts.google.com`, `aud` our client id (a list must hold it, with `azp` ours),
  `exp` not passed (60 s of clock skew), `iat` not in the future, the flow's `nonce` and a `sub`;
  its email counts only with `email_verified` true. Any other failure is `failed`.
- The account: the one whose `users.google_sub` is the token's `sub`, whatever its email is now,
  or none (`back`); only then is an email needed (none that Google verified: `unverified`; one no
  account can have: `failed`): the one that has it (NFKC, lowercase), confirmed or not, which gets
  the link (`linked`; an email nobody had confirmed is taken over, "An unconfirmed email" above);
  else a new account (`new`) named with Google's given name, else its full name (trimmed, cut to
  60 characters without splitting one; else the email's part before @), the email confirmed, the
  start's language and currency (else that language's default), as at signup. An account with the
  email that is linked to another Google account is refused (`linked_other`): its owner signs in
  with a code. A race with another request (the same `sub` or email taken a moment ago) looks
  again.
- Then a session in both cookies, and the session the browser's cookie held before deleted, as
  every sign-in (`startCookieSession`; the callback is a cross-site page load, so the flow cookie,
  which only a same-origin start can set, stands in for the same-origin check). The answer is 302
  to `/?google=<new|back|linked>#<return path>` (`/?google=linked&notice=claimed#...` when it took
  an unconfirmed email over) with `Referrer-Policy: no-referrer`; every
  failure is 302 to `/?google_error=<code>#/login` (`GoogleErrorCode`: `unavailable`, `start`,
  `denied`, `state`, `failed`, `unverified`, `linked_other`, `rate_limited`, `server`).
- The app takes the flag out of the address at start (`history.replaceState`). A sign-in waits
  for the store, which ends it as an in-app sign-in ends (`actions.googleArrived`: the account's
  language, the changes held for it on this device, the other tabs told), drops the remembered
  return path (the callback opened it), and toasts 歡迎回來，{name} for `back` and
  歡迎回來，{name}。這個帳號之後也可以用 Google 登入 for `linked` (none for a new account, as after a
  code); `notice=claimed` adds the dialog of "An unconfirmed email". An error shows on 登入 above
  the button, in both languages.
- Kept: the Google account id in `users.google_sub` (never sent to a client: UserDTO says
  `googleLinked`, and so does the export), the email, and the name only as a new account's
  starting name. Nothing else from Google (no picture, no contacts, no Drive, no access or refresh
  token). Nothing logged holds the code, a token, the verifier or an address: failures log their
  name, the token endpoint its status and Google's error name.
- No unlink in v1 (section 10); 我的 > 登入方式 shows 已連結 or 連結 ("Linking from 我的" below).
  Changing the email keeps the link (it is the Google account, not the address).

### Google in the iPhone app
The same flow, started and ended by the app (since 2026-10-29, for 1.1); the app never gets a
session cookie, only a code it exchanges.
- `GET /api/auth/providers?client=ios` says `google` when Google is set up and `apple` is true too
  (App Review 4.8 wants Sign in with Apple beside it), whatever site was asked (the app's API is on
  workers.dev in production), and gives `googleStartUrl`, `<APP_URL origin>/api/auth/google/start`
  (null whenever `google` is false): Google's callback is registered on APP_URL's origin only. The
  same Worker and D1 answer on both origins.
- The way back is https on that host, `https://<host>/app/auth/google`, never a custom URL scheme,
  which any installed app could claim, run our start with and take the code: the app's
  ASWebAuthenticationSession waits with `.https(host:path:)`, which iOS hands only to the app the
  host is associated with (webcredentials). `GET /.well-known/apple-app-site-association` (on every
  host of the Worker, `application/json`, no redirect) says
  `{"webcredentials":{"apps":["7XHV5223X7.com.ginochang.evenly"]}}`; iPhones read it through
  Apple's CDN (`https://app-site-association.cdn-apple.com/a/v1/<host>`). Opened in a plain
  browser, `GET /app/auth/google` is a small zh and en page saying to go back to the app (no
  script, nothing kept, never the code).
- The app opens `<googleStartUrl>?client=ios&challenge=<base64url SHA-256 of a verifier>&locale=&currency=`;
  the verifier (RFC 7636, 43 to 128 characters) stays in the app's memory. No startedHere: only
  the app that holds the verifier can use the answer. A request a page made (`Sec-Fetch-Site`
  `cross-site` or `same-site`: an image, a link, window.open) is refused with `start` before it
  counts or sets a cookie, so a page elsewhere neither spends the network's starts nor replaces a
  web sign-in's flow cookie; the app's own load sends `none` or no Fetch Metadata, never refused.
  These starts count under their own key, so they spend none of the web's. The flow cookie also keeps
  `client: 'ios'` and the challenge, and the state sent to Google is marked `i.` (a web link's
  `l.`), so a callback whose cookie is gone still sends its error to the right place. No
  challenge, or a malformed one: `start`.
- The callback keeps a one-time code (`google_sign_in_codes`: its SHA-256 only, 5 minutes, one
  use, with the challenge and what Google verified: the `sub`, the email, the names, and the
  start's language and currency) and answers 302 to `https://<host>/app/auth/google?code=<43
  characters>`, with no cookie and no session. No account is found or made yet, so a code nobody
  exchanges changes nothing; a code is handed over only for a sign-in that can end in an account
  (one linked to the `sub`, or an email an account can have: else `unverified` or `failed`). Every
  failure: `https://<host>/app/auth/google?error=<GoogleErrorCode>`.
- `POST /api/auth/google/exchange {code, verifier}`, on the app's own API origin: the first
  exchange spends the code, right or wrong; the verifier's challenge must be the kept one
  (constant time); only then is the account found or made, by the web's rules, and a Bearer session
  made as for the app's other sign-ins: `ProviderSignInRes` (AuthRes plus `arrival`, and
  `notice: "claimed"` as above). 401 `code_invalid` otherwise (unknown, used, expired, the wrong
  verifier), 409 `linked_other`. A browser request from another site (`Sec-Fetch-Site`
  `cross-site` or `same-site`, or an `Origin` that is neither this site nor in `ALLOWED_ORIGINS`) is
  403 `forbidden` before anything is counted; the app sends neither. GOOGLE_IP_PER_15M an IP in 15
  minutes.
- Linking from the app's 我的 > 登入方式: `POST /api/me/google/ticket` answers `{url}`,
  `<APP_URL origin>/api/auth/google/start?client=ios&ticket=<43 characters>`, a ticket good once
  for 5 minutes (`google_app_codes`, kind `link`, with the account and the session that asked; a
  new one replaces an unused older one). The app opens it with that session as
  `X-Evenly-Session: <token>` (ASWebAuthenticationSession's `additionalHeaderFields`, iOS 17.4 and
  later, whose names must start with X-; `Authorization: Bearer` works too), and the start spends
  the ticket only for that session, so a ticket URL that reached anyone else links nothing
  (unknown, used, expired, without the header or another session's: `start`, the ticket left as
  it was). The account and session are bound to the flow (`sign_in_flows`, below), and the
  callback, while that session lives (else `state`), keeps the Google account as a pending link
  and answers `https://<host>/app/auth/google?pending=<id>`, which the app asks about before it
  links ("Linking from 我的" below).
- A code or ticket is deleted when it is spent (`DELETE ... RETURNING`, so it still goes once); the
  daily job deletes the expired ones nobody used (review B4a-03).
- What a flow is bound to never rides in its cookie: anyone can write their own browser's cookies.
  A start that links (the web's `link=1`, the iPhone app's ticket), and a web Sign in with Apple
  started in a signed-in browser, keep the account and session in `sign_in_flows`, found by the
  SHA-256 of the flow cookie's secret, which never goes to Google or Apple, with the SHA-256 of
  the state to compare: an authorize URL that leaked (it carries the state and the nonce) names no
  binding, and a callback with a known state but not the secret finds none and leaves it. 10
  minutes, taken once by the callback; the cookie holds only random values and says whether the
  flow is a link, which must agree with the server's row (else `state`).

### Linking from 我的
- On the web, 我的 > 登入方式 shows Apple and Google: 已連結, 連結 where it can work (the site
  offers it, cookie mode, not in another app's web view), or 未連結. 連結 is
  `/api/auth/apple/start?link=1` or `/api/auth/google/start?link=1`, a page load from the app with
  the session cookie, whose account and session are bound to the flow on the server
  (`sign_in_flows`). The callback links nothing: while that session lives (else `state`, before
  Apple or Google is asked), it keeps the Apple ID or Google account it verified as a pending link
  and answers `/?link_pending=<id>#/account`; failures are `?<provider>_link=<code>` as before.
- A pending link (`pending_links`, `services/links.ts`): the provider, its `sub`, the email it gave
  (a relay address included) and, for Apple, the grant the exchange made, for the account and the
  session that started it, 10 minutes, once, keyed by the SHA-256 of the id the client gets. The
  client asks first: `GET /api/me/links/pending/<id>` -> `{provider, email, expiresAt}`, shown as
  「把 Google 帳戶 {email} 連結到這個帳號？」 (Apple's 「把 Apple 帳號 {email} 連結到這個帳號？」 with the
  address as Apple gave it, a Hide My Email one included: it is unique to that Apple ID and this
  service, so someone else's is told apart; 「把這個 Apple 帳號連結到這個帳號？」 when Apple gave none)
  and 「連結後，也能用 Google 登入這個帳號。如果你剛才沒有在 Google 的頁面完成登入，請按「取消」。」, with 連結
  and 取消; the words call it Apple's current name, 「Apple 帳號」 / "Apple Account", never Apple ID.
  A Google link is kept only with the email Google verified: an answer granted without the email
  scope (an edited consent URL) or with no verified email is `unverified`, so the question always
  names the account. 我的 then says 「Google 沒有提供這個帳戶驗證過的 Email，所以不能連結。請換一個
  Google 帳戶。」 / "Google did not share a verified email for this account, so it can't be linked.
  Try another Google account." (`googleLinkErrorText`; the person is signed in, so no link's words
  say to sign in: `start` is 「連結的時間過了，請再試一次。」, `denied` 「已取消連結 Google。」,
  `unavailable` 「現在不能連結 Google，請稍後再試。」, `failed`, `server` and `linked_other`
  「沒能連結 Google，請再試一次。」, as the iPhone app says them). Apple's twin is `appleLinkErrorText`
  (review B7-03): `start` 「連結的時間過了，請再試一次。」, `denied` 「已取消連結 Apple。」, `unavailable`
  「現在不能連結 Apple，請稍後再試。」, `failed`, `server`, `no_email` and `linked_other`
  「沒能連結 Apple，請再試一次。」; `state`, `rate_limited`, `apple_taken`, `already_linked` and
  `email_unconfirmed` read as the sign-in page's words. No link's words tell a signed-in person to
  sign in (they used to say 使用 Apple 登入 or an email code). 連結 is `POST` (the link, below; Apple's grant kept for the account), 取消
  `DELETE` (an Apple grant that no account keeps is revoked); anything but this session's live
  pending link is 404 `not_found`. So a flow someone else started or finished (a leaked URL, a
  lure to a callback with their own code) links nothing the person did not see and accept. The
  daily job deletes expired pending links, and first settles every expired Apple one's grant (kept
  for the account that has that Apple ID by then, else revoked), oldest first, 25 a page, at most
  250 a run so its queries and requests stay under the Workers limits (the rest wait a day).
- The link (`linkProvider`), whatever email the Apple ID or Google account has, changes neither the
  account's email nor its session. The same one again is fine; 409 `already_linked` when this
  account has a different one; 409 `email_unconfirmed` when this account's email is set and not
  confirmed ("An unconfirmed email"); 409 `apple_taken` or `google_taken` when another account has it,
  unless that account is empty: then in one batch the `sub` (and Apple's grants) move here and the
  empty account is deleted with its sessions (`movedFromEmpty: true`; the apps say
  「已連結 Apple。之前用它建立的空帳號已經刪除。」). Empty is all of: no `members` rows (never in a group or
  a 1:1 ledger, so no entries, comments or history either), no password, no other provider, and an
  email that is none, a relay address, or the provider's own for the account being linked. It is
  checked inside the batch, which rolls back (and the 409 stays) if it no longer holds. This is
  what makes the Hide My Email advice work: the new relay account a sign-in made a moment ago
  gives its Apple ID up to the old account that links it. One made on a friend's invite page has
  a 1:1 ledger at once and is not empty: then `apple_taken`'s words say the way out, sign in to it
  and delete it (it has no password to ask for), then link (the support page says the same).
- The iPhone app links Apple with `POST /api/me/apple` (no browser in between, so no pending link;
  `{user, movedFromEmpty}`) and Google with a ticket (above).
- No unlinking in 1.1 (section 10).
- An account with Apple or Google linked and no email is never asked for one (no 保護你的帳號 on
  總覽, no 加上 Email on 我的): that sign-in finds it on any device. One with an email nobody
  confirmed is still asked to confirm (or change) it, linked or not: until then the first code sent
  to it would take the account over ("An unconfirmed email").

### Apple
`src/worker/services/apple.ts` (the protocol), the `/api/auth/apple*` routes in `routes/auth.ts`
and `POST /api/me/apple` in `routes/me.ts`; in the app `features/auth/SignInButtons.tsx` and
`appleSignIn.ts`. No Apple script on our pages.
- Set up by the vars `APPLE_SIGNIN_KEY_ID` (GHDBRV8WZW), `APPLE_TEAM_ID` (7XHV5223X7),
  `APPLE_APP_ID` (com.ginochang.evenly, the iPhone app's client_id and the primary App ID) and
  `APPLE_SERVICES_ID` (com.ginochang.evenly.web, the web's, grouped with the App ID so a person's
  `sub` is the same in both), and the secret `APPLE_SIGNIN_KEY`, Apple's .p8 as it is, imported
  once per isolate (P-256). `GET /api/auth/providers` says `apple` when the key imports and the
  client id is set: for the web on APP_URL's origin, as for Google (its return URLs, registered on
  the Services ID, are production's and staging's callback); with `?client=ios` wherever.
- The client secret: an ES256 JWT, header `kid` the key id, claims `iss` the team, `sub` the
  client id, `aud` `https://appleid.apple.com`, `iat`, and `exp` five minutes on; signed for each
  request (`es256Jwt`, shared with APNs).
- The identity token: RS256 with a key from `https://appleid.apple.com/auth/keys` (Apple answers
  no-store: kept a day per isolate, fetched again for an unknown `kid`, at most once a minute),
  `iss` `https://appleid.apple.com`, `aud` the client (the bundle id for the app, the Services ID
  for the web), `exp` not passed (60 s of skew), `iat` not in the future, the nonce (the app's: the
  SHA-256 in lowercase hex of the raw nonce it sends; the web's: the flow's own) and `sub`. Its
  `email` counts only with `email_verified` true (a boolean or "true": Sign in with Apple at Work
  & School may not verify), normalized as an email code's; `is_private_email`, or the domain
  `privaterelay.appleid.com`, marks a Hide My Email address.
- The code exchange, which a sign-in needs: `POST https://appleid.apple.com/auth/token` with
  `client_id`, `client_secret`, `code` and `grant_type=authorization_code` (the web adds
  `redirect_uri`), 10 s, no redirects. The id_token it returns must name the same `sub`. A refusal
  or no answer fails the sign-in (`apple_unavailable`, the web's `unavailable`). Its refresh token
  goes in `apple_grants`, one row per account and client (the newest), kept only to revoke it.
- The account, by Google's rules: the one whose `users.apple_sub` is the `sub` (`back`, whatever its
  email, with or without one in the token); else the one with the email, confirmed or not, which
  gets the link (`linked`; an email nobody had confirmed is taken over, "An unconfirmed email"),
  or is refused when it has another `apple_sub` (`linked_other`); else a new account (`new`) with
  the email, a relay address included, confirmed now, the client's language and currency (else
  the language's default), named with the name the
  client passed from Apple (Apple gives it once; the app formats it with
  PersonNameComponentsFormatter, the web's form post `user` JSON is formatted the same way: 張俊儒,
  Gino Chang), else the part before @ of a real address, else 「Apple 使用者」 / "Apple user"
  (never a relay address's letters). No usable email and no account linked to the `sub`:
  `no_email`, logged. A race with another request looks again.
- The iPhone app: `POST /api/auth/apple {identityToken, authorizationCode, nonce, name?, locale,
  currency?}` -> `ProviderSignInRes` (with `notice: "claimed"` as above), a Bearer session labeled
  from the User-Agent. 400 `validation`, 401 `apple_invalid` (the token's checks, or the exchanged
  id_token's `sub`), 409 `linked_other` and `no_email`, 429 (`APPLE_IP_PER_15M`, default 20 an IP
  in 15 minutes), 503 `apple_unavailable`; a browser request from another site is 403 `forbidden`
  before it counts, as at the Google exchange. Linking: `POST /api/me/apple {identityToken,
  authorizationCode, nonce}` -> `{user, movedFromEmpty}` ("Linking from 我的"); the email stays;
  400 `apple_invalid` (not 401, which signs the app out), 409 `apple_taken` and `already_linked`,
  503; 10 an account in 15 minutes.
- The web: `GET /api/auth/apple/start?return=&locale=&currency=` (and `link=1`), from a page of
  this app only (startedHere), `APPLE_IP_PER_15M` an IP. The flow (state, nonce, a secret that
  never goes to Apple, the page to come back to, the language, a new account's currency, whether
  it is a link) goes in `__Host-evenly_apple` (the session the browser's cookie holds is kept in
  `sign_in_flows`, by the secret: for a link, the account to link to; else the session the
  sign-in replaces): HttpOnly, Secure, `Path=/`, Max-Age 600, and
  SameSite=None, since Apple comes back with a cross-site form POST, which no Lax cookie rides. Then
  302 to `https://appleid.apple.com/auth/authorize` with `client_id` (the Services ID),
  `redirect_uri=<origin>/api/auth/apple/callback`, `response_type=code id_token`,
  `response_mode=form_post`, `scope=name email`, `state` (a link's marked `l.`) and `nonce`.
- `POST /api/auth/apple/callback`, Apple's form: `code`, `id_token`, `state`, `user` (JSON, the
  first authorization only), or `error` (`user_cancelled_authorize` is `denied`). No same-origin or
  CSRF check applies to it (none of the auth routes makes one): the flow cookie, which only a start
  from this app can set, its state and its secret are the check. Nothing is counted or cleared
  until the state matches (any site's form post carries a SameSite=None cookie, and one with
  another state must not end a sign-in in progress or spend the limit); then the flow cookie is
  cleared on this answer and it counts.
  Then the binding (by the secret and the state), the token, the exchange, and either a sign-in in
  both cookies (startCookieSession, which deletes the session the start saw, since this POST
  carries no Lax cookie) with 303 to `/?apple=<new|back|linked>#<path>` (`&notice=claimed` as
  Google's), or a link kept as a pending link, with its grant, and 303 to
  `/?link_pending=<id>#/account`. Failures: 303 to `/?apple_error=<AppleErrorCode>#/login` (a
  link's `/?apple_link=<code>#/account`), the codes `unavailable`, `start`, `denied`, `state`,
  `failed`, `no_email`, `linked_other`, `rate_limited`, `server` (a link's `apple_taken` and
  `already_linked` now come from the pending link's `POST`).
- A sign-in or link refused after the code exchange (by the app or the web) leaves no grant
  nothing could revoke: it is kept for the account that has that Apple ID, else revoked, after the
  answer (`settleRefusedGrant`).
- In the app: 使用 Apple 登入 / Sign in with Apple, Apple's black button, comes before Google's on
  開始使用, 登入 and the friend invite page, at the same size, drawn as the HIG asks of a custom one:
  Apple's own left-aligned logo file (Apple Design Resources) as tall as the button, nothing added
  above or below it, and the title in the system font at 43% of the button's height (21.5 px of
  50) at every width (on a button under 280 px our padding on the logo's side goes instead, the
  file bringing its own margin, and the far side keeps the HIG's 8%); no color change when pressed
  (the logo file's black box must match). 我的 > 登入方式's Apple row shows the "Left-aligned,
  Black, Medium" file uncropped, as tall as the row, without its white box (a button's background). Coming back, the arrival toasts as
  Google's do; a new account with a relay address gets one dialog instead, 「這是新的帳號」: the
  email was hidden, so no account of the person's was found by it; someone with one signs out,
  signs in the old way and links Apple in 我的 > 登入方式 (its 我已經有帳號 opens 我的). Like the
  claimed dialog in "An unconfirmed email", it is asked again on the page a sign-in moves on to (at
  most 6 pages, `askOnLandingPage`), and only an answer on the page that shows it opens 我的. 我的
  says a relay address is one Apple forwards.
- Deleting the account takes its grants in the deletion's own batch (`DELETE ... RETURNING`, so
  one stored a moment before is among them) and revokes each once the rows are gone, with the
  client it was issued to: `POST https://appleid.apple.com/auth/revoke` with `client_id`,
  `client_secret`, `token` and `token_type_hint=refresh_token`; a pending Apple link's grant is
  settled the same way. A failure is logged (the client and Apple's error name) and changes nothing
  else: the account is gone, and the person can still remove the app under Settings > their name >
  Sign-In & Security > Sign in with Apple. Revoking from staging drops the app's authorization for
  that Apple ID too (the two share the client ids): harmless, the next sign-in is a first one again
  with the same `sub`.
- The owner's check, `POST /api/admin/apple-check`: a made-up code exchanged for each client;
  `invalid_grant` (`ok`) means Apple took the client secret (the key, its id, the team and the
  client id fit). Nobody signs in and nothing is kept.
- Kept: the Apple user id in `users.apple_sub` (never sent to a client: UserDTO says
  `appleLinked`, and so does the export), the email Apple gave, the name only as a new account's
  starting name, and the refresh tokens in `apple_grants`. Nothing logged holds a code, a token,
  the nonce or an address.
- Email codes reach a relay address once `EMAIL_FROM`'s address and domain (login@ginochang.com,
  ginochang.com) are registered under Sign in with Apple for Email Communication in Apple's portal.

## 4. Groups, members, friends

- A group has a currency, a type (`trip`, `home`, `couple`, `other`, or `pair` for a 1:1 friend
  ledger), an emoji and color, notes, `simplify`, and an `invite_code` (16 random characters).
- Members belong to one group. A member is either linked to an account (`user_id`) or a
  placeholder (someone added by name). Balances belong to members, so a placeholder can be
  claimed later without losing anything.
- Creating a group makes the creator an `admin` member (named after their account). Anyone in the
  group can add placeholders, add/edit/delete/restore any expense, edit group name, emoji, color,
  type, notes, currency and simplify. Admins additionally can promote/demote, remove members,
  unlink a member's account, reset the invite link and delete the group. The last admin cannot
  leave or be demoted while other active linked members exist (promote someone first). A 1:1
  ledger (type `pair`) has two admins and no roles to change: taking one away is 403, and when its
  last admin leaves (an older web build could demote the friend), the friend, who has an account,
  becomes an admin in the same write instead of a 409 nobody could act on (review W3-correct-03).
  A 1:1 ledger takes no group invite link either: both join routes answer 404 for its code, so a
  link the old web shared for one opens nothing (friends come in by the friend invite link or a
  claim link; review W3-correct-02).
- Invite link: `<APP_URL>#/join/<invite_code>`. Opening it (no sign-in needed to look) shows the
  group and its members; the person picks the placeholder that is them, or "我不在名單上" and types
  a name. If not signed in, 加入群組 first asks for an email and its code (a sheet): the code signs
  in to the account that has the email, or makes one named after the pick; then it joins. The
  claim page does the same with its name field. Someone whose old member row is inactive (they
  left or were removed) and who picks another active placeholder claims that pick: the old row is
  unlinked and stays as an inactive placeholder with its history. Typing a name, or picking the old
  member, brings the old member back (review B2-02).
- Claim link: any member can make a one-time link for one specific placeholder
  (`#/claim/<token>`, 7 days), e.g. to send privately to Abbie. Admins can unlink a member's account
  (turning it back into a placeholder) to recover someone who lost their device.
- Removing or leaving requires that member's net balance to be 0 and no transfer of the group's
  settle-up plan to name them (`balance_not_zero`, with `details {net, currency, transfers}`,
  `BalanceNotZeroDetails`). With 簡化債務 off the plan goes pair by pair, so a member at net 0 can
  still be in it (they owe one person and are owed by another); turning 簡化債務 on always clears that
  (review B2-01). Both apps check first and point to recording those payments or turning on
  簡化債務. Removed members stay in the table with `active = 0` so old expenses still show them; they
  are hidden in pickers for new expenses.
- Friends: `POST /api/friends {name, email?}` creates (or returns the existing) `pair` group between
  me and a placeholder (or the account with that email). The Friends page aggregates balances per
  person across every group I am in: people with accounts are matched by user id, placeholders are
  listed per group. A friend's page shows the total per currency, the breakdown per group, the pair
  group's expenses, and "新增費用" / "結清" acting on the pair group.
- Friend invite link (Gino's decisions, 2026-10-25): one personal link per account,
  `<APP_URL>i/<code>?openExternalBrowser=1`, made the first time 邀請朋友 asks for it (`code`: 16
  random characters of `[A-Za-z0-9]`, in `users.invite_code`). It works for anyone, any number of
  times, never expires, and 重設連結 replaces the code, so the old link stops working at once. The
  server builds the link; the apps never do. Opening it shows who sent it (name, color, photo),
  with no sign-in needed; signing up or signing in there makes the two friends automatically, no
  question asked on the other side: the `pair` group they are both active in, else a new one by
  the rules of `POST /api/friends` (room for both in their 200 groups, the caller's email link
  limit, both admins), the link's owner first and in their currency, with a `friend.join` activity
  row that notifies the owner. Already friends: the same ledger, nothing written but the two
  members' `accepted_at` (next bullet) where one was still unset. Both people count as having
  opened the ledger: the owner sent the link and the other accepted it, so each sees the other's
  payment details and photo at once. The owner's
  existing placeholders are never guessed at (the per-member claim link covers that). The three
  ready-made messages to send with the link (日常, 旅行, 室友; no AI) live in `src/shared/invites.ts`
  and reach both apps from the API, in the language asked for.
- Payment details and photos (Gino's decision, 2026-11-21; reviews B2-03 and B4b-02): adding someone
  by email links their account at once, with no step of theirs, so the others get that account's
  payment details (`pay_info`, Venmo, PayPal) and profile photo only once its person has opened the
  group themselves. `members.accepted_at` (migration 0018) records when: it is set, once (a guarded
  `UPDATE ... WHERE accepted_at IS NULL`), when the person
  - opens the group or reads in it: every group route's membership check, `requireMember`
    (`db.ts`), marks the caller's own member (`acceptMembers`, its own batch with a version bump).
    That covers GET /api/groups/:gid, PATCH /api/groups/:gid, the member routes (add, change, unlink,
    claim link), the invite reset, deleting the group, and every route of `routes/expenses.ts`:
    saving, deleting and restoring an entry, its history, reading and writing comments, the
    Splitwise import. A receipt photo write marks it too (`routes/receiptPhotos.ts` entryFor).
  - removes someone else (DELETE /api/groups/:gid/members/:mid, in the removal's own batch);
  - creates the group (POST /api/groups, the creator's own member; POST /api/friends, mine);
  - joins or claims it by a link (POST /api/join/:code: a new member, the old one back, a claimed
    placeholder, and an account already linked by email that joins by the link; POST
    /api/claim/:token), or accepts a friend invite link (above: both people).
  It is never set by GET /api/me, the feed, the export, archiving (PUT /api/groups/:gid/archive) or
  leaving: someone linked by email who leaves without opening the group stays held back, also as a
  member who left. A member linked by someone else's email starts with it NULL (POST /api/groups
  with emails, POST /api/groups/:gid/members, POST /api/friends); one who comes back after leaving
  keeps the mark they had. Unlinking a member, deleting the account and a claim that lets the
  claimer's old row go clear it (the row is a placeholder again). Every member linked before 0018
  counts as opened (its backfill), so groups as they were do not change.
  Until it is set, every answer to anyone else carries that member with `payInfo`, `venmo` and
  `paypal` '' and `avatar` null, and `detailsHidden: true` (MemberDTO; `db.ts` `detailsShown` and
  `toMemberDTO(row, viewerId)`): the group snapshot, the answers of the member routes, POST
  /api/groups, the export, GET /api/me's `groups[].members[].avatar`, and GET
  /api/users/:userId/avatar (404, section 6, Profile photo). A person always sees their own. GET
  /api/me's friends take a person's account details (name, color, payment details, photo) only
  from a member of theirs they opened, in any group I am in with them; with none, the friend has
  their member's own name and color, no details, and `detailsHidden: true` (FriendDTO). So a
  person who opened one group with me shows on 朋友 and stays held back in another group they
  have not opened. The mark moves the group's version (balances unchanged, `TOUCH_SET`), so every
  device's cached copy picks the details up. Both apps say why where the details would be:
  「Abbie 打開這個群組以後，這裡才會顯示收款方式。」 / "Abbie's payment details show here once Abbie
  opens this group." on 記錄還款's receiver card and under a payment on 結算, and 「Abbie 打開你們共同的
  群組以後，這裡才會顯示收款方式。」 / "Abbie's payment details show here once Abbie opens a group you
  share." on a friend's page (section 8.3). Older clients ignore the flag: they show such a member
  as one who added no payment details, with the initial for a photo.
- Archive (封存群組, since 2026-10-26; Gino picked it, the details are the contract's defaults):
  per person, never per group. Archiving takes a group off my 總覽 and my 群組 list into a collapsed
  「已封存（N）」 section at the bottom of 群組, where 取消封存 brings it back; nobody else sees a
  change. The group page still opens from links, from 動態 and from 朋友, and its money is never
  hidden: 總覽's totals, friend balances and the activity feed still count it. Archiving a group I
  have not settled up asks first, naming my balance and its direction. A new entry that someone
  else adds (an expense, a refund, a payment, a restore of a deleted entry, a Splitwise import, a
  recurring copy) puts it back on everyone's lists but its author's, so a new debt is never
  hidden; my own entries, and anyone's edits and deletes, do not. Rejoining after leaving puts it
  back too. No activity row, no push, no group version bump (only my member row changes: GET
  /api/me carries the flag, the group snapshot does not). 1:1 ledgers are under 朋友, not on the
  群組 list, so the app offers no 封存 for them (the server allows it). Stored in
  `members.archived_at`.
- Default split (群組預設分法, since 2026-10-26): one per group, shared by its members, e.g. 「我們家」
  always splits rent 60/40 (`groups.default_split`, `shared/defaultSplit.ts`). Any member may set
  or clear it (`PATCH /api/groups/:gid` `defaultSplit`); a change writes a `group.update` activity
  row (「Gino 把預設分法改成「比例：你 60%、Abbie 40%」」, 「Gino 清除了預設分法」) and sends no push.
  Methods: 平均 over the members it lists, 比例 (percent, adding up to 100) and 份數 (shares); amounts,
  adjustments and items are per expense only. It may hold a default payer: a member, or null for
  whoever adds the expense. A new expense in the group starts from it (split and payer); a refund
  started from an expense uses the original's split instead, and the 2-person quick presets still
  override it. It lists members by id: one who joins later is not in it until someone edits it (the
  editor and 設定 say 「新成員不在預設分法裡：Lily」), and one who leaves is dropped from it and as its
  payer, in the same batch as the leave. If what remains no longer adds up (a 比例 member left), it
  is not applied (the new expense splits equally) and the editor and 設定 say why. 1:1 ledgers
  work the same way. Set from the split editor's 「設為這個群組的預設分法」 (平均 / 比例 / 份數 that
  add up; it keeps the group's default payer) or from 設定 > 預設分法 (the split sheet with those
  three methods, no amount, and who pays), with 清除 beside it. Both need a connection.
- Limits: 50 active members per group, 5,000 entries per group, 20,000 rows per group with the
  deleted entries counted (`MAX_ENTRY_ROWS`), 200 groups per user, 30 accounts linked by email per
  person a day (section 6).

## 5. Database

See `migrations/`, applied in order (`scripts/deploy.sh` stops while one is pending). JSON columns:
`expenses.payers`, `expenses.split`, `expenses.shares`, `groups.summary`, `activity.data`,
`fx_cache.rates`, `users.notify_prefs`, `push_pending.payload`, `apns_pending.payload`. Booleans are 0/1 integers. One
BLOB column, `avatars.data` (D1 hands a BLOB back as an array of byte values).

- `0001_init.sql`: the v1 schema. Its `login_codes` (codes to sign in another device, reset links)
  and `claim_tokens` keep their `used_at` column, but current code no longer sets it: a spent code
  or link is deleted (review B4a-03), so only rows from before that change have it, and the daily
  job deletes the expired ones.
- `0002_push.sql` (apply before the code that writes `push_at`: every activity INSERT names it):
  - `activity.push_at TEXT`: the row's own time while it may still send a push; NULL for every
    other row and once the sender claimed it, and for rows from before the migration (nothing old
    is ever sent). Written in the same INSERT (`services/activity.ts` pushAtFor) for
    expense.create, expense.update, expense.delete, expense.restore, member.join, member.claim,
    member.add, group.create and the Splitwise import row (group.update whose `changes[0].field` is
    `import`). Partial index `idx_activity_push (group_id, push_at) WHERE push_at IS NOT NULL`.
  - `push_subscriptions`: one row per browser that turned notifications on. `id` (SHA-256 hex of the
    endpoint), `user_id` (cascade), `session_id` (sessions, cascade: signing out, revoking the
    device, a password reset, the expiry cleanup and deleting the account stop that device's
    pushes), `endpoint`, `p256dh` and `auth` (base64url), `tz` ('' on every write since
    2026-11-07: no time zone is stored, review B4b-12; a row written before may hold an IANA zone
    until it is written again, or until README's one-time clear after the deploy, run only with
    Gino's OK), `label`
    (deviceLabel of the User-Agent), `created_at`, `last_ok_at`, `failures` (failed pushes in a
    row; the row is deleted at 5). Indexes on `user_id` and `session_id`.
  - `users.notify_prefs TEXT NOT NULL DEFAULT '{}'`: PushPrefsDTO as JSON; a missing key means on.
- `0003_push_pending.sql`: `push_pending`, the messages a sender run could not fit, which the next
  runs send first (section 7). `id` (INTEGER PRIMARY KEY, arrival order), `sub_id`
  (push_subscriptions, cascade), `user_id` (the account it was written for), `rank` (0 for the
  person's newest device, 1 for the next...), `payload` (PushPayload JSON, encrypted when sent),
  `urgency` (`normal`, or `low` for the import summary), `created_at`. Index on `sub_id`.
- `0004_avatars.sql` (apply before the code that reads `users.avatar`: the account, group and
  dashboard queries name it): `avatars`, one row per account with a profile photo: `user_id`
  (PRIMARY KEY, users, cascade), `mime` (`image/jpeg` or `image/png`), `data` (BLOB, the bytes as
  uploaded, at most 150,000), `version` (the first 16 hex characters of SHA-256 of `data`),
  `updated_at`. And `users.avatar TEXT` (nullable): the current version, so the DTO queries need
  no join on the blob table. No R2: a 256 x 256 JPEG is about 15 to 40 KB.
- `0005_email_codes.sql` (apply before the code that reads `users.email_verified_at`: every
  account query selects it, and the email routes write `email_codes`): `email_codes`, one row per
  code (section 3, Email codes): `id` (TEXT PRIMARY KEY, a random UUID that also salts the hash),
  `email` (NFKC, trimmed, lowercase), `purpose` (`sign_in` or `add_email`), `user_id` (users,
  cascade; `add_email` only), `code_hash` (SHA-256 hex of `id + ':' + code`), `attempts` (tries so
  far; dead at 5), `expires_at`, `used_at`, `created_at`; index on `(email, purpose)`. And
  `users.email_verified_at TEXT`: NULL until a code confirms the email (every row from before
  stays NULL).
- `0006_receipts.sql` (apply before the code that reads it: every group snapshot and the export
  join `receipts`): `receipts`, one row per expense with a kept photo (section 6, Receipt photos):
  `expense_id` (PRIMARY KEY, expenses, cascade), `group_id`, `kv_key` (`receipt:<expenseId>:<version>`,
  the object in Workers KV), `version` (the first 16 hex characters of SHA-256 of the bytes),
  `mime` (`image/jpeg` or `image/png`), `bytes`, `width` and `height` (px, as the app measured
  them), `uploaded_by` (the account, no foreign key: deleting it keeps the photo), `created_at`;
  index on `group_id`. The bytes are in KV (binding `RECEIPTS`), not in D1.
- `0007_google_sign_in.sql` (apply before the code that reads it: every account query selects
  `users.*`, account inserts name `google_sub`, and the Google callback writes it):
  `users.google_sub TEXT`, the linked Google account's `sub`, NULL until a Google sign-in links
  one (section 3, Google), with the unique index `idx_users_google_sub` (SQLite cannot add a
  UNIQUE column; NULLs never clash). It goes with the row when the account is deleted.
- `0008_friend_invites.sql` (apply before the code that reads it: every account query selects
  `users.*`, and the invite routes and the `/i/<code>` page read the column):
  `users.invite_code TEXT`, the account's friend invite code (section 4), NULL until
  `GET /api/me/invite` first makes one, with the unique index `idx_users_invite_code`. A reset
  overwrites it; it goes with the row when the account is deleted. No DTO carries it but the
  owner's own `MyInviteDTO`. `friend.join` activity rows get `push_at` like the other types that
  may notify (section 7).
- `0009_archive.sql` (apply before the code that reads it: GET /api/me selects
  `members.archived_at`, and every new entry by someone else writes it): `members.archived_at
  TEXT`, when this member's person archived the group (section 4, Archive), NULL while it is on
  their lists. Set by `PUT /api/groups/:gid/archive` (an archive again keeps the first time),
  cleared by 取消封存, by rejoining, and, in the same batch as the write, for every member but the
  author when someone else adds an entry (`db.ts` unarchiveStmt: a create, a restore, an import,
  and recurring copies, whose author is the system).
- `0010_default_split.sql` (apply before the code that reads it: every group snapshot maps
  `groups.default_split`, and PATCH writes it): `groups.default_split TEXT`, the group's default
  split as JSON (`shared/defaultSplit.ts` DefaultSplit: `method` equal, percent or shares,
  `entries` [{memberId, value?}], `payerId` or null, `setAt`), NULL for none (section 4, Default
  split). A member who leaves is dropped from it in the leave's batch (guarded by the stored value);
  when nobody is left in it, it goes back to NULL.
- `0011_refunds.sql` (apply before the code that reads it: every entry write sets
  `expenses.refund_of`): `expenses.refund_of TEXT`, the id of the expense of the same group a
  refund was started from (section 2, Refunds), NULL for everything else. A refund is the new
  `kind` value `'refund'` of the existing TEXT column. `SUMMARY_VERSION` is 2 since: every stored
  summary is recomputed once on read.
- `0012_apns.sql` (additive; apply before the code that reads it: every sender run and
  `GET /api/push/status` read both tables), the iPhone app's notifications through APNs:
  - `apns_devices`: one row per iPhone that turned notifications on. `token` (PRIMARY KEY, the
    APNs device token in lowercase hex), `user_id` (cascade), `session_id` (sessions, cascade, as
    for `push_subscriptions`: signing out, revoking the device, a password reset, the expiry
    cleanup and deleting the account stop its notifications), `environment` (`sandbox` or
    `production`), `bundle_id` (sent as the apns-topic), `tz` ('' since 2026-11-07, as for
    `push_subscriptions`), `label`,
    `created_at`, `last_ok_at`, `failures` (deleted at 5). Indexes on `user_id` and `session_id`.
  - `apns_pending`: `push_pending`'s twin for iPhones (its `sub_id` can only name a
    `push_subscriptions` row): `id` (arrival order), `token` (apns_devices, cascade), `user_id`,
    `rank`, `payload` (the APNs JSON body, sent as it is), `urgency`, `collapse_id`, `created_at`,
    `taken` (1 only inside the batch that takes the row, section 7). Index on `token`.
- `0013_apple_sign_in.sql` (additive; apply before the code that reads it: every account query
  selects `users.*`, account inserts name `apple_sub`, and the Apple and Google routes write the
  tables), Sign in with Apple and Google in the iPhone app (section 3, Apple):
  - `users.apple_sub TEXT`, the linked Apple ID's `sub`, NULL until a Sign in with Apple links one,
    with the unique index `idx_users_apple_sub`. It goes with the row when the account is deleted.
  - `apple_grants`: `user_id` (users, cascade), `client_id` (the bundle id or the Services ID),
    `refresh_token`, `created_at`; PRIMARY KEY `(user_id, client_id)`. Kept only to revoke the grant
    on deletion, with the client it was issued to.
  - `google_app_codes`: the iPhone app's one-time Google codes and link tickets. `id` (PRIMARY KEY,
    SHA-256 hex of the code), `kind` (`sign_in` or `link`), `user_id` (users, cascade), `session_id`
    (a ticket's session), `challenge` (a sign-in's PKCE challenge), `arrival`, `expires_at` (5
    minutes on), `used_at` (kept as a column; current code deletes a spent ticket instead of setting
    it, so only rows from before 2026-11-07 have it, review B4a-03), `created_at`; index on
    `user_id`. The daily job deletes expired rows.
- `0014_sign_in_flows.sql` (additive; apply before the code that writes it: the starts that link or
  replace a session write it, their callbacks read it): `sign_in_flows`, what a started Google or
  Apple flow is bound to (section 3, Google in the iPhone app): `id` (PRIMARY KEY, SHA-256 hex of
  the flow's state; since 0015, of the flow cookie's secret), `kind` (`link` or `replace`),
  `user_id` (users, cascade), `session_id`, `expires_at` (10 minutes on), `created_at`; index on
  `user_id`. Taken once by the callback; the daily job deletes expired rows.
- `0015_sign_in_review.sql` (additive; apply before the code that reads it: the starts and
  callbacks of Google and Apple, the pending links and the iPhone's Google exchange use it), the
  security review's fixes (section 3):
  - `sign_in_flows.state_hash TEXT`, the SHA-256 of the flow's state, which the callback compares;
    the row's `id` is now the SHA-256 of the flow cookie's secret. Rows from before have it NULL
    and are never found.
  - `pending_links`: `id` (PRIMARY KEY, SHA-256 hex of the id the client gets), `user_id` (users,
    cascade), `session_id`, `provider` (`apple` or `google`), `sub`, `email`, `client_id` and
    `refresh_token` (Apple's grant), `expires_at` (10 minutes on), `created_at`; index on
    `user_id`. Taken once; the daily job deletes expired rows, an Apple one's grant settled first.
  - `google_sign_in_codes`: the iPhone app's Google sign-in codes, which now carry the verified
    identity instead of an account: `id` (PRIMARY KEY, SHA-256 hex of the code), `challenge`,
    `identity` (JSON), `expires_at` (5 minutes on), `used_at` (as for `google_app_codes`: the
    exchange deletes the code, so only rows from before 2026-11-07 have it), `created_at`. The
    daily job deletes expired rows. `google_app_codes` keeps the link tickets (kind `link`).
- `0016_receipt_extras.sql` (additive; apply before the code that reads it: every group snapshot,
  save answer and the export select from it), up to three receipt photos per expense (section 6,
  Receipt photos): `receipt_extras`, an expense's second and third photos, with the columns of
  `receipts` (`expense_id` (expenses, cascade), `version`, `group_id`, `kv_key`, `mime`, `bytes`,
  `width`, `height`, `uploaded_by`, `created_at`: when it was added, its place after the first
  photo); PRIMARY KEY `(expense_id, version)`, index on `group_id`. `receipts` (0006) keeps one row
  per expense, its first photo, as it is: code from before (between `migrations apply` and
  `wrangler deploy`, and after a rollback) still upserts it with `ON CONFLICT(expense_id)`, joins it
  once per expense and shows that photo, and never reads or writes the extras. No backfill (every
  `receipts` row is already a first photo), and no other column or constraint changes. The bytes
  stay in Workers KV under `receipt:<expense_id>:<version>`.
- `0017_device_code_session.sql` (additive; apply before the code that writes it: `POST
  /api/auth/link-code` names the column): `login_codes.session_id TEXT` (sessions, cascade), the
  session that asked for a code to sign in another device; the code goes when that session ends,
  and only then (section 3, Sign in another device; review W6-correct-03). Index
  `idx_login_codes_session`. Rows from before, and from code that runs between `migrations apply`
  and `wrangler deploy` or after a rollback, have NULL: ending any of the account's sessions
  cancels those, as before, and they expire within 10 minutes.
- `0018_member_accepted.sql` (additive, with a backfill; apply before the code that reads it: every
  group route's membership check, every snapshot, GET /api/me and the photo query name it):
  `members.accepted_at TEXT`, when the member's person first opened the group (section 4, Payment
  details and photos); NULL until then and for placeholders. The backfill sets it on every member
  already linked to an account (`claimed_at`, else `created_at`), so only members linked by
  someone else's email from then on start without it. Rows that code from before writes (between
  `migrations apply` and `wrangler deploy`, or after a rollback) have NULL, creators and joiners
  included: theirs show again the next time their person opens or writes in the group.

## 6. HTTP API

Base URL: the app's own origin (`/api` on https://split.ginochang.com, and on
https://evenly-api-staging.richlovegod.workers.dev for staging), which the iPhone app's builds
after 1.1 call too (Bearer, no cookies, no Origin); old web builds, the iPhone app 1.0 and 1.1 and
scripts call `https://evenly-api.richlovegod.workers.dev`. The lead's check of 2026-11-07:
https://split.ginochang.com/api/me answers 401 JSON to non-browser User-Agents, with no Cloudflare
challenge (only GET was tried; section 8.8 has what must stay off for the zone). All paths start
with `/api`. JSON in and out.
Errors: HTTP status + `ApiErrorBody` (`{error: {code, message, details?}}`, codes in
`shared/types.ts`). 400 `validation` carries zod issues in `details`. 429 `rate_limited` carries
`details.retryAfter` (seconds, also sent as `Retry-After`) and, where the limits differ,
`details.scope`. Codes added with the cookie session and the receipt scan: 401 `session_changed`,
409 `already_signed_in`, 502 `scan_failed`; with email codes: 400 `name_required`, 400
`email_unconfirmed`, 400 `email_requires_code` (signup with an email or a password), 503
`email_quota` (with `details.retryAfter`, also as `Retry-After`) and 503 `email_unavailable`; with
receipt photos: 503 `receipts_quota` (with `details.retryAfter` and `Retry-After`) and 503
`receipts_full`; with friend invite links: 400 `own_invite` (and 400 `code_invalid` for a code
nobody has); with Sign in with Apple and Google in the iPhone app: 401 `apple_invalid` (400 on
`POST /api/me/apple`), 503 `apple_unavailable`, 409 `linked_other`, `no_email`, `apple_taken`,
`google_taken` and `already_linked`, and 401 `code_invalid` from `POST /api/auth/google/exchange`;
with the security review's fixes: 403 `forbidden` from `POST /api/auth/apple` and
`/google/exchange` for a browser request from another site, 404 `not_found` for a pending link
that is gone, and 409 `email_unconfirmed` for a link to an account whose email is set and not
confirmed (`POST /api/me/apple`, `POST /api/me/google/ticket`, the pending `POST`). Every 409
`limit_reached` carries `details {limit, max}` (`LimitReachedDetails`, review B2-10), `limit` one of
`groups` (with `self: true` for the caller, else the person's `name`), `pair_members`, `members`,
`entries`, `entry_rows` and `receipt_photos`; it can come from `POST /api/groups`,
`/groups/:gid/members`, `/join/:code`, `/claim/:token`, `/friends`, `/invite/:code`, the expense
`PUT`, the receipt photo `PUT` and the import (which skips an entry past it as `limit_reached`). Both
apps word it per `details.limit` (the web's `src/web/lib/errors.ts`, the iPhone's `APIError`), and a
409 `conflict` with `details.code` `currency_changed` has words of its own (the web outbox retries
it, review W2-correct-02). The web words a 409 `balance_not_zero` at `details.net` 0 with
`details.transfers` above 0 by the settle-up plan: 「結算建議裡還有要付或要收的錢。先記錄這些還款，或開啟「簡化債務」。」
(review W7-contract-03). Auth
("user" below): the session cookie or
`Authorization: Bearer` (section 3); a cookie write from another origin is 403 `forbidden`.
"member" below means: signed in AND an active member of the group, else 404 `not_found` (do not
reveal that the group exists). Bodies over 256 KB get 413 (`/api/receipts/scan` takes up to 3 MiB,
`PUT /api/me/avatar` up to 401,024 bytes, `PUT /api/groups/:gid/expenses/:eid/receipts/:version` and
the legacy `PUT /api/groups/:gid/expenses/:eid/receipt` up to 600,000), a body without
Content-Length too: it is counted as it arrives and refused once it passes the route's limit
(hono/body-limit; reviews B1-03 and B3-02).

### Auth
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| POST | /api/auth/signup | none | SignupReq `{name, locale?, currency?}` -> AuthRes: a name only, for older clients, the iOS app and test scripts; the web app makes accounts with an email code. An email or a password in the body (anything but missing, null or blank) is 400 `email_requires_code` ("Add an email with a code: POST /api/auth/email/start") and makes nothing, whether or not an account has that email. Rate limit 10/hour/IP. A live session cookie in the request: 409 `already_signed_in`, `details: {userId}`, nothing created (checked before the rate limit; a same-origin request gets both cookies again, since the marker may be what went missing). |
| POST | /api/auth/login | none | LoginReq -> AuthRes. The email is NFKC-normalized and lowercased before the limits and the lookup, as stored emails are (a full-width address still finds its account; review B7-10). `invalid_credentials` (generic). Limits: 10 per 15 min per email, 30 per 15 min per IP. |
| POST | /api/auth/email/start | none | EmailStartReq `{email, locale?}` -> EmailStartRes `{ok: true, expiresInSec: 600, devCode?}`, the same whether or not the email has an account (`devCode` in test mode only). A code to the address (section 3, Email codes); its limits are 429 `rate_limited`; 503 `email_quota`, `email_unavailable`. |
| POST | /api/auth/email/verify | none | EmailVerifyReq `{email, code, name?, locale?, currency?}` -> EmailVerifyRes (AuthRes plus `created`): the account with the email signs in (`created: false`; the email counts as confirmed from then on, and one nobody had confirmed is taken over: `notice: "claimed"`, section 3, An unconfirmed email), or with `name` (signup's rule, 1 to 60) a new one is made with the email confirmed, locale and currency as at signup (`created: true`). 400 `code_invalid`; 400 `name_required` without an account and a name (the code stays unspent); 429 past the failed-try limits. Cookies as login (no 409 over a live cookie). |
| POST | /api/auth/logout | user | {} -> {ok: true}; revokes this session and, with it, the code to sign in another device it asked for (section 3; a code from before migration 0017 names no session and goes with any); clears both cookies when the request's cookie holds it. |
| POST | /api/auth/cookie | user (Bearer, same origin) | {} -> {user: UserDTO}; puts the presented Bearer session into both cookies, with no new session row (tabs that race get the same cookie). A cookie-only request: 400 `bad_request`; another origin: 403 `forbidden`; a dead token: 401. |
| GET | /api/auth/sessions | user | -> {sessions: SessionDTO[]} |
| DELETE | /api/auth/sessions/:id | user | -> {ok: true} (own sessions only), cancelling the code to sign in another device that session asked for, as logout does (another session's code keeps working); 404 `not_found` for a session already gone (both apps then say it was already signed out and drop the row); clears both cookies when `:id` is the session the request's cookie holds. |
| POST | /api/auth/link-code | user | {} -> LinkCodeRes; one open code per account (a new one replaces it); 401 `unauthorized` when the session ended meanwhile (no code is made). |
| POST | /api/auth/link | none | {code} -> AuthRes; `code_invalid` (also once the session that asked for the code has ended or expired). Limit 10 per 15 min per IP. |
| GET | /api/auth/reset/:token | none | -> {email, expiresAt} for a live reset link (the reset page salts the password key with the email); `code_invalid` otherwise. Limit 10 per 15 min per IP, shared with POST. |
| POST | /api/auth/reset | none | {token, password} -> AuthRes; revokes other sessions and the account's open code to sign in another device; the link is deleted when spent, with the account's other reset links. |
| GET | /api/auth/providers[?client=ios] | none | -> ProvidersRes `{google, apple}`: whether the sign-in pages may offer Google and Apple here (section 3, Google and Apple); with `?client=ios`, for the iPhone app, `google` only together with `apple`, plus `googleStartUrl` (null whenever `google` is false). |
| GET | /api/auth/google/start?return=&locale=&currency= (or `link=1`; or `client=ios&challenge=` / `client=ios&ticket=`) | none (a page load from this app; the iPhone app's ASWebAuthenticationSession, with `X-Evenly-Session` for a ticket) | -> 302 to Google's consent page with the flow cookie `__Host-evenly_google`; failures 302 to `/?google_error=<code>#/login` (a link's `/?google_link=<code>#/account`; the iPhone app's `https://<host>/app/auth/google?error=<code>`). 20 per 15 min per IP (the iPhone app's under a key of their own). |
| GET | /api/auth/google/callback?code&state | none (Google's redirect, with the flow cookie) | -> 302 to `/?google=<new\|back\|linked>#<return path>` (`&notice=claimed` when it took an unconfirmed email over) with both session cookies; a link `/?link_pending=<id>#/account`; the iPhone app `https://<host>/app/auth/google?code=` (or `?pending=<id>`), no cookies; failures as the start's, no cookies. 20 per 15 min per IP, counted once the state is the flow's. |
| POST | /api/auth/google/exchange | none (the iPhone app) | GoogleExchangeReq `{code, verifier}` -> ProviderSignInRes (AuthRes plus `arrival`, and `notice?`); the code is spent by its first exchange, and only then is the account found or made. 401 `code_invalid`, 409 `linked_other`; a browser request from another site 403 `forbidden` before it counts. 20 per 15 min per IP. |
| POST | /api/auth/apple | none (the iPhone app) | AppleSignInReq `{identityToken, authorizationCode, nonce, name?, locale, currency?}` -> ProviderSignInRes (section 3, Apple). 400 `validation`, 401 `apple_invalid`, 409 `linked_other`, 409 `no_email`, 503 `apple_unavailable`; a browser request from another site 403 `forbidden` before it counts. 20 per 15 min per IP. |
| GET | /api/auth/apple/start?return=&locale=&currency= (or `link=1`) | none (a page load from this app) | -> 302 to Apple's consent page with the flow cookie `__Host-evenly_apple` (SameSite=None); failures 302 to `/?apple_error=<code>#/login` (a link's `/?apple_link=<code>#/account`). 20 per 15 min per IP. |
| POST | /api/auth/apple/callback | none (Apple's cross-site form post, with the flow cookie) | form `code, id_token, state, user?` or `error` -> 303 to `/?apple=<new\|back\|linked>#<return path>` (`&notice=claimed` as Google's) with both session cookies, or a link `/?link_pending=<id>#/account`; failures 303 to `/?apple_error=<code>#/login` (a link's `/?apple_link=<code>#/account`), no cookies. 20 per 15 min per IP, counted once the state is the flow's. |

Signup, login, an email code (`/email/verify`), link and reset from a same-origin request also set
both session cookies and delete the session the browser's cookie held before (section 3); so does
the Google and Apple callbacks, whose flow cookies stand in for the same-origin check. The Google
and Apple page routes (start and callback) answer page loads, never JSON: their errors are
`GoogleErrorCode` and `AppleErrorCode` in the redirect, not `ApiErrorBody`. The clear-on-end rule is "the cookie holds
that session", not "the request used the cookie": a Bearer caller that ends some other session of
the account leaves the browser's cookie alone.

### Me
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| GET | /api/me | user | -> MeDTO (dashboard: groups with my net and my transfers, friends aggregated, totals per currency, unread activity count). Each group's list item says `archived` (mine, section 4, Archive); archived groups still count in `totals` and `friends`. The unread count includes the `group.delete` row of a group deleted while I was an active member, as the feed does (below). |
| PATCH | /api/me | user | UpdateMeReq -> {user: UserDTO} |
| POST | /api/me/credentials | user | CredentialsReq -> {user: UserDTO}: sets or changes the password only. `email` must be the account's own, and confirmed unless the account had a password already (accounts from before email codes); anything else is 400 `email_unconfirmed` and writes nothing. Needs currentPassword if a password exists (`invalid_credentials`). |
| POST | /api/me/email/start | user | AddEmailStartReq `{email}` -> EmailStartRes: a code to the address the account wants as its sign-in email, in the account's language, from the same limits and pools as `/api/auth/email/start`. 409 `email_taken` when another account has it. |
| POST | /api/me/email/verify | user | AddEmailVerifyReq `{email, code}` -> AddEmailVerifyRes `{user, passwordCleared}`: `users.email` is the address and `email_verified_at` now. A password goes when the email changes (its key was salted with the old one): `passwordCleared: true`; confirming the same email keeps it. `code_invalid`, 409 `email_taken`. No group is touched: nothing another member sees shows an email. |
| PUT | /api/me/avatar | user | AvatarReq -> AvatarRes; the profile photo (below). |
| DELETE | /api/me/avatar | user | -> {avatar: null}; removes the profile photo (below). |
| POST | /api/me/apple | user (the iPhone app) | AppleLinkReq `{identityToken, authorizationCode, nonce}` -> ProviderLinkRes `{user, movedFromEmpty}`: links that Apple ID to this account, whatever its email (section 3, Linking from 我的; one on an empty account moves here). 400 `apple_invalid` (never 401), 409 `apple_taken`, 409 `already_linked`, 409 `email_unconfirmed` (this account's email is set and not confirmed; before Apple is asked), 503 `apple_unavailable`. 10 per 15 min per account. |
| POST | /api/me/google/ticket | user (the iPhone app) | {} -> GoogleTicketRes `{url}`: the start URL that links a Google account to this account, once, within 5 minutes, while this session lives, opened with this session as `X-Evenly-Session` (or `Authorization: Bearer`; else the start answers `error=start`). 409 `email_unconfirmed` for an account whose email is set and not confirmed. 10 per 15 min per account. |
| GET | /api/me/links/pending/:id | user (the session that started the link) | -> PendingLinkDTO `{provider, email, expiresAt}`: what a link's callback verified, to ask about before linking (section 3, Linking from 我的). 404 `not_found` for one that is unknown, used, expired or another session's. |
| POST | /api/me/links/pending/:id | user (the same) | {} -> ProviderLinkRes `{user, movedFromEmpty}`: links it, once; Apple's grant kept for the account. 409 `apple_taken`, `google_taken`, `already_linked`, `email_unconfirmed` (then an Apple grant no account keeps is revoked); 404 as GET. |
| DELETE | /api/me/links/pending/:id | user (the same) | -> {ok: true}: drops it; an Apple grant no account keeps is revoked. 404 as GET. |
| DELETE | /api/me | user | {password?} -> {ok: true}; password required if the account has one. Its batch also takes the account's Apple grants and pending Apple links, whose grants are revoked (or kept for an account that has the Apple ID) once it commits (a failure is logged and stops nothing), and deletes the profile photo, the account's `add_email` codes and iPhone Google tickets. Clears both cookies when the request's cookie holds the caller's session. |
| GET | /api/me/export | user | -> {user, groups: GroupSnapshotDTO[]} (everything I can see); `user.avatarImage` is the profile photo as a data URL, or null; `user.googleLinked` and `user.appleLinked` say whether a Google account or an Apple ID is linked (never its id); each group also says `archived` (mine). |
| GET | /api/activity?before=<iso>&limit=30 | user | -> {items: ActivityDTO[], next: string or null}, newest first, across my groups, plus the `group.delete` row of a group deleted while I was an active member (no other rows of a deleted group), so the others learn who took it, and its balances, away (review B2-04). `ActivityDTO.actorName` is '' for system rows (userId and memberId both null: a recurring copy, and the admin role handed on when a group's only admin deletes their account; a Splitwise import carries the importer), and the clients word them in the reader's language (section 8.3, Activity). |
| POST | /api/activity/seen | user | {} -> {ok: true}; sets activity_seen_at = now. |

### Groups and members
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| POST | /api/groups | user | CreateGroupReq -> GroupSnapshotDTO. Each member email that finds another account counts toward the email-link limit (below). |
| GET | /api/groups/:gid | member | -> GroupSnapshotDTO. Sends `ETag: "<version>"` (`"<version>-legacy"` to a client without `X-Evenly-Features: refunds`, section 6, Compatibility); honors `If-None-Match` with 304. Materializes due recurring entries first. The first time, marks my member as opened (`accepted_at`, section 4, Payment details and photos), which moves the version; a member whose person has not opened the group comes with `detailsHidden: true` and no payment details or photo, except my own. |
| PATCH | /api/groups/:gid | member | UpdateGroupReq -> GroupSnapshotDTO. Currency change: every entry's fxRate is re-based through today's rate old->new (entries already in the new currency get 1). `defaultSplit`: a DefaultSplitInput `{method: 'equal'\|'percent'\|'shares', entries: [{memberId, value?}], payerId?}` sets the group's default split (setAt now; checked against the active members by `checkDefaultSplit`: else 400 `validation` with `details: {code: 'default_split', reason, memberId?, diff?}`, reason one of `unknown_member`, `unknown_payer`, `duplicate_member`, `invalid_value`, `percent_mismatch`, `zero_weights`, `no_participants`), `null` clears it, the same one again changes nothing. The snapshot's `group.defaultSplit` is the DefaultSplit or null. A currency change is refused with 409 `conflict` `{code: 'currency_changed'}` when another currency change landed first, or an entry in the old currency while nothing needed converting (review B2-06; `currencyGuardStmt`, section 7), and writes nothing. |
| DELETE | /api/groups/:gid | admin | -> {ok: true} (soft delete) |
| PUT | /api/groups/:gid/archive | member | ArchiveReq `{archived: boolean}` -> ArchiveRes `{archived}`. My own lists only (section 4, Archive): writes my member row, no activity, no push, no version bump. GET /api/me then says `archived` on the group's list item. 400 `validation` without a boolean. Does not mark my member as opened. |
| POST | /api/groups/:gid/members | member | AddMemberReq -> {member: MemberDTO, groupVersion}. An email that finds an account (also one coming back after leaving) counts toward the email-link limit. A new member linked by the email has `accepted_at` NULL, so the answer has it with `detailsHidden: true` and no payment details or photo (section 4, Payment details and photos); one coming back keeps the mark it had. |
| PATCH | /api/groups/:gid/members/:mid | member (role: admin) | UpdateMemberReq -> {member, groupVersion}; in a 1:1 ledger, taking an admin role away is 403 `forbidden` (both people are admins; review W3-correct-03). |
| DELETE | /api/groups/:gid/members/:mid | admin, or self (= leave) | -> {ok: true, groupVersion}; `balance_not_zero` (a net other than 0, or a transfer of the settle-up plan that still names the member: with 簡化債務 off a member at net 0 can be in it; `details {net, currency, transfers}`, section 4), `last_admin` (never in a 1:1 ledger: its last admin leaving makes the other person, who has an account, an admin in the same batch, review W3-correct-03). Both web screens (SettingsTab, MembersEditor) and the iPhone app check first and point to recording the payments or turning on 簡化債務. Leaving does not mark my member as opened; removing someone else does, in the same batch. |
| POST | /api/groups/:gid/members/:mid/unlink | admin | -> {member, groupVersion} |
| POST | /api/groups/:gid/members/:mid/claim-link | member | -> {token, url, expiresAt} (placeholders only, else `member_claimed`) |
| POST | /api/groups/:gid/invite/reset | admin | -> {inviteCode} |
| GET | /api/join/:code | optional | -> JoinInfoDTO (404 when the code is unknown, or a 1:1 ledger's: it takes no group invite link, review W3-correct-02) |
| POST | /api/join/:code | user | JoinReq -> {groupId, memberId}; 404 as GET (a 1:1 ledger's code too); `member_claimed`, `already_member` returns the existing ids with 200. Someone whose old member row is inactive and who picks another active placeholder claims that pick (the old row is unlinked and stays as an inactive placeholder with its history); typing a name, or picking the old member, brings the old member back (section 4). Every way in marks my member as opened, also when someone had linked my email already (section 4, Payment details and photos). |
| GET | /api/claim/:token | none | -> ClaimInfoDTO |
| POST | /api/claim/:token | user | {} -> {groupId, memberId}; if the user is already a member of that group: `already_member`. The claimed member counts as opened at once. |
| POST | /api/friends | user | {name, email?} -> {groupId} (pair group, created or existing). A new ledger with an account found by email counts toward the email-link limit; its member for that account has `accepted_at` NULL until they open the ledger (section 4, Payment details and photos). |

Email-link limit: linking needs only the other person's email, and every linked account gets a push
notification titled with a group name the sender chose, so each account may link at most 30
accounts by email a day (`MAX_LINKS_PER_DAY`; a fixed window in `rate_limits`, key
`link-account:<uid>`, counted per account linked, refused attempts included). Names without an
email, emails without an account, and joining by invite or claim link do not count; accepting a
friend invite link that makes a new 1:1 ledger does (its owner gets a notification). Past it: 429
`rate_limited`, `details: {retryAfter, scope: 'links'}`, nothing written.

### Friend invites
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| GET | /api/me/invite?locale=zh-TW\|en | user | -> MyInviteDTO `{code, url, templates: [{key, label, text}]}`: my code (made on the first call), the link to share (`<APP_URL>i/<code>?openExternalBrowser=1`), and the messages `everyday`, `trip`, `roommates` in `locale` (else the account's language). `text` has no link: clients put the link after it on its own line. |
| POST | /api/me/invite/reset?locale= | user | {} -> MyInviteDTO with a new code; the old one is `code_invalid` from then on. Friends made with it stay friends. |
| GET | /api/invite/:code | optional | -> InviteInfoDTO `{inviter: {name, color, avatar}, self, groupId}`: `avatar` is the photo's version or null; `self` is true when the code is the caller's own; `groupId` is the 1:1 ledger the signed-in caller and the inviter are both active in, else null. Never an email. 400 `code_invalid` for a code nobody has (reset, or never made) or of the wrong shape. Without a sign-in, 30 per 15 minutes per IP (`INVITE_IP_PER_15M`; staging 1000). |
| GET | /api/invite/:code/avatar?v=<version> | none | -> the inviter's photo for anyone holding the code (the invite page shows it before anyone signs in), answered as `GET /api/users/:userId/avatar` is: with `v`, `private, max-age=31536000, immutable`; without, the current photo with `no-cache`; `Cross-Origin-Resource-Policy: same-origin`; `Vary: Origin`. One 404 for no photo, a code that does not work and an old `v`. |
| POST | /api/invite/:code | user | {} -> InviteAcceptRes `{groupId, existed}`: the 1:1 ledger the two are both active in (`existed: true`, nothing written but the two members' `accepted_at` where one was unset), else a new `pair` group (section 4) with a `friend.join` row; both members count as opened either way (section 4, Payment details and photos). 400 `own_invite` for the caller's own code, 400 `code_invalid`, 409 `limit_reached` (either person in 200 groups), 429 `rate_limited` with `scope: 'links'` (the email-link limit above). |

The page the link opens, `GET /i/<code>` (and `/i/<code>/`), is not JSON: the Worker serves the
built `index.html` with the invite's preview tags (Open Graph, the Twitter card, the description and
the title): 「<name> 邀請你一起用吉諾分帳所分帳」 or "<name> invited you to split costs on Gino's Split
Lab" in the inviter's language, a line on what joining means, `og:url` the share URL, and the
mascot (`/og-image.png`, 1200 x 630) as the image; no email and no photo. A code that does not
work, a HEAD, more than 120 page loads per IP in 15 minutes, or a failed lookup get the page with
the app's own preview tags. In a browser, `index.html`'s first script moves the address to
`/?openExternalBrowser=1#/i/<code>` before anything else loads, and the app starts there. Every
other page of the app carries the generic preview (the app's name, a one-line description, the
same image). The answer is a page load like `/`: the session cookies renewed, `private, no-cache`,
`X-Frame-Options: DENY`.

### Expenses, comments, history
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| PUT | /api/groups/:gid/expenses/:eid | member | UpsertExpenseReq -> UpsertExpenseRes. Creates or updates (idempotent; the client makes the UUID). Server validates members (any member of the group, active or not), recomputes shares, checks payers, writes activity, bumps group version, refreshes summary. `rateBase` = the group currency the rate was chosen against (converted if the group currency changed since). Edits send `baseVersion` and `base` (the entry as the form opened, or, after a save the server refused for good, that save's base: section 8.4): the server merges only the parts this save changed; a part someone else also changed returns 409 `conflict` (details code `edited_elsewhere`). `base` may say which group currency its own rate is for (`base.rateBase`, else the save's `rateBase` is assumed); a base with an older one is converted like the stored entry before the merge. Both apps send it (the web via withEditBase, with the group currency from when the form opened; the iPhone app since 2026-11-07, review A4-01). A new entry past 20,000 rows (deleted ones counted) is 409 `limit_reached` `{limit: 'entry_rows'}`. A new entry whose id has a recurring copy's shape (a version-5 UUID with variant nibble 8, `http.ts` uuidFrom) is 400 `bad_request`: client ids stay version-4 UUIDs. A save that races a group currency change is read again against the new currency once, and answers 409 `conflict` `{code: 'currency_changed'}` only after a second change (review B2-06). `opId` (the web outbox's id of the save, the same on every try): kept with the save's history row, never sent back; a save of a stored entry whose opId's row exists went in already (a retry after a lost answer) and is answered 200 with the entry as stored, writing nothing, whether or not it would clash (reviews W2-correct-01, G9-contract-01). A save that changed nothing keeps no row, so its retry is merged like any save (review G13-correct-02). `kind` is `expense`, `payment` or `refund` (section 2, Refunds; a refund's `repeat` is stored as `none`). `refundOf` (refunds only): an id kept when it names another expense of this group, else stored as null, never refused; a save without the field keeps the stored link; any other kind stores null. A save of a stored refund made in the legacy view (section 6, Compatibility) is merged in that view and stored as the refund again. |
| DELETE | /api/groups/:gid/expenses/:eid[?keep=series] | member | -> DeleteExpenseRes {expense, groupVersion, seriesKept?} (soft delete; its receipt photos stay a day, so 復原 brings every one back, section 6, Receipt photos). Deleting the newest copy of a repeating entry (its head, a copy on its own date) stops the series, and 復原 brings it back unless the series changed since (the restore row below); with `?keep=series` (只刪除這一筆) the head's repeat moves to the newest live entry of the series before it, in the same batch (`handOverStmt`, review B2-05). Nothing can take it over for the series' first entry while it is still the head, a head whose date was moved, or with no live entry before it: the series then stops as with a plain delete. With `?keep=series` on a repeating entry the answer has `seriesKept` (whether a live entry of the series still repeats), on a retry too (review W7-correct-01). Both apps send it since 2026-11-07 (Gino's call): 刪除 on the newest copy of a repeating entry that has a live entry of its series before it asks 只刪除這一筆 (`?keep=series`) or 刪除並停止重複 (a plain DELETE), and `seriesKept: false` is said once (section 8.3, Expense detail). |
| POST | /api/groups/:gid/expenses/:eid/restore | member | -> {expense, groupVersion}. The entry comes back; a repeating head comes back so that its series has at most one live entry that repeats and no date is made twice (`restoreRepeat`, section 7; Gino's call of 2026-11-21). After `?keep=series`, the entry that took the repeat over gives it back in the restore's own batch while it is still as the hand-over left it: the only other live entry that repeats, the newest live entry before the head, with the head's repeat and schedule start, and no copy made since. After a plain delete (or a `?keep=series` that nothing could take over) the head repeats again while nothing else of its series repeats and nothing changed since. Otherwise the change wins: when the entry that took over was moved to another date or set to another repeat, the series made a copy since, or it was stopped since (an entry that repeats deleted, a repeat turned off), the entry comes back without its repeat, as a plain entry of the series, and the series goes on from the entry that repeats now (or stays stopped). `expense` is the entry as stored after that. Both apps read the group again right after the restore. |
| GET | /api/groups/:gid/expenses/:eid/history | member | -> {items: ActivityDTO[]} |
| GET | /api/groups/:gid/expenses/:eid/comments | member | -> {comments: CommentDTO[]} |
| POST | /api/groups/:gid/expenses/:eid/comments | member | {id?, body} -> {comment, groupVersion} (1 to 1000 chars) |
| DELETE | /api/groups/:gid/comments/:cid | member (author only) | -> {ok: true, groupVersion} |
| POST | /api/groups/:gid/import | member | BatchImportReq (max 500) -> ImportExpensesRes {imported: number, skipped: [{index, code, field?}], groupVersion}: `skipped` names each entry left out by its index in the request, `code` an UpsertErrorCode or `invalid_id` (also an id shaped like a recurring copy's), `duplicate_id`, `limit_reached` (past 5,000 live entries or 20,000 rows) or `exists` (the group has it already: such entries take none of the room, so a re-import near the limit says `exists`, not `limit_reached`; review B6b-02). Refunds are imported like expenses, with `refundOf` null. A currency change that lands meanwhile is handled per chunk as for PUT (below). |

### Compatibility (X-Evenly-Features)

A client lists the newer parts of the API it understands in the `X-Evenly-Features` request
header, comma separated (`src/worker/compat.ts`); today the only one is `refunds`. The web app
sends `X-Evenly-Features: refunds` on every call (`lib/api.ts` CLIENT_FEATURES), and the iPhone app
must too once it knows refunds. The iPhone app released before refunds decodes `kind` as expense or
payment only (also in an activity row's data), so a client without the header gets every refund in
the legacy view: `kind: 'expense'`, `payers` = the refund's shares (whose money it is), `split` =
`{method: 'exact', entries: [the refund's payers with their amounts as values]}`, `shares` = the
refund's payers; everything else (id, description, refundOf, receipt...) as it is. Every net, plan
and total is the same; only that app's own spending stats count the refund as spent. Where:
`GET /api/groups/:gid` and every other snapshot answer (POST and PATCH /groups), the PUT, DELETE and
restore answers, the 409 `conflict` details, an entry's history, `/api/activity` and the admin
account detail (`data.kind` 'refund' reads 'expense'; a change of kind that then reads expense to
expense is left out). The snapshot's ETag is `"<version>-legacy"` for that view, so neither view
is ever kept for the other on a 304. `GET /api/me` has no kinds, and `GET /api/me/export` keeps
refunds as they are for every client (a file to keep; the old app reads it as plain JSON).

A PUT of a stored refund is read in the legacy view when the client has no `refunds` (unless it
sends a refund itself), and when a client with it sends an expense whose `base` (or, without one,
the body itself) has the legacy view's money: an edit queued in the old app's outbox before an
update goes out later with the new header. Such a save is merged against the legacy view of the
stored refund (the 3-way merge as usual, 409 on a clash), then stored as a refund again: money as
the legacy view shows it keeps the refund's own (its split as made); changed money is read back
the other way round (the split's people got the money back, with their shares; the payers are
whose money it was, an exact split).

Receipt photos need no feature token (since 2026-10-30, up to three per expense). Every client gets
the same body: `receipt` is the first photo in its exact five-field shape, and `receipts`, the whole
list, is an extra key that the apps from before several photos ignore (iPhone 1.0's synthesized
Codable, the old web build); so the snapshot ETags do not change either. Those clients (iPhone 1.0,
web tabs and Home Screen apps still on the old build, and outbox items an old build queued, which
can wait up to 30 days) keep speaking the legacy routes, which now mean:
- `GET .../receipt?v=<version>` serves that photo, so `?v=<receipt.version>` is the first one.
- `PUT .../receipt` (附收據, 換一張, a new photo on an edit): the first photo becomes these bytes;
  photos 2 and 3 stay, and bytes equal to photo 2 or 3 move that photo up. Never 409.
- `DELETE .../receipt` (移除, 移除收據照片, × then 儲存): removes the first photo only, and the next one
  becomes first, so their remove dialogs (「群組裡的人都不會再看到這張照片。」, 「移除這張收據照片？」) stay
  true. Clearing every photo takes them one removal per photo: removing all at once would delete
  photos their user never saw. A repeat is not a second removal: a legacy DELETE from the same
  account on the same expense within a day (`RECEIPT_LEGACY_DELETE_WINDOW_S`, 86,400 s), while the
  photo first now is the one its last legacy DELETE left first, writes nothing and answers 200 with
  the list. So a retry after a lost answer (the old web outbox, which retries with no cap or
  expiry, a Home Screen app suspended mid-request, a phone offline for hours, iPhone 1.0's 再試一次
  or a second 儲存) does not take off a photo that client never showed. Such a DELETE names no
  photo, and while it waits the old web shows none, so nothing but time tells a retry from a
  deliberate removal of the next photo. The trade-offs, accepted (2026-10-30): the same old
  client's deliberate second removal of the same expense within the day writes nothing, which is
  safe (the photo shows again after the reload, and goes the next day, or from the web or iPhone
  1.1 at once); a retry that arrives more than a day after its lost answer still takes the next
  photo off. Another account's DELETE is not held. The window is a `rate_limits` row
  (`receipt-legacy-del:<uid>:<eid>:<version>`), no KV.
- A scan sends `image`, and its request to Workers AI is the one from before several photos.
They show the first photo only; nothing hints that there are others. Known race, accepted: if
someone changed the first photo after such a client last loaded, its PUT or DELETE acts on
whatever photo is first now. The other way round, new clients against a server from before
(a rollback, or a deploy's first seconds): the new routes answer a bare 404, which clients tell
from this server's own (`details: {entry: 'gone'}`, section 6): the web keeps the item failed with
重試 / 放棄, a removal too, and the iPhone offers 再試一次. A scan of two or three photos gets 400
`validation`, and one-photo scans keep working because they send `image`. There is no one-photo
mode: roll forward.

### Push notifications
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| GET | /api/push/status | user | -> PushStatusRes `{publicKey, prefs, devices, apns}`. `publicKey` is '' when the server cannot sign pushes (a VAPID variable missing, or the secret is not the private half of `VAPID_PUBLIC_KEY`). `devices` counts the account's browsers and iPhones. `apns` is true when the server can send to iPhones (the `APNS_*` variables and a usable `APNS_AUTH_KEY`); the iPhone app offers notifications only then. Since 2026-11-07 (review B3-03) also `appDevices`, the devices with the iPhone app (iPhone or iPad) on live sessions, and `appleWeb`, the web subscriptions on `*.push.apple.com` on live sessions (Home Screen web apps on iPhone and iPad, Safari on a Mac); both optional in the type, since servers before omit them. They let each app say that a phone gets every notification twice when both its app and its Home Screen web app have them on: the web 通知 card on an iOS Home Screen app notes it when the account's iPhone app gets them too, and the iPhone app's 通知 when the Home Screen web app does. |
| PUT | /api/push/subscription | user | PushSubscriptionReq (`PushSubscription.toJSON()`; an old client's `tz` is still accepted and checked, never stored; other keys are dropped) -> {ok: true, devices}. Stored for this account and this session. The same endpoint again updates keys, session and label and resets `failures` (and leaves `tz` ''); an endpoint stored for another account moves to this one (the device changed account). At most 10 per account: a new one past that deletes the devices that worked (`last_ok_at`, else `created_at`) longest ago. |
| DELETE | /api/push/subscription | user | {endpoint} -> {ok: true}; only this account's own row; an unknown endpoint is ok too. |
| PUT | /api/push/apns | user | ApnsDeviceReq `{token, environment, bundleId, tz?, label?}` from the iPhone app -> {ok: true, devices}. `tz` is still accepted and checked, never stored (only the 1.1 build sends it; 1.0 has no notifications, and later builds do not). This iPhone's APNs device token, stored for this account and this session, as for a subscription: the same token again updates session, environment and label and resets `failures` (and leaves `tz` ''); a token stored for another account moves to this one; at most 10 iPhones per account, a new one past that deletes the iPhones that worked longest ago. |
| DELETE | /api/push/apns | user | {token} -> {ok: true}; only this account's own row; an unknown token is ok too. |
| PUT | /api/push/prefs | user | `Partial<PushPrefsDTO>` -> PushPrefsDTO (all three); keys not sent keep their value. Browsers and iPhones follow the same prefs. |
| POST | /api/push/test | user | {} -> PushTestRes `{sent, removed, failed}`: a test notification to every device of the account, browsers and iPhones, now, in its language (a tap opens `/account` on the web, the route `account` on an iPhone). 5 an hour, else 429; 503 `server_error` when neither Web Push nor APNs is set up. |
| POST | /api/push/run | owner; any user when ENVIRONMENT is not production | {} -> {groups, sent, removed, failed}: runs the sender now (staging has no cron). Others get 404 `not_found` in production. |

Subscription checks (400 `validation`, `details: [{path, message}]`): `endpoint` at most 1024
characters, `https:` with no user, password or port, on `fcm.googleapis.com`,
`updates.push.services.mozilla.com`, `push.services.mozilla.com`, or a subdomain of
`push.apple.com` or `notify.windows.com` (the Worker POSTs to it, and never follows a redirect);
`keys.p256dh` base64url of a 65-byte P-256 point (0x04 first); `keys.auth` 16 bytes; `tz`
optional, an IANA zone name when sent, and never stored: every write leaves the column '' (review
B4b-12: quiet hours were never built, so no time zone is kept; current clients do not send it).

iPhone checks (the same 400 `validation`): `token` hex, 64 to 200 characters in pairs (any case,
stored in lowercase); `environment` `sandbox` (builds run from Xcode) or `production` (TestFlight
and the App Store); `bundleId` exactly `APNS_TOPIC` (`com.ginochang.evenly`); `tz` as above
(checked when sent, never stored);
`label` at most 60 characters (spaces folded; not sent or blank: the User-Agent's device kind).

What an iPhone gets (services/apns.ts, section 7): the web notification's title and body as
`aps.alert`, `aps.sound` `default`, `aps.thread-id` the group id (none for the test notification),
no badge, and `route`, the app route a tap opens: `group/<gid>/expense/<eid>` for one new expense,
refund or payment, `group/<gid>` for anything else in a group, `account` for the test
notification. Headers: `apns-push-type: alert`, `apns-priority` 10 (5 for the Splitwise import
summary, web push's low urgency), `apns-collapse-id` the web tag (`g:<gid>`, `test`),
`apns-expiration` a day, `apns-topic` the bundle id the iPhone registered with.

### Receipt scan
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| POST | /api/receipts/scan | user | ReceiptScanReq `{image}` or `{images}`, with `currency?`, `locale?` -> ReceiptScanDTO, one answer for the whole purchase. Exactly one of `image` (one photo: what every client sends for one, so it works on any server) and `images` (1 to 3, in the order the photos have on the expense). Each is a `data:image/jpeg`, `png` or `webp` base64 data URL of at least 200 characters whose header (JPEG SOF0 to SOF15 but C4, C8 and CC, found by walking the segments; PNG IHDR; WebP VP8, VP8L or VP8X; within the first 64 KB decoded) says at most 2,000 px on the longest side (`RECEIPT_SCAN_MAX_SIDE`; both apps send at most 1,600). The route reads the body itself, up to 3 MiB (`RECEIPT_MAX_BYTES`). `currency`: the hint, the form's currency when the scan starts (a receipt that shows no currency is read in the hint's decimals). `locale` (default zh-TW): the language of `warnings`. Money in the answer is in major units as plain numbers, checked against the currency's decimals; `totalFound` says whether a total was read (judged before the lines' sum stands in for a missing one), and `usage` has `photos` and `calls`. `?model=` (the owner only, in every environment) picks one of `@cf/google/gemma-4-26b-a4b-it` (the default, `RECEIPT_MODEL`), `@cf/qwen/qwen3.8-27b` and `@cf/meta/llama-4-scout-17b-16e-instruct`; from anyone else 403 `forbidden`, another name 400 `validation`. `?joint=1` or `?joint=0` (the owner only, in every environment, 403 otherwise, 400 for another value): two or three photos in one call, or one call per photo, whatever the settings say (the release check, comparisons); nothing for one photo. |

The photos sent here are read once and dropped: the scan stores nothing, and neither the photos
nor their text is logged. (The app keeps smaller copies with the expense only through the receipt
photo routes below.) Checks, in order: 401, 413, 400 `bad_request` (not JSON); 400 `validation`
(neither or both of `image` and `images`, path `['image']`, "Send image or images"; 0 or more than
3 images, `['images']`; a photo's prefix or length, or a size that cannot be read or is over 2,000
px, `['image']` or `['images', i]`, "Send each photo as a JPEG, PNG or WebP of at most 2000 px on
its longest side"); `?model=` and `?joint=` (403, 400); 502 `scan_failed` `reason: 'model'` without
an AI binding; then the counts, the neurons, and the call or calls.

Limits, in fixed UTC days, counted in photos read: `RECEIPT_PER_DAY` per account (default 30, key
`receipt:user:<uid>:<day>`; staging 90) and `RECEIPT_GLOBAL_PER_DAY` for the whole app (default
300; staging 120, key `receipt:app:<day>`), each taken with `takeAmount(N)` (a take that does not fit writes
nothing: 429 `rate_limited`, `scope` `user` or `app`), so a three-photo scan takes 3 and ten of
them use what thirty one-photo scans do; then the day's Workers AI neurons
(`RECEIPT_NEURONS_PER_DAY`: 7,000 in production, 1,500 on staging, 500 anywhere else, key
`receipt:neurons:<day>`; production was 8,000 until review Q-01: cf-guard pauses every Worker on the
account once a day's neurons reach 9,000, its DAILY_FRACTION 0.9 of the free 10,000, so production
and staging together stay at 8,500 with 500 left for REST model comparisons). A scan sets its whole worst case aside in one `takeAmount` before any
model call, and corrects it to what the calls really cost with one `addToCount` once they are back:
- `receiptWorstCase(model, photos)` = `ceil(neuronsFor(model, 8,000 + (photos - 1) x 5,200,
  receiptMaxTokens(photos)))`, with `receiptMaxTokens` 1,500 / 2,250 / 3,000 (about 60 / 90 / 120
  lines): Qwen 3.8 764 / 1,195 / 1,626, Gemma 4 114 / 182 / 250, Llama 4 Scout 313 / 498 / 684; a
  model with no known rates counts at the dearest known ones. The size cap is what makes these true
  worst cases (a 2,000 x 2,000 photo is at most about 5,200 tokens with Qwen).
- One call with every photo sets aside `receiptWorstCase(model, N)`; one call per photo `N x
  receiptWorstCase(model, 1)` (Qwen 2,292 for three, Gemma 342).
- A call that answered counts its `receiptNeuronsSpent`; one that failed or timed out counts its own
  worst case (it may have run all the same); a scan that throws keeps the whole reservation.
Qwen 3.8 therefore never fits on staging. Past a limit, or when the Workers AI daily allowance is
used up (error 3036, which only the Free plan answers): 429 `rate_limited` with `details.scope`
`user`, `app` or `ai` (the neurons) and `retryAfter` to 00:00 UTC (also `Retry-After`), before any
model call: nothing is called and nothing is billed. That allowance, 10,000 neurons a day, belongs
to the Cloudflare account, shared by staging and production, and since the move to Workers Paid
(2026-10-29) what goes past it is billed rather than refused, while our limits count per
environment: hence the two budgets that add up to less than it, the small staging limits and the
owner-only `?model=` (the other models cost 5 to 10 times as much). More photos per tap only use
the day up sooner. Counts already taken stay taken when a later check refuses.

Which path:
- One photo: the single call from before several photos, unchanged (the same request, prompt and
  schema; 1,500 output tokens, 55 s).
- Two or three: one call with every photo when the owner sent `?joint=1`, or with no `?joint=`
  when the `RECEIPT_JOINT` secret is `on` and the model is in `RECEIPT_JOINT_MODELS` (code: Gemma 4
  and Qwen 3.8). The system prompt is `RECEIPT_SYSTEM_PROMPT`, a blank line and
  `RECEIPT_PHOTOS_PROMPT` with the count (parts of one long receipt from the top down, or a bill
  and its card slip; every line once; the bill's final amounts; `sameReceipt`); the user content is
  the images in order, then `Photos 1 to {n} above, in order. Today is <day>. Currency hint: <code
  or none>.`; the schema `RECEIPT_SCHEMA_PHOTOS` (`RECEIPT_SCHEMA` plus a required boolean
  `sameReceipt`, last); `max_tokens` `receiptMaxTokens(N)`; 85 s (`RECEIPT_TIMEOUT_MULTI_MS`; the
  apps wait 90). For the Qwen family, an answer whose prompt tokens are above 0 but under 1,200 plus
  `floor(w x h / 1,400)` for each photo (sizes from the headers) gets the warning `notAllRead`, and
  the model, N, the count and the floor are logged (never the image or the text). The floor is a
  sum, so it tells only for photos of similar size: a reading of just the first photo can pass it
  when that one is much larger than the others (a camera shot and two screenshots). No token count
  says which photos were read. The release check's photos are all 1200 x 1600, so it does not try
  that blind spot: the lines it checks (every line once, in printed order), not the guard, are
  what show a photo left out.
- Otherwise one call per photo, all at once: each is the one-photo request with its 55 s and one
  sentence at the end of its text (` This is photo {i} of {n} of one receipt, so it may show only
  some of its lines.`), joined by `mergeReadings`: the lines in photo order, the overlap between
  photos next to each other (the longest run of 1 to 8 lines, same name after NFKC, lowercase, no
  spaces or tax marks, same amount) dropped once (`overlapDropped`); the total, tax, tip and
  discount from the last photo with a total (what it lacks from the last photo that has it), two
  totals that differ giving `totalsDiffer`; the store and category from the first photo that names
  a store; the date from the first photo that names the store and a date, else the first with a
  date; the currency by `normalizeReceipt`'s rule for one answer (the first photo whose code is not
  a guess, or is other than the hint: a ¥ reading counts even when the model calls it a guess),
  else the first that names one. A date of today (UTC, the day each call is told) counts as one the
  model filled in on a part that prints none (Gemma 4 does) when another photo prints a different
  date and some photo has no total of its own (the set holds parts of one long receipt): it is
  then neither compared nor used. Tomorrow is never taken for filled in: a receipt printed in
  Taiwan's or Japan's early hours (00:00 to 08:00 or 09:00 local) carries the local day, UTC
  tomorrow. Nor is today when every photo has its own total (whole receipts, or a bill and its
  slip): two receipts from one store, one of them from today, stay two. `sameReceipt` is false when two photos name different stores, or two
  that name a store give different dates (a part without the store's name is not compared), and
  then every field is the first photo with a total, never two receipts added together. Two names
  are one store when their letters and digits (NFKC, any case) are the same, or one holds the other
  and the shorter has at least 3 (THE PINK DOOR, PINK DOOR, The Pink Door Restaurant); and a photo
  naming another store with no lines and the largest total is the card slip of the bill (a slip
  printed in another script). A photo whose call failed is left out (`photoUnread`); every call
  failed: 502 `scan_failed`, `reason: 'timeout'` when any timed out, else `model`.
  `usage` sums the calls that answered; `calls` = N.
- On both paths the calls and the correction of the day's neurons run inside the request's
  `waitUntil` (up to 30 s after the client goes away), so a scan stopped in an app, or a closed
  tab, keeps only what it really used counted, not the whole worst case.
- `RECEIPT_JOINT` is a secret, so it changes with no code change (`npx wrangler secret put
  RECEIPT_JOINT --name evenly-api`, staging `--env staging`), set once the release check passed
  there (docs/notes/receipts.md); never a `[vars]` entry while the secret exists. Staging: `on`
  since 2026-10-30 (Gemma 4). Production: unset until its own check (Qwen 3.8).

Reading the answer (`normalizeReceipt`) with two or three photos also: a printed total the lines do
not fit, with a block of 1 to 8 lines repeated right after itself, drops the second copy when that
makes the lines fit (the longest block first, at most N - 1 blocks; `overlapDropped`; blocks are
tried by their length and sum, two at a time among the first 64 of those, so one line repeated 200
times stays quick); lines that
still do not fit get, after the two tax notes, `lineTwice` (the gap is one line's amount),
`linesMissing` (the lines come to less) or `itemsDontFitMulti` in place of the general note;
`sameReceipt === false` adds `notSameReceipt`. Their order: `photoUnread`, `notAllRead`,
`notSameReceipt`, the usual total and line notes, `overlapDropped`, `totalsDiffer`. 502
`scan_failed` with `details.reason`: `model` (the model failed or gave no JSON, or the AI binding
is missing), `timeout` (55 s, or 85 s for one call with two or three photos), or `unreadable` (no
total, no items and no store name, on any photo). Only an attempt that passes the body, field,
`?model=`, `?joint=` and binding checks counts toward the limits; from there every attempt counts,
a failed model call included.

### Profile photo
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| PUT | /api/me/avatar | user | AvatarReq `{image}`, a `data:image/jpeg;base64,` or `data:image/png;base64,` data URL -> AvatarRes `{avatar: "<version>"}`. The route reads the body itself, up to 401,024 bytes (`AVATAR_MAX_BODY`: 150,000 bytes as base64 with every `/` escaped as `\/`, which Apple's JSON encoders do). |
| DELETE | /api/me/avatar | user | -> `{avatar: null}`, also when there was none. |
| GET | /api/users/:userId/avatar?v=<version> | user | -> the bytes, `Content-Type` the stored type, `ETag: "<version>"`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin` (no other site, a sibling `*.ginochang.com` one included, can show it with the viewer's cookie; CORS fetches and the iOS app are not affected); with `v`, `Cache-Control: private, max-age=31536000, immutable`, without, the current photo with `private, no-cache`. `If-None-Match` with the version: 304. |

The app makes the image (center-cropped square, 256 x 256, JPEG quality 0.85; section 8.3). The
Worker keeps at most 150,000 decoded bytes (`AVATAR_MAX_BYTES`) whose start matches the data URL's
type (JPEG `FF D8 FF`, PNG `89 50 4E 47`); anything else, a body that is not JSON included, is 400
`bad_request` with `details: {fields: ['image']}`. At most 30 uploads per account a day
(`AVATAR_PER_DAY`; a fixed window in `rate_limits`, key `avatar:<uid>`, counted once the checks
pass): past it 429 `rate_limited` with `retryAfter`. The version is the first 16 hex characters of
SHA-256 of the bytes, kept in `avatars.version` and `users.avatar`. A change (a new version, or a
removal) bumps the version of every group the account has a member row in, in the same batch, as
PATCH /api/me does for a name (`touchUserGroupsStmt`: `groups.updated_at` stays), so cached
snapshots and their ETags pick it up; the same photo again writes nothing. No activity row and no
push. A cookie write needs this origin like every other one (403 `forbidden`).

Who sees a photo: the person, and an active member of a live group in which the person has a
member row linked to their account (`members.user_id`), active or not (people who left still show
in old entries), that the person opened themselves (`members.accepted_at`, section 4, Payment
details and photos: an account someone linked by email shows no photo until then). Placeholders
never have one. GET answers 404 `not_found`, the same body every
time, when there is no photo, the requester may not see it, or `v` is given and is not the current
version. It says `Vary: Origin`, not `Vary: *` (below): the answer is private and its `?v=` address
never changes its bytes, so a shared cache never stores it and the browser keeps it for a year.

The DTOs carry the version as `avatar` (string or null): UserDTO, MemberDTO (null for
placeholders and while `detailsHidden`), `GroupListItemDTO.members[]` (null for a member not
opened yet, mine excepted) and FriendDTO (null for `m:` friends and while `detailsHidden`). Older clients
ignore it; the app treats a missing field as null. A client builds the photo's address as
`<API base>/api/users/<userId>/avatar?v=<avatar>`.

### Receipt photos
Up to three photos of the receipt kept with an expense (one since 2026-10-25, up to three since
2026-10-30: a long receipt in parts, from the top down, or a bill and its card slip), in Workers KV
(binding `RECEIPTS`, key `receipt:<expense_id>:<version>`; since 2026-10-29 Workers Paid includes
1 GB stored, 1,000,000 writes and 10,000,000 reads a month for the whole Cloudflare account, and
bills what goes past them). In D1 an expense's first photo is its `receipts` row (0006) and the
second and third are `receipt_extras` rows (0016), so code from before several photos still reads
and writes the first one as it did. Group members see them. A photo's version is the first 16
lowercase hex characters of the SHA-256 of its bytes (test vectors: the 269-byte 4 x 4 JPEG of
`tests/worker/receipt-photos.test.ts` is `938a494efb687c77`, its 95-byte 2 x 2 PNG `6acadc78bbbfc36f`).

| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| PUT | /api/groups/:gid/expenses/:eid/receipts/:version?w=<px>&h=<px> | member | The body is the image itself, `Content-Type: image/jpeg` or `image/png` (no JSON, no base64), at most 600,000 bytes (`RECEIPT_PHOTO_MAX_BYTES`), and `:version` is its SHA-256 prefix (the web uses `crypto.subtle.digest`, the iPhone CryptoKit) -> ReceiptPhotosRes `{receipt, receipts, groupVersion}`: the photo after the ones the entry has. |
| DELETE | /api/groups/:gid/expenses/:eid/receipts/:version | member | -> ReceiptPhotosRes; takes that photo off now, and the later ones move up. Works on a deleted entry (its page shows its photos until the purge). A version the entry does not have: 200, nothing changes. After the last: `{receipt: null, receipts: [], groupVersion}`. |
| GET | /api/groups/:gid/expenses/:eid/receipt?v=<version> | member | -> any photo of the entry by its version, with its `Content-Type`, `ETag: "<version>"`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`; with `v`, `Cache-Control: private, max-age=31536000, immutable`, without, the first photo with `private, no-cache`. `If-None-Match` with the version: 304 (KV is not read). There is no GET on the `receipts/` path. |
| PUT | /api/groups/:gid/expenses/:eid/receipt?w=<px>&h=<px> | member | Legacy (iPhone 1.0, older web builds and their outbox items): the first photo becomes these bytes -> ReceiptRes `{receipt, groupVersion, receipts}`, `receipt` the uploaded one, in its five fields. Photos 2 and 3 stay; bytes equal to photo 2 or 3 move that photo up (no KV write, no store or KV-day check) and the old first goes; the first photo's bytes again write nothing. Never 409. |
| DELETE | /api/groups/:gid/expenses/:eid/receipt | member | Legacy: removes the first photo only, and the next one becomes first -> ReceiptDeleteRes `{groupVersion, receipt, receipts}` (iPhone 1.0 reads `{groupVersion}`). No photo: `{groupVersion, receipt: null, receipts: []}`, nothing changes. A repeat from the same account within a day, while the photo it left first is still first, writes nothing (section 6, compatibility). |

- Every 404 of `PUT` and `DELETE .../receipts/:version` is `{error: {code: 'not_found', message:
  'Not found', details: {entry: 'gone'}}}`, the same body for every refusal (no access, no such
  entry, a deleted entry on PUT, a group deleted). A server without these routes answers a bare 404
  (`app.notFound`), so a client counts a removal as done only on this one. The legacy routes and
  GET keep their bare 404.
- Checks on `PUT .../receipts/:version`, in order: `:version` matches `^[0-9a-f]{16}$` (else 400
  `bad_request`, `details: {fields: ['version']}`); `w` and `h` whole px from 1 to 4000
  (`RECEIPT_MAX_SIDE`; `fields: ['w']` or `['h']`); the Content-Type (`fields: ['body']`);
  `Content-Length` over 600,000 (413 `payload_too_large`); the binding (503 `server_error`); an
  active member of the live group whose expense this is and is not deleted (404 `not_found`, `entry: 'gone'`); the
  body, read with the size checked as it arrives (413), not empty and starting the way its type
  says (JPEG `FF D8 FF`, PNG `89 50 4E 47`; `fields: ['body']`); its SHA-256 prefix is `:version`
  (400, `fields: ['version']`, "The version is not the SHA-256 of the photo"). Then: already on the
  expense, in any place: 200 with the list, nothing written or counted (a retry whose answer was
  lost); three photos already: 409 `limit_reached` with `details: {limit: 'receipt_photos', max: 3,
  receipts}`, nothing written or counted; 40 uploads per account a UTC day, new and legacy routes
  together (`RECEIPT_PHOTO_PER_DAY`, key `receipt-photo:user:<uid>:<day>`; 429 `rate_limited`,
  `scope: 'user'`, `retryAfter` to 00:00 UTC); the stored total of both tables plus this photo past
  800,000,000 bytes (`RECEIPT_STORE_MAX_BYTES`; staging 30,000,000): 503 `receipts_full`, and for a
  photo that becomes a second or third one also `receipt_extras` plus it past 150,000,000 bytes
  (`RECEIPT_EXTRAS_MAX_BYTES`): code from before several photos counts only `receipts`, so after a
  rollback the store still stays inside the account's 1 GB of KV; past
  `RECEIPT_KV_WRITES_PER_DAY` KV writes for the whole app in a UTC day (900 by default; production
  sets 500, staging 180; key `receipt-photo:kv:<day>`): 503 `receipts_quota` with `retryAfter` (also
  when KV itself refuses the write); then the KV put and one batch.
- The legacy PUT keeps its order (w, h, the Content-Type, the size, the binding, the member and a
  live entry, the bytes, the 40 a day counted before the same-bytes check, the store, the KV day),
  and reads the photo it replaces inside its batch, so two PUTs at once never delete the same old
  object; the replaced photo's object goes after the batch unless the new list names it (a failed
  delete is logged). The entry deleted meanwhile: its new object goes, 404. Photo 2 or 3 removed
  meanwhile: 503 `server_error`, "The photos of this entry changed at the same time. Try again".
  A batch of either legacy PUT that throws may still have landed: the photos are read again, and
  the new object goes only when no row names it; when the uploaded bytes are first now, the photo
  they replaced goes too; when the photos cannot be read, every object stays (logged).
- Rules every photo write keeps (`tests/worker/receipt-photos.test.ts` pins them):
  - I1, order: the `receipts` row, then `receipt_extras` by `created_at`, then `version`. No position
    is stored; a new photo goes last (an extra's `created_at` is a millisecond after the latest
    one's when now is not later).
  - I2, limits: at most `RECEIPT_PHOTOS_MAX` = 3 photos, and one row per `(expense_id, version)`
    across both tables, so the same bytes are never on one expense twice and every upload can be
    repeated safely.
  - I3, a first photo: an expense with extras has a `receipts` row. Only old code's DELETE during a
    rollback breaks it; readers then take the earliest extra as the first photo, and N1 repairs it.
  - I4, no stray objects: a new KV object is written before its batch and deleted again if no row
    names it afterwards; a photo's object is deleted before its row, so a failed KV delete changes
    nothing; apart from the photo a removal takes off, a KV key the expense's list still names is
    never deleted. Every delete of an object a
    batch stopped naming, or never got to name, reads the photos again just before (a second time
    when the first read fails) and keeps the object when a row names it or the photos cannot be
    read (logged): a failed batch plus a failed read never deletes bytes a committed row names.
  - I5, the DTO: `ExpenseDTO.receipt` is the first photo or null, `ExpenseDTO.receipts` the whole
    list.
  - N1 (promote: no `receipts` row, so the earliest extra becomes it) and N2 (dedupe: an extra whose
    version is the first photo's goes, without touching KV) come first in every photo write batch,
    except a removal's, where they follow its deletes. One batch decides each place (the first photo
    when there is none; else an extra while there are fewer than two), and D1 runs one batch at a
    time: two adds racing for the last place get one 200 and one 409 (the loser's object deleted),
    two identical adds leave one row and one object.
  - Every photo write bumps the group version as an expense edit does and carries its summary along
    (no balance moves); the entry's own version and `updatedAt` stay; no activity row and no push. A
    race can add one harmless extra bump.
- Who sees them: an active member of the live group, the rule of the group snapshot; GET answers one
  404 `not_found` (the same body) for every refusal: no photo, not allowed, a version the entry does
  not have. Works with the cookie (an `<img>`) and Bearer. `Vary: Origin`, not `Vary: *` (below);
  the `receipts/` path takes writes only and keeps `Vary: *`.
- Deleting the expense (a soft delete) keeps its photos, so 復原 brings every one back. The daily
  job picks due expenses, not photos, so an expense's photos go together: deleted more than 24 hours
  ago or in a deleted group, oldest deletion first, at most 100 expenses a run
  (`RECEIPT_CLEANUP_EXPENSES_PER_RUN`, so at most 300 photos: 302 subrequests of the 10,000 Workers
  Paid allows, 300 KV operations of KV's 1,000, and about 300 D1 statements; it was 25 until review
  B4b-13, when a deleted group with 300 photo entries took 12 days and every deletion after it
  waited). The KV deletes run together;
  then one batch deletes, from each row's own table, the rows whose KV delete went through, by
  `(expense_id, kv_key)` (a failed one keeps its row for the next run), and bumps the version of
  each group whose photos went, carrying its summary (review B4a-02: a cached snapshot, whose ETag
  is the version, would otherwise keep listing photos that now answer 404). Since it runs once a
  day, a photo goes one to two days after its expense was deleted, and within a day after its group
  was; a deletion of more than 100 entries goes a day at a time, oldest first. A
  restore after a partial purge brings back what is left. Deleting an account keeps the photos it
  uploaded (group content). The owner's erase of a deleted group (`POST /api/admin/groups/:gid/purge`,
  "Other" below) deletes its photos the same way.
- ExpenseDTO carries `receipt` (`{version, mime, width, height, bytes}` or null, the first photo)
  and `receipts` (every photo, first to last, 0 to 3), in every answer with an expense (snapshots,
  saves, deletes, restores, the 409 conflict's copy) and in the export, which has the metadata only,
  never the bytes. They come from one correlated subquery per expense (`db.ts` RECEIPT_COLUMNS,
  `r_extras`). Clients read them through `photosOf` (`shared/receipts.ts`; the iPhone app's
  `ExpenseDTO.photos`): `receipts` when it is an array (elements that are not a ReceiptDTO dropped),
  else `receipt` alone; when `receipt` differs from the list's first (an older client patched only
  `receipt` in a cached copy), the legacy meaning (a new `receipt` replaced the first photo, a null
  one took it off); at most 3. Every photo's address is
  `<API base>/api/groups/<gid>/expenses/<eid>/receipt?v=<version>`. Recurring copies start without
  photos.

### Other
| Method | Path | Auth | Body -> Response |
|---|---|---|---|
| GET | /api/fx?base=TWD&date=YYYY-MM-DD | none | -> FxRes (cached per day in D1; falls back to the latest earlier day). Dates must be 2000-01-01 or later (else 400). A day every provider failed for is not fetched again for 10 minutes (`rate_limits` key `fx-miss:<day\|latest>`), and provider fetches are limited per IP (120 per 15 minutes, key `fx:ip:<ip>`): past either, the answer is the nearest cached day (review B2-09; `getUsdRates(db, date, {mayFetch})`). |
| GET | /api/health | none | -> {ok: true, env} |
| GET | /.well-known/apple-app-site-association | none | -> `{"webcredentials":{"apps":["7XHV5223X7.com.ginochang.evenly"]}}` as `application/json`, no redirect, on every host: the associated domain that lets iOS hand the iPhone app its Google way back (section 3, Google in the iPhone app). `public, max-age=3600`. |
| GET | /app/auth/google | none | -> a small zh and en HTML page saying to go back to the app (the iPhone app's way back, opened in a plain browser); no script, no-store, never shows the query. |
| POST | /api/admin/reset-link | owner | {email} -> {url, expiresAt} |
| POST | /api/admin/apple-check | owner | {} -> {configured, checks: [{clientId, status, error, ok}]}: a made-up code exchanged at Apple for the bundle id and the Services ID; `ok` (Apple's `invalid_grant`) means Apple took the client secret (section 3, Apple). |
| GET | /api/admin/stats | owner | -> {users, groups, expenses} counts |
| GET | /api/admin/users?q=&limit=&offset= | owner | -> {total, users: AdminUserRow[] (with `emailVerified`, `appleLinked` and `googleLinked`), stats: {users, newLast7, activeLast7, withEmail, withPassword, deviceOnly, groups, entries}}; `deviceOnly` = no email and neither Apple nor Google linked (an email signs in anywhere with a code, and Apple or Google finds its account on any device; the stats query counts `linked_only`), so the owner page's 「有 Email / 只在裝置上」 tile no longer adds up to all users (review B7-09); q matches name or email; newest first |
| GET | /api/admin/users/:id | owner | -> {user (row + payInfo, venmo, paypal), groups (id, role and deleted among them), sessions (label, createdAt, lastUsedAt, expiresAt), activity (latest 20)}; never hashes, session ids or tokens |
| POST | /api/admin/groups/:gid/purge | owner | {} -> AdminGroupPurgeRes `{done, photosDeleted, photosFailed, photosLeft}`: erases a deleted group for good, which the privacy page offers its admins by email (review B4a-01; the steps are in WORKER.md, routes/admin.ts). Photos first (each KV object, then its row, at most 300 a call, `PURGE_PHOTOS_PER_CALL`): while any is left, `done: false` and nothing else changes, so call again (`photosFailed` above 0 means a KV delete failed, and the next call tries it again). Then one batch deletes the group row with its cascade (members, claim links, entries, comments) and its activity rows: `done: true`. 404 `not_found` when there is no such group (or it was erased already), 409 `conflict` while it is live (an admin deletes it in the app first), 503 `server_error` when it has photos and the KV binding is missing. |

Validation limits: name 1 to 60 chars (trimmed), group name 1 to 80 (both counted in UTF-16 units,
as zod counts them, so an emoji or a character such as 𠮷 counts as two; both apps cut member names
between characters to fit, the web's `features/groups/memberNames.ts` and the iPhone's
`GroupsNames.clip`, and refuse a longer group name before sending it; review C3-09), description 0 to 120
(an expense or a refund needs a description; payments may be empty), notes 0 to 2000, payInfo 0 to 300,
venmo/paypal 0 to 50 `[A-Za-z0-9_.-]`, emoji 0 to 16 chars, color `#RRGGBB`, currency 3 uppercase
letters, category must be a known key (`categories.ts`) else `general`, date valid ISO date between
2000-01-01 and today + 1 year, amount 1 to MAX_AMOUNT, fxRate > 0 and < 1e9 (exactly 1 when the
currency equals the group currency), entries/items <= 50, item names <= 60.

CORS, for cross-origin Bearer callers only (old app builds, vite dev, tests; the app on the Worker's
own origin needs none): allow origins from `ALLOWED_ORIGINS` (comma separated), methods GET POST PUT
PATCH DELETE OPTIONS, headers `Authorization, Content-Type, If-None-Match, X-Evenly-User,
X-Evenly-Features`, expose
`ETag`, max-age 86400, and never `Access-Control-Allow-Credentials` (no other origin may read an
answer made with the cookie). Every `/api` answer says `Vary: *`, which no cache stores (the
evenly-v3 service worker still on some phones caches every same-origin GET, and its `Cache.put`
throws on `Vary: *`), except GET and HEAD `/api/fx`, which say `Vary: Origin` (public,
`max-age=3600`), and GET and HEAD `/api/users/:userId/avatar` and
`/api/groups/:gid/expenses/:eid/receipt`, which say `Vary: Origin` too (private and versioned; the
evenly-v3 worker keeps only ok answers, by URL, and a `?v=` address never changes its bytes; every
receipt photo loads from there, and `.../receipts/:version` takes writes only, so it keeps
`Vary: *`); the OPTIONS preflight says `Vary: Origin`. Answers without their own
`Cache-Control` get `no-store`. The body-size gate lets three paths past 256 KB: the scan (3 MiB),
the profile photo (`AVATAR_MAX_BODY`) and a receipt photo on either path (`RECEIPT_PHOTO_PATH`,
`RECEIPT_PHOTOS_PATH`: 600,000 bytes). It is `hono/body-limit`: a `Content-Length` over the limit
is refused before anything is read, and a body without one is counted as it arrives and refused
once it passes the route's limit (reviews B1-03 and B3-02: a chunked body used to be read whole).

## 7. Worker internals

- `src/worker/index.ts`: Hono app, CORS and the `Vary` and `Cache-Control` headers of section 6, the
  body-size gate, JSON error handler (ApiError -> body; ZodError -> 400 `validation`; anything else
  -> 500 `server_error` with the message logged, never leaked), page loads of `/` and `/index.html`
  (the built page with the session cookies renewed, section 3), friend invite pages `/i/<code>`
  (the same page with the invite's preview tags, section 6, Friend invites), the associated domain
  file and the iPhone app's way back page (section 3, Google in the iPhone app), and paths with no
  file (section 1), mounts route modules, and `scheduled()`, which runs the push sender for the
  `* * * * *` cron and `runDaily` for the daily one.
- `src/worker/env.ts`: `Env` bindings (D1, ASSETS, AI, RECEIPTS) and vars, Hono `AppEnv` type, `AuthUser`
  (with `via: 'bearer' | 'cookie'`).
- `src/worker/http.ts`: `ApiError`, `fail(status, code, message, details?)`, `readJson(c, schema)`,
  `nowISO()`, `newId()`, `randomToken(bytes)`, `sha256Hex(s)`.
- `src/worker/db.ts`: row types, row -> DTO mappers, common queries (`getGroupForMember`, ...).
  `requireMember(db, gid, userId, {accept?})`, the membership check of every group route, also
  marks the caller's member as opened (`acceptMembers`, unless `accept: false`), and
  `toMemberDTO(row, viewerId)` holds back what `detailsShown` says (section 4, Payment details and
  photos).
- `src/worker/auth.ts`: password hash/verify, sessions from the Bearer header or the session
  cookies (section 3), `requireUser` / `optionalUser` middleware, `startSession` for sign-ins, the
  cookie helpers, `rateLimit(db, key, limit, windowSec)`.
- `src/worker/routes/*.ts`: one module per area (auth, me, groups, invites, expenses, fx, admin,
  push, receipts, avatars, receiptPhotos).
- `src/worker/routes/invites.ts` and `services/invitePage.ts`: friend invite links (section 4 and
  section 6, Friend invites): the code, the routes on the 1:1 ledger rules of `routes/groups.ts`
  (`pairGroupOf`, `createPairGroup`, `assertGroupRoom`, `limitLinks`), and the preview tags written
  into `index.html` for `/i/<code>`.
- `src/worker/routes/receiptPhotos.ts` and `services/receiptPhotos.ts`: the receipt photos of
  section 6 (PUT and DELETE `.../receipts/:version`, the legacy PUT, GET and DELETE `.../receipt`
  with their batches, I1 to I5, N1 and N2; the KV key and the daily cleanup per expense).
  `db.ts` RECEIPT_COLUMNS carries every photo with an expense (`r_extras`, one correlated
  subquery), and `toExpenseDTO` gives `receipt` and `receipts`; `shared/receipts.ts` has
  `RECEIPT_PHOTOS_MAX` and `photosOf`.
- `src/worker/routes/avatars.ts`: the profile photo (section 6, Profile photo): PUT and DELETE
  /api/me/avatar, GET /api/users/:userId/avatar with the visibility rule in one query, and the
  helpers the export uses (`avatarDataUrl`, `blobBytes`).
- `src/worker/services/emailCodes.ts`: the email codes of section 3 for both route modules
  (`countStart` the start limits, `sendCode` makes, stores and mails or echoes a code, `checkCode`
  takes one try, `consumeCode` spends it), and `services/email.ts`: `sendEmail` (Resend, 10 s,
  typed `EmailError`), the code message (`codeMessage`), `canSend`, `canEcho` and `undeliverable`.
- `src/worker/services/google.ts`: Sign in with Google of section 3 (configuration, the flow
  cookie with the iPhone app's client and challenge and a link's account, the state's mark, the
  return path, PKCE and the consent URL, the code exchange, Google's keys and `verifyIdToken`, the
  new account's name), typed `GoogleError`; the routes are in `routes/auth.ts`.
- `src/worker/services/apple.ts`: Sign in with Apple of section 3 (Apple's endpoints, settable for
  tests; the key and the client secret; the code exchange, revoking and the owner's check;
  Apple's keys and `verifyAppleToken`; the iPhone app's credential, `checkAppCredential`; the new
  account's name; the web's flow cookie; the grants), typed `AppleError` and `appleApiError` for
  the JSON routes. The routes are in `routes/auth.ts` (with `appleAccount`, beside
  `googleAccount`, and `claimByEmail`, section 3, An unconfirmed email) and `routes/me.ts`.
- `src/worker/services/links.ts`: linking from 我的 (section 3): the pending links
  (`createPendingLink`, `readPendingLink`, `takePendingLink`, and `settleExpiredPendingLinks` for
  the daily job) and `linkProvider`, the link, which may move it off an empty account in one batch.
- `src/worker/services/summary.ts`: `refreshSummary(db, groupId)` reads members + entries, computes
  with `shared/summary.ts`, writes `UPDATE groups SET summary=? WHERE id=? AND version=?`.
- `src/worker/services/activity.ts`: builds activity rows (nets per member in group currency via
  `shared/balances.entryNet`), with `push_at` (`pushAtFor`, section 5) in the same INSERT, so the
  push intent commits or rolls back with the change.
- `src/worker/services/push.ts`: `runPushSender(env, now?)`, run every minute by the cron in
  production and by POST /api/push/run. It sends to two kinds of device through the same steps:
  browsers (Web Push, `push_subscriptions`) and iPhones with the app (APNs, `apns_devices`). One
  claim, one budget, the same words, prefs and device order serve both; only the send differs. A
  channel without its key (VAPID, or `APNS_AUTH_KEY`) has no devices in a run; with neither, the
  run only drops what is a day old. Who hears about what: a new expense reaches the members in
  its nets (payers and people with a share), a payment its sender and recipient, a join or claim
  everyone else, an add the added person, a new group or 1:1 ledger the other members, a Splitwise
  import everyone else (one summary), a friend invite accepted (`friend.join`) the link's owner
  (「Abbie 透過你的邀請連結加入」, then 「你們現在是朋友了」). Only active members whose account was
  linked when it happened (`members.claimed_at`), never anyone who wrote one of the rows, and then
  each person's prefs (`expenses` covers expenses and the import, `payments` payments, `joins`
  joins, adds, new groups and accepted friend invites). Edits, deletes and restores only merge with a create in the same run: created then
  deleted sends nothing (an undo), created then edited sends one "added" with the last values, and
  rows without a create send nothing.
- How a run goes: a group is due when its newest pending row is older than `PUSH_HOLD_SECONDS`
  (default 30, staging 0) or its oldest has waited 4 minutes. Groups nobody can hear (deleted, or no
  active member besides the one account that wrote all their rows has a device on a live session)
  are cleared without a claim, and due groups take turns by the account that wrote each one's
  oldest row. A claim (`UPDATE ... SET push_at = NULL ... RETURNING`) never sends a row twice. One
  notification per person per group per run (`services/pushText.ts`, in the person's language and
  with the feed's sentences: one item gets its sentence and, for money, the effect line; several get
  a summary), one message per device: a browser gets `{title, body, path, tag: 'g:<gid>'}`, an
  iPhone the APNs body of section 6. A person's browsers and iPhones are ranked together, the device
  whose session was used last first. At most `PUSH_MAX_PER_RUN` messages a run, browsers and iPhones
  together (default 12, at most 40; production sets 8): when a group does not fit, what fits goes
  now, every person's device in use before anyone's second, and the rest waits in `push_pending`
  (browsers) and `apns_pending` (iPhones). Later runs take kept messages from both tables together,
  rank first, browsers before iPhones within a rank, with half their budget while other groups are
  due (all of it when none is), so a big group's rest never holds up small groups for long. Web
  Push: 404 or 410 deletes the subscription. APNs: 410 (Unregistered), 400 BadDeviceToken or
  DeviceTokenNotForTopic deletes the iPhone. Other failures count, 5 in a row delete the device;
  an APNs answer that refuses the server's own request (403, its provider token or key; 429
  TooManyProviderTokenUpdates; any other 4xx: the request itself) changes no device, since every
  iPhone would get the same answer, and the log says what to check. Rows and kept messages a day
  old are dropped. Budgets: docs/WORKER.md.
- `src/worker/services/webpush.ts`: RFC 8291 encryption (aes128gcm) and RFC 8292 VAPID (ES256 JWT,
  reused per push service for about 12 hours) on WebCrypto alone, no dependency.
- `src/worker/services/apns.ts`: APNs with token-based authentication on WebCrypto alone: the
  `APNS_AUTH_KEY` secret (Apple's .p8, a PKCS #8 P-256 key in PEM) imported once per isolate, an
  ES256 provider token (`{alg: ES256, kid: APNS_KEY_ID}`, `{iss: APNS_TEAM_ID, iat}`) reused for 50
  minutes (Apple refuses one older than an hour, and one renewed more often than every 20
  minutes), one POST per iPhone to `https://api.push.apple.com/3/device/<token>`
  (`api.sandbox.push.apple.com` for `sandbox` tokens), 10 s timeout, no redirects. Workers reach
  APNs's HTTP/2 through `fetch`: proved from staging on 2026-10-29 (400 BadDeviceToken for a
  made-up token, docs/notes/push.md).
- `src/worker/services/receipt.ts` (the scan): the receipt prompt and JSON schema (and for two or
  three photos `RECEIPT_PHOTOS_PROMPT` and `RECEIPT_SCHEMA_PHOTOS`), one Workers AI call per scan,
  or one per photo (given up after 55 s; 85 s for one call with two or three photos), `imageSize`
  (the pixel size from a JPEG, PNG or WebP header), `receiptWorstCase(model, photos)` and
  `receiptMaxTokens(photos)`, `RECEIPT_JOINT_MODELS`, the Qwen guard's floor (`photosReadFloor`),
  `mergeReadings` (the answers of one call per photo as one), reading every answer shape the models
  give, and `normalizeReceipt` (pure):
  Western-calendar dates (令和, 平成 and 民國 years converted), known currency codes (signs mapped),
  amounts checked against the currency's decimals (a fraction of a yen is refused), subtotal, tax,
  tip, payment and change lines kept out of the items, discount lines settled, at most 50 items of
  60 characters, a total from the items only when no amount was refused, and `warnings` in the
  request's language. A line the name rules take out (tax, tip, total, payment, cash, change, points)
  whose name goes on with words of its own (カードケース, Visa Gift Card, Tax free bag, Tips & Tricks)
  goes back as an item where it was printed when only that makes the lines fit the printed total;
  with no printed total such a line stops the items' sum from standing in, and the scan says
  「沒讀到總額，請自己輸入金額」. English discount words at the end of a name count only as a word of
  their own, not right after a Latin letter (Beef Stroganoff is a dish; "Blu-ray Disc" still reads
  as a discount), so 100円OFF, 100元OFF and セールOFF stay discounts (review W6-correct-01). A
  keyword line is one whose words after the keyword are only rates, amounts, masks and words such
  as received, 金額 or 使用, taken off one after another, the longer keyword first: お預かり,
  お預り金額, お支払い金額, ポイント使用, Cash Received and Total Tax never go back in as purchases
  (review W6-correct-02). Review B3-01; the rules in detail are in docs/notes/receipts.md.
- `src/worker/services/recurring.ts`: `materializeDue(db, groupId | null, todayUTC)`: for each live
  entry with `repeat != 'none'` whose next occurrence (from `repeat_start`, `shared/dates`) is
  <= today, insert copies with deterministic ids (UUID-formatted SHA-256 of `series:date`,
  `INSERT OR IGNORE`), move the repeat flag to the newest copy, log `recurring.create`. Called on
  group GET and by the daily cron. Clients may never create an entry whose id has a copy's shape
  (`isCopyId`: a version-5 UUID with variant nibble 8, as `http.ts` uuidFrom makes them), since
  anyone who knows a series id could otherwise take its due ids first and stop another group's
  copies (review B2-07): `PUT` answers 400 `bad_request` and the import skips it as `invalid_id`.
  Client ids stay version-4 UUIDs. `DELETE ?keep=series` (只刪除這一筆) moves a deleted head's repeat to
  the newest live entry of the series before it (`handOverStmt`), only for a head that is a copy on
  its own date; without it the series stops, and 復原 brings it back (review B2-05); the answer's
  `seriesKept` says which happened (review W7-correct-01). 復原 of a head (`restorePlan`, Gino's
  call of 2026-11-21) leaves its series with at most one live entry that repeats. `seriesAtRestore`
  reads the live entries of the series that repeat, the entry a hand-over would pick now (the newest
  live entry before the head), and what happened after the head's delete row in the activity's
  order (created_at, then rowid): a copy made (`recurring.create`), an entry that repeats deleted,
  or a repeat changed (an `expense.update` whose changes list repeat). The pure `restoreRepeat`
  decides: takeBack when the only other entry that repeats is that pick with the head's repeat and
  schedule start and no copy was made since (`handBackStmt` clears its repeat ahead of the restore
  in the same batch: an exact undo, whose next date is the head's own); keep when nothing else
  repeats and nothing changed since; drop otherwise (the entry comes back without its repeat). The
  restore's UPDATE (`restoredRepeatSql`) also drops the repeat when another live entry of the series
  still repeats as the batch runs, so a change between the reads and the write never leaves two.
  The restored row keeps its id, its date's copy id, so `planSeries` never makes that date again.
  A head dated before its schedule's start
  (an older entry that took the repeat over after its date was moved earlier) counts its due dates
  from the start, not from its own date (`dueDates`): the start's occurrence exists already, so it
  is never made a second time (review W7-contract-01).
- `src/worker/services/fx.ts`: daily USD-based table fetched from the provider chosen in
  `docs/RESEARCH.md` (with a fallback provider), cached in `fx_cache`; cross rates computed as
  `rates[C] in base = usd[base] / usd[C]`.
- Writes that change a group run in one `db.batch([...])` (entry + activity +
  `UPDATE groups SET version = version + 1, updated_at = ? WHERE id = ? RETURNING version`), then
  `refreshSummary` runs guarded by that version.

## 8. Web app

### 8.1 Foundation (src/web/lib, written first; pages use these, do not re-implement)
- `config.ts`: `API_BASE` from `import.meta.env.VITE_API_BASE` (`same-origin` or `/` mean this
  page's origin, `''`); unset, `vite` dev builds call staging and production builds call `/api` on
  their own origin; `localStorage['evenly.api']` still wins (tests and dev). `AUTH_MODE`: `cookie`
  when `API_BASE` is `''` or has this page's origin, else `bearer` (section 3). `APP_URL`
  (location origin + base path).
- `api.ts`: `api<T>(method, path, body?, opts?)` (options include `timeoutMs` and `signal`), JSON,
  `ApiError` class (`status`, `code`, `message`, `details`), network failures throw `ApiError` with
  code `offline`, a body that breaks or stops coming included; the deadline starts again with each
  part of the body, so a slow but moving answer is read to the end and a stalled one fails (review
  B9-05). Cookie mode: `credentials: 'same-origin'` and `X-Evenly-User` on calls made for
  this tab's account; a Bearer token only while one is not yet backed by the cookie (a new
  sign-in's until a cookie-only request confirms it, a saved token until it is put back into the
  cookie); a marker that no longer names this tab's account stops the call before it is sent (401
  `session_changed`). `authMode()` turns to `bearer` for good where the browser keeps no cookies.
  Bearer mode: the token from `localStorage['evenly.token']`. `anonymous` calls send neither (and a
  401 does not sign out); `ignore401` is for logout. A 401 `session_changed` reloads the tab,
  another 401 while signed in signs it out, both only for the credential the request was sent with.
- `store.ts`: global state (`useStore(selector)`) and `actions` (all server calls go through
  actions; optimistic updates and the outbox live here). Offline-capable actions: upsert, delete,
  restore expense, add comment. Others need a connection and throw `offline`. `State.token` is the
  session key: the token in Bearer mode, an opaque `cookie:<userId>:<n>` in cookie mode, so every
  "signed in?" and "still the same session?" check keeps its meaning.
- `push.ts`: Web Push on this device (section 8.6). `pwa.ts`: service worker registration, the
  update toast, the worker's messages (a notification tap, `swVersion()`), Home Screen helpers.
- `idb.ts`: tiny IndexedDB key-value wrapper used by the store.
- `avatars.ts`: profile photos for `Avatar` and the account button (`useAvatarPhoto(userId,
  version)`). Cookie mode: an `<img>` loads `<API base>/api/users/<id>/avatar?v=<version>` with the
  cookie, and the browser keeps it a year. Bearer mode: an `<img>` cannot send the token, so the
  photo is fetched with it and shown from an object URL. A photo that does not load shows the
  initial in the same size and outline, and is not asked for again until the browser is back
  online. `photo.ts`: decoding a picked photo with its orientation and encoding a canvas as JPEG,
  for the receipt scan, the receipt photo kept with an expense (`receiptPhoto`: longest side at
  most 1600 px, JPEG 0.7, then 0.55 and 0.4 and smaller sizes until it fits 600,000 bytes) and the
  profile photo. `receipts.ts`: a receipt photo's address and `useReceiptImage`, loaded like a
  profile photo (an `<img>` with the cookie, or fetched with the token in Bearer mode).
- `router.ts`: hash router: `useRoute()`, `navigate(path, {replace})`, `back(fallback)`, `href(path)`.
  `back()` goes back when the current history entry records an in-app page behind it
  (`history.state.evenlyDepth`, set by `navigate()`, by the hashchange of a plain link and at load),
  so it holds after the browser's own back and forward buttons and after a reload (review B9-06).
  `parseHash` leaves a broken % escape as typed instead of throwing (B9-10).
- `ids.ts`: `newUuid()` for ids made on the device: `crypto.randomUUID`, or a version-4 UUID from
  `getRandomValues` where that is missing (Safari 15.0 to 15.3; review B9-12).
- `i18n.ts`: `useT()` returns `{t, locale, money, date, relative}`; `t('中文', 'English', params?)`
  with `{name}` placeholders. zh-TW is the default for Chinese browsers, else English; the choice
  is stored on the account and in localStorage. Money and date formatting live here too (`money`
  wraps `shared/money.formatMoney`).

### 8.2 Routes
| Hash | Page |
|---|---|
| `#/` | Home (signed in) or Welcome |
| `#/welcome`, `#/login`, `#/link`, `#/link/:code`, `#/reset/:token` | Auth |
| `#/groups` | Groups list (active first; settled and archived collapsible) |
| `#/new-group` | Create group |
| `#/g/:gid` (+ `/balances`, `/stats`, `/settings`) | Group page with tabs |
| `#/g/:gid/add`, `#/g/:gid/e/:eid/edit` | Expense editor (full-screen sheet) |
| `#/g/:gid/e/:eid` | Expense detail (breakdown, comments, history) |
| `#/g/:gid/settle?from=&to=&amount=` | Settle up |
| `#/friends`, `#/f/:key` | Friends and friend detail |
| `#/add-friend` | Add friend |
| `#/invite-friends` | 邀請朋友: my friend invite link (in the shell, under 朋友) |
| `#/activity` | Activity feed |
| `#/account` | 我的 (Me): the account and settings |
| `#/admin` | Owner tools |
| `#/join/:code`, `#/claim/:token` | Join flows |
| `#/i/:code` | A friend invite (full screen, works signed out; `https://<site>/i/<code>` lands here) |

### 8.3 Screens (behavior)
- **Home**: totals per currency (別人欠你 / 你欠別人, approximate total in my home currency from
  `/api/fx`), friends with non-zero balances (欠你 / 你欠), groups with my status (你可以拿回 /
  你要付 / 已結清), the protect-your-account card for accounts without a confirmed email
  (保護你的帳號 with 加上 Email, or 確認你的 Email for one typed before codes; it opens 我的 and goes
  once the email is confirmed), the offer to turn on notifications (section 8.6), Add to Home
  Screen hint on iOS Safari (once, dismissible). Primary action: 新增費用 (asks which group, or
  which friend with a 1:1 ledger, first: AddExpenseChooser lists my groups that are not archived
  and the friends I have a 1:1 ledger with, never a friend with none, since a name-only call would
  make a placeholder ledger the friend never sees; review B8-01). Groups I archived are not in its 群組 section (nor in the desktop sidebar's recent
  groups or the 新增費用 group pickers), but their money is in the totals; when every group is
  archived, the section says so and links to 群組.
- **Groups** (群組, `features/groups/GroupsPage.tsx`, lists from `groupLists.ts`): groups with
  something to settle or recent first, then 已結清的群組 (folded), then 「已封存（N）」 (folded, at
  the bottom): each archived group's row with its balance and a 取消封存 button under it, and a
  line saying their money still counts and that a group comes back when someone else adds an
  entry. 取消封存 needs a connection.
- **Welcome** (開始使用): 你的名字 and Email, 寄驗證碼, then the code step: one field for the 6
  digits (number pad, `autocomplete="one-time-code"`), checked as soon as all 6 are in, 重新寄送
  after 60 s, 換一個 Email. A new email makes the account; one with an account signs in to it
  (toast 歡迎回來，{name}). Then the app starts as before: the page remembered before the sign-in
  gate opens (`goToReturn`), and the Home Screen app's `?install=` code still signs in on top of
  this page. No name-only start. Where Apple and Google can work (section 3), 使用 Apple 登入,
  使用 Google 帳戶登入 under it, and a small 或 top the card; they come back to the remembered page,
  so a pending invite or claim goes on.
- **Language** (Gino, 2026-12-04): a first visit opens in the language chosen before on this
  browser (`evenly.locale`), else in the first of the browser's languages, in its own order, that is
  Chinese or English (English with Chinese further down opens in English; neither listed, English;
  `i18n.pickLocale`). 中文 / English (`LangSwitch`, each named in itself; 中文 / EN in a page header) sits at the top right of
  開始使用 (on the sky picture) and of 登入, 加入群組 and a friend's invite page (in the header's
  actions, before the ✕ a signed-in person has there; `PageLangSwitch`; also a claim link's page), the pages a shared link
  opens before anyone can read them, and is the first card of 我的 under the identity slip (and the
  yolk add-email card when there is one). A signed-in person's choice saves to the account (PATCH
  /api/me, `changeLocale`), so every device and the emails follow it; with nobody signed in, only
  this browser keeps it.
- **Login** (登入): 使用 Apple 登入, 使用 Google 帳戶登入 and 或 where they can work (an Apple or
  Google sign-in that came back here says why above them), Email and 寄驗證碼, then the code step (an email without an account asks for a
  name there and makes one); 用密碼登入 shows the email and password form, whose 忘記密碼？用驗證碼登入
  goes back to the code with the email kept; 用其他裝置的登入碼 (LinkPage) stays.
- **Group page**: header (emoji, name, member avatars, currency, my status). Tabs:
  費用 (search box; month sections; rows show date, category icon, description, who paid what,
  my effect: 你借出 / 你借入 / 沒有參與 / payments as 「A 付給 B」; a refund has a 退款 tag before its
  title, 「Gino 收到退款 ¥30,000」 under it and 你可以拿回 / 你要還 on the right; converted entries
  show the original amount and ≈ group-currency amount; pending-sync and failed states; recurring
  icon; comment count), 結算 (each member's net, the settle-up plan with 記錄還款 buttons and the
  receiver's payment info, simplify toggle with a one-line explanation, 分享結算 text via the Web
  Share API or clipboard, e.g. for LINE, and 分享結算圖卡 beside it: 結算圖卡, below), 統計 (total spent, per person paid vs share, by category,
  by day for trips; refunds come off the total, their category, day and month, and the note says
  how many refunds are in it), 設定 (name, emoji, color, type, currency, simplify, notes, members, invite link
  with QR and share, claim links, 預設分法 (a row with the default in words, 「比例：你 60%、Abbie
  40%」 over 「新增的人付款」, or 沒有設定; it opens the split sheet with 平均 / 比例 / 份數, no amount,
  and 誰付款 (新增的人, or a member), whose 儲存 sets it; 清除 beside the row, with 復原 in the toast; a
  note under it when someone is new or it no longer adds up), export CSV (類型 says 退款 for a
  refund, whose two amounts are negative, as a Splitwise export writes money coming back), import
  Splitwise CSV (a row with a negative Cost that one person got back becomes a refund of the whole
  Cost; with several people getting money back it is unclear who got how much, so it is rebuilt from
  the balances as an expense with the same effect, as before; the preview counts refunds), 你的列表 > 封存群組 / 取消封存
  (not for 1:1 ledgers; an unsettled group asks first: 「確定要封存嗎？」 「你在這個群組還有 ¥22,500
  沒結清（你欠）。封存只會把它從你的總覽和群組列表收起來，…」; a settled one goes at once with 復原
  in the toast), leave, delete (admins; it asks first, then wants the group's name typed; while
  anyone's balance is not 0 or the plan still has a payment, the question starts with what is not
  settled, naming the plan's largest payment:
  「這個群組還有沒結清的帳：Abbie 還要付你 NT$1,200。刪除後，大家都看不到這些帳，也沒辦法在這裡結清。」,
  with 「，最大的一筆：」 / ". The largest: " when the plan has more than one; both apps,
  `unsettledDeleteWarning` and the iPhone app's `GroupsDeleteWarning`, review B2-04)).
  Since 2026-11-07 (review B6a and B6b): 結算's line for each member lists refunds apart (收到退款 {a}
  / "got back {a} in refunds", 分到退款 {a} / "refund share {a}") and received payments as 收到還款
  {a} / "received {a} in payments", never 「付了 -¥30,000」. 統計's category percents are of the
  categories shown, with a footnote for categories whose refunds exceed their spending, and no card
  when none is above zero; a trip over 62 days labels each column with its date and averages over
  the days with spending. 費用's search matches every word as text, or, for a word that reads as an
  amount, the amount ('Day 3' and 'iPhone 15' find their entries). When the query has a word that is
  text and some entries' text holds the whole query, only those show: 'Day 3' in a trip of Day 1,
  Day 2 and Day 3 entries finds only Day 3 (review G10-correct-02). Chinese, Japanese or Korean text
  typed right before digits counts as two words ('晚餐1300' is 晚餐 and 1300; review G10-correct-03),
  NT counts as a currency mark like NT$ ('NT1300'), and the rand's R counts only as a word of its own
  ('R2' is text). The search, 顯示已刪除 and the loaded pages belong to the group, not to the page.
  設定 in detail: a name or whiteboard box that was not typed in saves nothing on blur, and one that
  was saves only what was typed since the box last matched the server; a whiteboard save that
  replaces another member's newer text says 「白板剛被別人改過，已換成你寫的內容」 / "Someone else just
  changed the whiteboard. It now has what you wrote" with 復原 (both apps; the iPhone app also says
  「已復原白板」 / "Whiteboard restored" after 復原 in its sheet). That 復原 puts their text back only
  while the whiteboard still has what the save wrote (compared trimmed, as the server keeps it).
  Once it has changed again since (a newer save on this device, or another member's edit that a
  refresh brought), 復原 writes nothing and says 「白板之後又改過了，所以沒有復原」 / "The whiteboard
  changed again since, so nothing was undone", so their older text never goes over the newer one
  (both apps, `notesMoved`, review G2-correct-01). Offline, name, cover and type are
  disabled and the whiteboard is read-only; whiteboard text that did not save is kept in memory for
  the group and sent again when its 設定 is open online (the hint says
  「還沒存到，連上網路後回到這一頁就會儲存」 / "Not saved yet. It saves when you are back online on this
  page"). Closing the page, or the session ending (sign-out, deleting the account, a 401), loses it
  (reviews G10-contract-01, G10-correct-05). Leaving the box back at the text it was typed over
  drops that text, and the box shows the server's text (review G10-correct-01). 類型, emoji and
  color are written about 600 ms
  after picking stops (`deferredSetting.ts`, `SETTLE_MS`), not on every arrow key; 結算's 最少筆數 /
  兩兩結清 likewise, and choosing 集中還給… in time writes nothing. A pick waiting behind a write when
  the page goes is compared with what that write set, so going back to the group's earlier setting
  is still written (review G10-correct-04). 成員's add box is never disabled while adding, so the
  iPhone keyboard stays up (DESIGN 9.5). A 1:1 ledger's 設定 has no 類型, invite
  link, add-by-name or 封存; a member's sheet there has no 管理員 or 從群組移除 (rename, color, 專屬連結
  and 幫他重新登入 stay), as on the iPhone app, and its 只解除帳號連結 says they can claim it again
  with a personal link (not 「或邀請連結」, review W3-correct-04). 從 Splitwise 匯入 in a 1:1 ledger
  with both people in it adds nobody by name: each column is one of the two (「每一欄要對到你們哪一
  位？」), the one column nobody matched goes to the one of us nobody matched, and more columns than
  that say 「兩人帳本只有你們兩個人。請把每一欄都對到你們其中一位。」 instead of the 50-person line
  (review W3-contract-02). Leaving one has its own words: with a friend who has an
  account, 「離開後，你就看不到這本兩人帳本了…」; with a friend added by name, or one who has left,
  nobody can open it again, plus 刪除群組 for admins. Leaving or deleting one goes back to 朋友, and its
  status card never says 「群組裡只有你，」 with 邀請朋友加入 (reviews C3-02 and B6a-15).
  Import Splitwise CSV in detail: exports in other languages are read by position, a total row
  known by its blank Category and Cost; payments are known as Payment, Zahlung or Pago, and other
  languages get a note suggesting an English export; a file that is not UTF-8 is refused
  (「這個檔案不是 UTF-8 編碼…」, since a Big5 copy would add its garbled names as new members);
  entries the group already has are not sent again; the preview warns when the group would pass
  5,000 live entries or 20,000 rows; the done screen has lines for the entries not imported (full,
  refused, already there), counted from each `skipped` code the Worker sends (`exists`,
  `limit_reached`, the rest refused; review B6b-02), or from the counts when an older Worker sends
  none; the group and /api/me load once, after the last batch (also after one that failed), not
  after every batch (review B6b-04); the prefilled exchange rates say their date (「已先填好
  2026年11月7日的匯率，可以改。」), and rates saved earlier, while the connection is unstable, add
  「（網路不穩，這是之前存下的匯率，請確認）」 (no longer 「已先填好今天的匯率」 for an old cached day).
- **Expense editor**: big amount input (calculator expressions allowed, shows the result), currency
  chip (group currency first, then recent, then all with search), description with automatic
  category (`detectCategory`) unless picked by hand, payer chip (default me; or one member; or
  多人付款 with amounts), split chip (default 平均分給全部 N 人) opening the split editor with
  methods 平均 / 金額 / 比例 / 份數 / 加減 / 品項 (live per-person preview, clear remaining or over
  messages), quick presets in 2-person groups that say who owes whom with the other person's name
  as the group shows it, the friend's in a 1:1 ledger (「Abbie 欠我一半」 / "Abbie owes me half",
  「Abbie 欠我全部」 / "Abbie owes me all of it": I paid; 「我欠 Abbie 一半」 / "I owe Abbie half",
  「我欠 Abbie 全部」 / "I owe Abbie all of it": they paid; Gino, 2026-10-31). A name wider than 13
  units in Chinese or 10 in English (a code point counts 2 at U+1100 to U+115F, U+2190 to U+2BFF
  or U+2E80 and up, else 1; so 6 Chinese characters or 13 letters, and 5 or 10 in English) would
  not fit the chip on one line at 320 px, so all four say 對方 / They instead: 「對方欠我一半」 /
  "They owe me half", 「我欠對方全部」 / "I owe them all of it". A refund's chips, in the same
  order and with the same fallback, say the debt it leaves, since its payer is who got the money
  back (Gino, 2026-10-31 09:39 PT): 「我欠 Abbie 一半」 (I got it, split equally), 「我欠 Abbie
  全部」 (I got it, all theirs), 「Abbie 欠我一半」 (they got it, split equally), 「Abbie 欠我全部」
  (they got it, all mine),
  date (今天 / 昨天 / pick), exchange-rate row when the currency differs from the group's (auto
  from `/api/fx` for that date, editable, shows the converted total), notes, repeat. Save works
  offline (outbox). After save: toast with 復原 (undo = delete). Editing an existing entry
  prefills everything. When adding an expense, 掃描 in the header fills the form from the receipt
  photos, all of them read together (section 8.7). 附收據 (after 備註 and 重複) keeps up to three
  receipt photos with the entry: a small thumbnail with × once one is attached, the count instead
  of × for two or three (a scan's photos stay attached the same way); a tap opens the 收據照片
  sheet (the photos as tiles with ×, ＋ 加一張, and while adding the scan button); editing starts
  from the entry's photos. In a group with a default split (section 4), a new
  expense starts from it and from its payer; while the split is still that one, a note says who
  is not in it (「新成員不在預設分法裡：Lily」) or why it was not used (「預設分法的比例加起來不是
  100%（有人離開了），這筆先平均分」). The split sheet ends with 「設為這個群組的預設分法」 (a checkbox
  on a sky card, `split-set-default`): ticked, 完成 also saves the split as the group's default
  (keeping its default payer), with a toast; checked and disabled when the split already is the
  default; disabled with a reason for 金額 / 加減 / 品項, a split that does not add up, and offline.
  Refunds (section 2): 費用 / 退款 in the header where the title was (`editor-kind`; payments keep
  their title); a refund reads 「退款給 [你]，[平均分給 4 人]」 / "Refunded to [you], [split
  equally, 4 people]" (the payer sheet becomes 誰收到退款, 多人收到), my effect 你可以拿回 / 你要還, the
  2-person presets worded as the debt the refund leaves (「我欠 Abbie 一半」 / 「我欠 Abbie 全部」 /
  「Abbie 欠我一半」 / 「Abbie 欠我全部」, I got it first, as above), and no 重複 and
  no 掃描. `#/g/:gid/add?refundOf=<eid>` (記一筆退款) opens a refund of that expense: its split and
  values, its payers as who got the money back (with their amounts), the full amount in its
  currency, its category, 「退款：<description>」, and refundOf; an expense that is not there starts a
  plain refund.
  Leaving the editor with unsaved changes keeps the form in sessionStorage for 30 minutes, with the
  group currency of its rates and, for an edit, the entry as the form opened. Opening the same form
  again brings it back with 「已恢復上次沒儲存的內容」 / "Brought back what you had not saved" and 清除
  (the iPhone app keeps its form the same way since 2026-11-07, with the same words). A brought-back
  edit is merged against the copy it was typed over, not the entry as it is by then (review B5-03).
  If the group currency changed meanwhile, the form is corrected as when it changes with the form
  open (typed rates dropped, 「群組幣別改成 {c} 了，請再確認一次匯率」). 清除 starts again from the entry
  as it is. Only the account that typed the form gets it back. It goes when the session in the tab
  ends (signing out, deleting the account, the server ending the session, or a new sign-in), and
  when a page starts as another account or signed out (a reload into another sign-in). An editor
  that closes with the session keeps nothing (review I1-correct-01, as on the iPhone).
  Money and rates (2026-11-07): picking a currency with fewer decimals rewrites typed money to it
  (12.50 picked as TWD shows and saves NT$13); expressions stay as typed (B5-08). Until something is
  typed again, every pick starts from the money as typed, as on the iPhone (which never rewrites
  typed money): a currency with the same or more decimals than the one it was typed in gives that
  text back, and one with fewer shows what it reads as there. US$12.50 with 4.25 / 8.25 taken to TWD
  shows NT$13, then picked as EUR or USD is 12.50 again and saves €12.50 or US$12.50; a pasted 12.345
  taken to JPY and back is 12.345, not 12,345 (editorLogic.pickCurrency, reviews W1-correct-02,
  G8-correct-01). 多人付款 amounts and
  金額 shares are rewritten on blur to what they count as when the currency has fewer decimals, so
  the amounts on the page add up (A4-10, as on the iPhone). 改匯率 shows the rate in use in the input;
  it becomes a typed rate (kept and carried forward for the group) only once it is changed, and 儲存
  with the field untouched saves the automatic or saved rate at full precision (B5-07). While the rate
  for the entry date is still loading, 儲存 says 「正在取得匯率，請稍等一下。」 / "Getting the exchange
  rate. One moment." (no shake, nothing focused; B5-11). With a mouse, clicking into an edited entry's
  amount no longer marks the form changed (B5-09). Pasted amounts are read by `parseAmount`: dots
  with no comma are thousands separators when the first group has 1 to 3 digits without a leading
  zero, every later group has 3 and there are two or more dots or the currency has no decimals
  ('Rp 25.000' is Rp25,000; '12.345' stays 12.345 in USD), and a dash between two numbers (U+2010 to
  U+2015, U+FE58, U+FE63), with only spaces, letters or currency signs beside it, is a minus sign
  (NT$1,200, a dash, NT$300 is 900; a pasted range such as $30, a dash, $50 comes out below zero and
  is refused), while a dash anywhere else is still dropped (review A3-01, A3-05, I8-correct-01; the
  same rules on both apps). A tilde between two numbers (~, U+02DC, U+2053, U+223C, U+301C, U+FF5E),
  with only spaces, letters or currency signs beside it, makes a range such as 1,200~1,500
  (`isRange`, the iPhone app's `Money.isRange`; Gino's call of 2026-11-21): `parseAmount` reads it
  as no amount, never as 12001500, and the amount box, a payer's amount, a 金額 split box, the web
  app's paste chip and 記錄還款's amount say 「金額只能填一個數字，不能填範圍。」 / "Enter one amount, not a range." (`amountRangeText`,
  `EditorText.amountRange`).
- **Expense detail**: amount, description, category, date, who added and when, the receipt photos
  (one: a thumbnail in its own shape with 移除收據; two or three: numbered tiles; a tap opens the
  viewer, one photo per page, where one is removed), payers, each member's
  share, conversion details, notes, repeat, comments (add, delete own), history (activity entries
  for this expense), 編輯 / 刪除 (with undo) / 復原 for deleted ones. An expense has 記一筆退款 and,
  when it has refunds, a 退款（N 筆） section linking each; a refund has the 退款 tag, 退款金額, 收到退款的人,
  and a 退的是 row linking to its expense (or saying it is gone). Comments and history that could not
  load are tried again when the connection returns and when the entry's own outbox items move on.
  Online, a failed load says 「現在無法載入留言。」 / "Comments cannot load right now." or
  「現在無法載入紀錄。」 / "The history cannot load right now.", with 再試一次 (`comments-retry`,
  `history-retry`), never 還沒有留言 (review B5-05). A comment discarded after it failed leaves the page
  (B5-14). 編輯 goes through the router, so back works as for any page (B5-10).
  刪除 asks first. Since 2026-11-07 (review B2-05, Gino's call), the newest copy of a repeating
  entry (the only one that carries the repeat), when a live entry of its series dated before it is
  there to take the repeat over (`editorLogic.offersKeepSeries`, the iPhone app's
  `EditorLogic.offersKeepSeries`), asks with two destructive choices and 取消:
  「只刪除這一筆」 / "Delete only this one" (`DELETE ?keep=series`, the series goes on without this
  date) and 「刪除並停止重複」 / "Delete and stop repeating" (a plain DELETE), under the title the line
  「這筆會每月自動新增。只刪除這一筆的話，之後還會照樣新增。」 / "This one is added again every
  month. If you delete only this one, the next ones are still added." (每週 / every week, 每兩週 /
  every 2 weeks, 每年 / every year; `keepSeriesHint`). The web shows it as a choice dialog
  (`choiceDialog`, `dialog-choice-this`, `dialog-choice-stop`), the iPhone app as its confirmation
  dialog. Every other entry keeps the single confirmation, which for a repeating one with nothing
  before it (the series' first entry, or every earlier one deleted) still says
  「這筆設了重複。刪除以後，就不會再自動新增下一筆。…」. When 只刪除這一筆's answer has
  `seriesKept: false` (a head whose date was moved, or a view older than the server's), a toast says
  「已刪除。沒有前一筆可以接手，所以重複也停止了。」 / "Deleted. No earlier entry could take over, so
  the repeat stopped too." once, with 復原: on the web the tab that sent the delete, after the
  page's 已刪除「…」, unless the entry's 復原 is queued already (store.ts `noteSeriesStopped`); on
  the iPhone in place of 已刪除「…」. 復原 later, from the entry's own page, brings the repeat back
  only as an exact undo (section 6, restore): when the entry that took over or the series changed
  since, the entry comes back without 重複, and the series goes on from the entry that repeats now.
  Both apps show the answer, then the group as read again; nothing more is said.
- **結算圖卡** (since 2026-10-26, `features/groups/settleCard.ts`, `settleCardDraw.ts`,
  `SettleCardSheet.tsx`): one picture of where a group stands, made on the device only (no server
  call; only what every member can already see), the same card the iPhone app makes. 1080 x 1350
  PNG drawn on a canvas once the app's fonts are loaded for exactly its text (`document.fonts.load`
  for Huninn and M PLUS Rounded 1c 800, then `document.fonts.ready`; after 10 s it is drawn
  anyway). On it: the group's emoji tile and name and the days its expenses and refunds span
  (payments do not stretch it), the total spent (expenses less refunds), each person's 付了 / 分到
  by name (never 你, never photos: initials in their colors), the top 3 categories, and the plan 結算
  shows (or 大家都結清了！), with the mascot on the summary card and 「吉諾分帳所 split.ginochang.com」 on
  the grass. More than 8 people show 7 and 「還有 N 人」 (their amounts added up); more than 6
  payments show 5 and 「還有 N 筆」. In the app's language. The sheet (結算圖卡) shows the PNG; 分享
  hands the file to the share sheet where `navigator.canShare({files})` allows it, with 下載 beside
  it; elsewhere 下載圖片 saves it (「<group> 結算圖卡.png」).
- **Settle up**: from and to pickers (default from the plan), amount (default the plan amount),
  currency (group currency default), date, note, the receiver's payInfo, and buttons that open
  Venmo (`https://venmo.com/<user>?txn=pay&amount=<x>`) or PayPal.me
  (`https://paypal.me/<user>/<x><CUR>`) when set. PayPal.me gets an amount only in the currencies
  PayPal moves (`PAYPAL_CURRENCIES` in SettleUpPage.tsx, PayPal's 24 as of November 2026, the same
  list as the iPhone app's), else the link has none. Venmo gets an amount only in USD; outside USD,
  while the amount follows the plan, the card offers 改用 USD, which switches the currency and
  converts the amount. An untouched amount empties while another currency has no rate yet, so
  neither it nor the links carry the old currency's number (reviews A7-01, A7-05, A7-06). Offline
  with no copy of the group on the device, the page says 「這台裝置上還沒有這個群組的資料，連線後才
  能記錄還款。」 with 再試一次 (no offline form for such a group; B8-08). A receiver the server holds
  back (`detailsHidden`, section 4, Payment details and photos) gets 「Abbie 打開這個群組以後，這裡才會
  顯示收款方式。」 / "Abbie's payment details show here once Abbie opens this group." on the card in
  place of 「Abbie 還沒有設定收款方式。」, with no Venmo or PayPal.me button; 結算's payment card says
  the same where the receiver's details would be (`groupMath.ts` `hiddenDetailsNote`, zhJoin
  spacing: 「佳穎打開…」).
- **Friends**: list with totals; friend page as in section 4. 邀請朋友 sits next to 新增朋友 in
  the band, under the list, and in the empty state (there as the primary button); 我的 has a row
  for it too. A friend the server holds back (FriendDTO `detailsHidden`) gets, under 「Abbie 的收款方式」,
  「Abbie 打開你們共同的群組以後，這裡才會顯示收款方式。」 / "Abbie's payment details show here once
  Abbie opens a group you share." (`hiddenFriendNote`).
- **邀請朋友** (`#/invite-friends`, `features/invite/InviteFriendsPage.tsx`): my link from
  `GET /api/me/invite` in the app's language, as the group invite's boarding pass with its QR code
  to scan across the table and the link under it; the three messages as chips (日常, 旅行, 室友)
  over a text box that starts with the chosen one's words (the last pick is remembered on the
  device, `localStorage['evenly.inviteTemplate']`; edits are not, and a chip replaces them); 分享
  (the share sheet on phones: the text, then the link on its own line, `shareMessage`), 複製文案
  (the same to the clipboard), 複製連結; and 重設連結 behind a confirmation that the old link and
  QR code stop working at once (friends already made stay). Nothing focuses the text box from
  script; the app-wide focus release covers it (DESIGN.md 9.5).
- **Friend invite** (`#/i/:code`, `features/invite/InvitePage.tsx`): the inviter's face and
  「<name> 邀請你一起分帳」 on a sky card. Signed out: 加為朋友 opens 用 Email 加入 (the address, the
  code, and a name when the address has no account), and 使用 Apple 登入, 使用 Google 帳戶登入 and 已有帳號？登入 go
  and come back here; any sign-in started here accepts as soon as it is back (a mark in
  `sessionStorage` for that code, 30 minutes), since opening the link and signing in is the yes.
  Signed in: one 加為朋友, then the 1:1 ledger opens with 「你和 Gino 現在是朋友了」. Already friends:
  「你和 Gino 已經是朋友了」 and 打開你們的帳本. My own link: 「這是你自己的邀請連結」 with 邀請朋友. A code
  that does not work: 「這個邀請連結已經失效」 and how to get a new one. The 群組 page's 用邀請連結加入
  takes a pasted friend invite link of either form (`/i/<code>` or `#/i/<code>`) too, and opens it.
- **Activity**: newest first, unread marked once this visit's load of the newest items has
  answered; only then is the feed marked seen (a load that fails, offline or a 5xx, leaves the badge
  and the markers for the next visit, and while it reloads the previous visit's rows are not marked
  new; reviews B8-04, B8-06). Each item says who did what and my effect ("你借出 ¥10,500"), tap
  opens the expense or group; loads more on scroll. A 1:1 ledger's rows say whose ledger it is
  (「和 Abbie 的兩人帳本」 / "Ledger with Abbie") with the friend's avatar (B8-09). System rows (userId
  and memberId both null, `actorName` ''): a recurring copy reads 重複的「X」自動新增了一筆 / Repeating
  "X" was added automatically, the admin role handed on reads 「X 成為管理員」 or
  「你成為管理員」 / "X is now an admin" or "You are now an admin", and any other such row names 系統 /
  The app; a Splitwise import names the importer (「Gino 匯入了 12 筆費用」 / "Gino imported 12
  entries"); a deleted 1:1 ledger reads 刪除了這個兩人帳本 / "deleted this friend ledger".
- **我的 (Me)** (English "Me" since 2026-11-07, review C1-01; the page was called Account): Add to Home Screen (iPhone) and right under it 通知 (section 8.6), name, profile
  photo (頭像照片: 上傳照片, then 換照片 and 移除照片; a hidden `<input type="file"
  accept="image/*">`; the picked photo is center-cropped to a square and drawn at 256 x 256 in a
  canvas, JPEG 0.85, and saved at once rather than with 儲存; then the dashboard and the groups
  kept on the device update, so every avatar shows it), color,
  language (中文 / English), home currency, payment info (Venmo, PayPal.me, free text), sign-in
  (an account without a confirmed email gets the yolk card at the top: 加上 Email, or 確認你的
  Email prefilled, an email then its code; none for an account with Apple or Google linked and no
  email; with
  a confirmed email, 登入方式 shows it with 更換 Email, an email then its code, warning first when
  a password would go, a line for a Hide My Email address, Apple and Google each 已連結, 連結 or
  未連結 (no unlink yet, section 3, Linking from 我的; a link that comes back asks
  「把 Google 帳戶 {email} 連結到這個帳號？」 first, 連結 or 取消), and an optional
  password, set or changed with the current one), devices (sessions list with revoke;
  "在其他裝置登入" shows the link code and QR; its one screen-reader status line says
  「已產生登入碼，{time} 前有效，只能用一次」, the clock time it stops working, which stays true
  however late it is read, review W4-a11y-text-02), export my data (JSON download), sign out (in cookie
  mode it needs a connection and says so offline, section 3; it warns when the account has no
  email), delete account, about. Since 2026-11-07: a wrong password at 刪除帳號 gives the way out
  (「密碼不對。忘記密碼的話，可以寫信到 gino@ginochang.com 申請刪除帳號…」, section 3, Password); signing out
  a device that had already ended (404) says so and drops the row; the profile form follows changes
  from the server field by field, never writing back a field another device changed; 更換 Email opens
  on the address step again after a change (B7-04). Switching accounts with a code warns that a
  no-email account can never come back only when it has no Apple or Google linked either (B7-05).
- The signed-out dialog (App.tsx, after a 401 with unsent changes): for an account with no email
  but with Apple or Google linked, it says to use 使用 Apple 登入 or 使用 Google 帳戶登入, and 重新登入
  opens 登入 (review B9-08), only where 登入 shows that button in this browser (cookie mode, not an
  app's web view, the site offering it, as last known: SignInButtons providersHere, no request).
  Elsewhere (LINE's browser, a browser that keeps no cookies) it says to make a code on another
  signed-in device and opens the code page, which works in place, where the kept changes are
  (signInNotices.ts signedOutWayBack, review W2-text-03). The code step checks again a code typed
  while the last check was slow (A2-03, emailCode.ts afterWrongCode).
- **Join / Claim**: as in section 4 (signed out, 用 Email 加入 comes first); after joining, open the
  group.

### 8.4 Offline and sync
- On start, render immediately from IndexedDB (me, groups, outbox), then refresh from the server.
- Outbox items (upsert, delete, restore, comment, photo) are applied optimistically to the cached group,
  flushed in order when online (on `online`, on focus, every 15 s while pending), retried with
  backoff on network errors or 5xx or 429, marked failed on other 4xx (row shows 同步失敗 with
  重試 / 放棄, in the words for the answer's details: a failed item keeps the plain values the words
  read, never a whole entry, so a new entry past the limit says 「一個群組最多記 5,000 筆。」, review
  W7-contract-05). An answer whose body breaks or stops coming counts as no connection and is retried
  (review B9-05).
- Coalescing (review B9-01): a newer save replaces the entry's queued save (the entry's last item,
  not being sent from this tab, not failed) only when the newer save has no base (it writes the
  whole entry) or the queued one is a new entry (neither base nor baseVersion). An edit goes after a
  queued edit: that edit may have landed with its answer lost, or be going up from another tab, and
  a retry of one that landed writes nothing (its opId, below). So two offline edits make two PUTs and
  two history lines. An edit's 復原 has a base (undoOfEdit), so it goes after its edit too.
- Every try of a save carries the item's id as `opId` (the PUT row, section 6). A retry of a save
  that went in while its answer was lost (the 20 s timeout, a dropped connection) is answered as
  done (200, nothing written), clash or not. It is no 409 against itself (review W2-correct-01), and
  no write over a change someone made since: a new entry's whole body, or an edit's parts over a
  part someone set back to the copy it was made from (review G9-contract-01). So a save the server
  refused for good (a 4xx) wrote nothing. That includes a first try that changed nothing because
  someone had made the same change first: it keeps no history row, so its retry is refused like a
  save that never landed if that part changed again since (review G13-correct-02). The entry's next
  save, made from a form that showed it, goes with the refused save's base and baseVersion (the
  base marked with that save's rateBase), both when it was queued behind it (the drain) and when it
  is made after the failure (the enqueue, unless a queued save of the entry goes first). A Worker
  from before the opId check (a rollback) can still refuse such a retry; the device cannot tell a
  lost answer from a try that never reached the server, and the clash then shows instead of being
  settled without a word.
- A 409 `conflict` with `details.code` `currency_changed` (the group currency changed twice under
  the save, nothing written) waits out its backoff and goes again, as the Worker says it may,
  instead of failing for good with words that say to discard it (review W2-correct-02).
- A failed save, delete or restore of an entry that the device's copy of the group lacks (a new
  entry the server refused: a deleted group, 409 `limit_reached`, a 400) holds back that entry's
  photos and comments, which would only fail with 404. 放棄 on it, when no other save of the entry
  remains, takes them with it, and a deleted group is then forgotten (review B9-02).
- A delete made with 只刪除這一筆 (section 8.3, Expense detail) carries `DeleteChoice`
  `{keep: 'series'}` as its body, stored with the item, so the first try, every retry and a reload
  send `DELETE .../expenses/<id>?keep=series` (`keepsSeries`). A delete without a body is a plain
  DELETE: 刪除並停止重複, every other entry, 復原 of a new entry or a payment, and every delete a
  build from before 2026-11-07 queued. Such a build ignores the body, so one still open in another
  tab that sends the item makes it a plain delete (the series stops; 復原 brings it back unless the
  series changed since).
- Receipt photos, one item per photo change (op `photo`, `PhotoChange` = `{add: {version, image,
  width, height}}` with the photo as a data URL, or `{drop: version}`), queued right after the
  entry's save: the removals 儲存 makes first, then the adds in order, so a new entry's photos go
  up once it exists and there is room under three. An add is `PUT .../receipts/<version>?w=&h=`
  with the image itself as the body (60 s); a drop is `DELETE .../receipts/<version>`, done also on
  a 404 with `details.entry: 'gone'` (the entry or its group is gone). A bare 404 is a server
  without these routes (a rollback): the drop fails for good. Offline, 5xx, 429 and 503
  `receipts_quota` retry by themselves, waiting for `retryAfter` (00:00 UTC); 503 `receipts_full`,
  409 `limit_reached`, 404 on an add, a bare 404 on a drop, 400 and 413 fail for good with
  重試 / 放棄 for that photo; a 401 holds them with the rest. Each photo is its own part (`partOf`:
  `photo:<version>`), so a failed upload of one is never hidden by a change to another.
- What a new photo change does to the queued ones of the same photo (`photoChangePlan`): a change of
  the other kind is taken out (except one this tab is sending), and the new one is queued too,
  unless the server refused the one taken out for good. A change that was tried may have landed
  with its answer lost, and one never tried may be going up from another tab, so a drop of a photo
  whose add is still queued goes out (the photo comes off if it got there), and so does an add of a
  photo whose drop is queued (it goes back up if the drop got there). Both routes are idempotent, so
  this costs at most one request. Nothing is queued for a drop when every add of that photo was
  refused and it is not stored, nor for an add when every drop of it was refused and it is stored.
  An add of a photo already queued, or stored with no drop of it queued, queues nothing. The
  answer's `receipts` goes into the cached entry (`withReceipts`: `receipt` = `receipts[0]`), unless
  the snapshot is newer.
- They are stored so that builds from before several photos cannot read them: a `photo` record
  keeps the entry's id as `entryId` and has no `expenseId`, which the old `isOutboxItem` needs, so
  old tabs and Home Screen apps skip these records everywhere (their `sendItem` has no case for an
  op it does not know and would mark it sent). In memory the record has `expenseId`; one adapter
  (`toStored` / `fromStored`) maps the two at every read and write (the outbox records, an
  `updateItem` inside its IndexedDB update, the held records of a 401 both ways, their restore,
  the boot load). Items of op `receipt` that an old build queued are still sent, to the legacy
  routes with their meaning now (the image replaces the first photo, a removal takes the first one
  off); an old tab's `sent` message without `receipts` gets that legacy meaning on the cached
  entry. Such a photo shows as `legacy:<itemId>` in place of the first one, and its version (the
  SHA-256 the Worker will give it) is worked out as the item is read. Taking it off
  (`removeReceiptPhoto`) leaves the entry as the page showed it without that photo: the item is
  discarded, or, while this tab is sending it, marked `removed` (stored, so a reload keeps it):
  the page stops showing it at once, and it goes as soon as that send ends, landed, refused or put
  off, never retried or shown as failed; a removed item found after a reload is not sent again.
  Drops of its version (it may be going up from another tab, or have gone) and, while the item is
  still queued, of the stored photo it was shown over are queued at once, in order with the rest
  of the save. That photo is the one the page shows it over, or the one the form showed it over
  when it opened (`VisiblePhoto.queued.over`, `FormPhoto.over`), never the photo first now: while
  the item waits (a 429 until 00:00 UTC, a 503) someone may have removed that photo or put another
  first, and once the item has gone up it replaced the photo itself, so only its own version is
  dropped. If its version is not
  worked out yet, the drop keeps its place and the entry's sends wait in this tab until it is
  (10 s at most). Accepted gaps: an old tab's sign-out, its 401 hold,
  or its restore of held changes drops `photo` records it cannot read. That includes a new tab that
  is still open: when the old tab handles the session's end first, it deletes the records, the new
  tab's next read of storage drops them from its memory too, and the new tab reloads, so it holds
  nothing of them at its own 401. And where only the localStorage outbox works (a few MB), three
  photos (about 2.4 MB) may not fit, and the items live in the tab's memory, as one photo did.
- The view (`useGroupView`): `pendingPhotos[expenseId]` = `{adds: [{itemId, version, image,
  width, height, state: 'sending' | 'waiting' | 'failed', code}], drops: [version]}`, and
  `pendingReceipts` for a leftover legacy item. `visiblePhotos(e, pendingPhotos[e.id],
  pendingReceipts[e.id])` is what the editor, the detail page and the rows show: `photosOf(e)`
  (`shared/receipts.ts`), the legacy item applied to the first photo, the drops taken out (a
  queued drop hides its photo at once), the adds appended, at most three. Queued adds past the third
  (`photosPastMax`: someone else filled the entry first, so the server answers 409
  `limit_reached`) show on the entry's page as status lines without a tile, 第 4 張：…, with
  重試 / 放棄 once they failed. The group page's count of changes that move balances skips `photo`
  (and `receipt`, `comment`).
- Polling: the open group every 20 s while visible (ETag, cheap 304), `/api/me` on focus and every
  60 s while visible.
- Offline banner: 「離線中，新增的費用會在連線後自動同步」.

### 8.5 PWA
`public/manifest.webmanifest` (name "吉諾分帳所 Gino's Split Lab", short_name "吉諾分帳所", display
standalone, scope "./", theme color from the design; deliberately NO start_url, so the Home Screen
app opens the page URL it was added from, which carries the one-time `?install=CODE` sign-in code
made by the account page: the installed app does not share Safari's storage or cookies), icons
192/512/maskable + apple-touch-icon 180. `public/sw.js` (`evenly-v7` since 2026-11-07, review
B9-03), registered in `main.tsx` with an update toast:
- Install: the shell (`/`) is fetched with `credentials: 'omit'`, so its answer never sets the
  session cookies, and each `assets/` file it references with `cache: 'no-cache'`; the install
  fails unless every answer is ok and not `text/html` (all or nothing), so a worker never goes live
  with a shell whose JS or CSS is missing. Icons, the manifest and the web fonts are cached too,
  without failing the install: the install fetches the shell's Google Fonts stylesheet with CORS and
  keeps it with its Latin font files, waiting at most 10 s (`FONT_WAIT_MS`), so a first visit
  installed offline has its fonts (review B9-11). Activate deletes every older cache (with it any API
  answer the evenly-v3 worker stored).
- Navigations: network first, but the app's page (the shell, and `/i/<code>`) waits at most 3 s
  (`NAV_WAIT_MS`) and takes the cached shell over an error answer, so the fully cached app no
  longer waits on a slow network before showing anything (review B9-03); `/privacy/` and
  `/support/` are as before. A newer build's shell becomes the offline shell only once all its
  assets are cached; then the older assets are deleted. The page loads them when it runs the new
  build; when it opened the cached shell instead (the network answered after 3 s), the worker
  fetches them itself from the late answer, so the next start opens the new build even on a slow
  connection (review W2-correct-03).
- `assets/`: cache first, storing only the file itself (never an error or an HTML page in its
  place). Icons and manifest: stale while revalidate. Google Fonts: the stylesheet stale while
  revalidate (opaque answers kept; a copy that cannot be kept, storage full, still passes Google's
  answer on, review W2-sw-04), the font files cache first.
- The Home Screen app's `?install=` code (B9-07): once it signs in, once the server says
  `code_invalid`, or when the app opens signed in, it is remembered in localStorage
  `evenly.installTried`, and later starts never try it again (they used to say 「登入碼已過期」 on
  every cold start while signed out). A try with no connection or a 429 shows the error and keeps
  the code.
- `/api/` (and any other origin): never intercepted or cached.
- Push: every push shows a notification (iOS requires one per push) from the payload, with its
  `tag` (one per group, renotify). A tap posts `{type: 'open', path}` to an open window of the app,
  which calls `navigate(path)` (app paths only) and keeps its state; with none open it opens
  `<scope>#<path>`. `pushsubscriptionchange` subscribes again with the old key but tells the API
  nothing (the worker cannot know which account wanted notifications here; the page's start sync
  links the subscription). `{type: 'version'}` is answered with
  `{type: 'version', version: 'evenly-v7', push: true}`, so the page offers notifications only once
  a worker with these handlers is in control.

### 8.6 Notifications (Web Push)
The web app's side. The iPhone app (evenly-ios) gets the same notifications through APNs instead:
it registers its token with `PUT /api/push/apns` and follows the same prefs (sections 6 and 7).
- `push.ts` `pushState()`: `needs-install` (iPhone or iPad Safari outside the Home Screen app: iOS
  gives Web Push only to the Home Screen app, 16.4 and later), `unsupported` (no service worker,
  PushManager or Notification: other iOS browsers, in-app browsers, older iOS, some private
  modes), `waiting-worker` (the worker in control does not answer the version ping with
  `push: true` within 2 s: evenly-v3, or none yet), `denied`, `off`, `on` (allowed, subscribed and
  wanted by this account).
- 開啟通知 (`enablePush()`, called straight from the tap): `Notification.requestPermission()`
  before anything awaits (Safari prompts only inside the tap); the VAPID key from
  `GET /api/push/status`, fetched before the tap;
  `pushManager.subscribe({userVisibleOnly: true, applicationServerKey})` (a subscription made with
  another key is dropped first); then `PUT /api/push/subscription` with `subscription.toJSON()`
  only (no time zone since 2026-11-07, review B4b-12). If the PUT fails, a subscription made in that
  call is dropped again. 關閉這台裝置的通知
  (`disablePush()`): `unsubscribe()`, then `DELETE /api/push/subscription`, for this device only.
- One account per device: `localStorage['evenly.push.wanted']` holds the id of the account that
  tapped 開啟通知 here (set by the tap, also when the prompt is blocked or saving fails; removed by
  關閉這台裝置的通知). Only for that account does the device count as `on`, and only for it does the
  start sync link or make a subscription; someone else who signs in here starts with notifications
  off.
- Start sync (`startPushSync()` from `main.tsx` while signed in, and again when the app comes to the
  front with another permission than it left with): never prompts, never throws. Allowed and
  subscribed: PUT again, so the subscription follows the current session (a sign-in, a password
  reset, a token moved into the cookie); one made with an older server key is replaced. Allowed and
  none: subscribe again quietly (only while a worker with push handlers is in control). Blocked in
  Settings since: drop the subscription and keep the wish. A tap on 關閉 or a change of account
  during a sync stops it before it saves or makes anything.
- Leaving the device: when the session key goes null (signing out, the session ending) or another
  account signs in, the browser's subscription is dropped at once with `unsubscribe()` and no
  request. That works offline and also covers a session the server still holds (a Bearer sign-out
  that never reached it): the push service answers 404 or 410 and the sender deletes the row. The
  wish stays, so that account's next sign-in here subscribes again quietly. The iPhone channel's
  counterpart (review A1-01): iOS cannot drop its APNs row offline, so a Bearer logout that failed
  is kept in the Keychain (`PendingLogouts`) and only `POST /api/auth/logout` is sent again, at
  launch and on each return to the front; the session's cascade then removes the row. The DELETE
  is never retried. Until then, banners over the app and taps are shown or opened only for the
  account that turned notifications on there, and signing out clears the delivered notifications.
- 我的 > 通知 (`features/account/NotificationsCard.tsx`, right under 加到主畫面) shows the state with
  what to do: iPhone Safari, 先加到主畫面 (scrolls to the 加到主畫面 card); blocked, where to allow it
  again (Settings > 通知 > 吉諾分帳所 in the Home Screen app, else the device or site settings);
  waiting-worker, 更新; off, 開啟通知 (disabled when the server sends an empty key); on, the
  switches 記帳 / 還款 / 有人加入 (`PUT /api/push/prefs`, for the whole account), 收到通知的裝置 N 台,
  傳送測試通知 (5 an hour) and 關閉這台裝置的通知. Other states add 「你有 N 台其他裝置會收到通知」 when
  the account's other devices have push. On an iOS Home Screen app that is on, a note says when the
  account's iPhone app has notifications on too (`GET /api/push/status` `appDevices` > 0): 「這個帳號在
  吉諾分帳所 App 也開了通知。如果這台裝置也裝了 App，同一則通知會跳出兩次，在這裡關閉這台裝置的通知就好。」
  (review B3-03; the iPhone app says the same from its side with `appleWeb`). A server from before
  sends no `appDevices`: no note.
- 總覽 offer (`features/home/PushCard.tsx`): shown while the state is `off`, the account is in a
  group (pair ledgers count), and `localStorage['evenly.pushCard.hidden']` is not `1` (its close
  button sets it). Its button calls `enablePush()` directly; a blocked prompt shows a toast with
  怎麼打開 (opens 我的). It never shows together with the compact 加到主畫面 card (iPhone Safari is
  `needs-install`, and the Home Screen app has no install card).

### 8.7 Receipt scan (掃描) and receipt photos (附收據)
An expense keeps up to three receipt photos (a long receipt taken in parts, from the top down, or a
bill and its card slip). The scan reads all of the expense's photos together, once: they are sent,
read by Workers AI and dropped (section 6), and one answer fills the form for the whole purchase.
A smaller copy of each photo stays attached to the expense (below) and is kept with it once saved
(section 6, Receipt photos).
- The form's photos (`FormPhoto` = `{version, kind: 'stored' | 'queued' | 'new', image?, width,
  height, scanCopy?}`, features/expenses/editorPhotos.ts) are in the editor's state only, never in
  the draft or the stash (hundreds of KB each): leaving the editor drops them. The starting list
  is the entry's `visiblePhotos` (section 8.4), empty for a new expense, a copy or a refund; a list
  whose versions differ from it, or photos still being prepared, count as a change for the leave
  guard and the 放棄 dialog. Another group picked in a new expense's header (記到哪個群組) takes the
  photos along with the draft (`editorPrefs.carryDraft`, in memory only): they belong to the entry.
  The kind goes too: a refund stays a refund, refunding nothing in particular in the new group
  (review B5-02). Switching to 退款 during a scan stops the scan, and its photos do not count as
  scanned (B5-12).
- Picking: both hidden inputs (`editor-receipt-file`, `editor-scan-file`) are `<input type="file"
  accept="image/*" multiple>` without `capture`, so iOS offers the library (several at once) and
  the camera (one). Files are taken in the browser's order up to the free places (3 minus what the
  form holds); the rest get 「一筆最多三張，多選的 {n} 張沒有加進來」. One file at a time is decoded,
  drawn, encoded and let go before the next (a phone has memory for one 12 MP decode): while
  adding an expense that is not a payment or refund, `scanPhotos(file)` makes the kept copy
  (`photo.ts` receiptPhoto, JPEG about 0.7, longest side at most 1600 px, smaller until it fits
  600,000 bytes) and the 0.85 scan copy from one drawing (`createImageBitmap` with the EXIF
  orientation; the re-encoding drops EXIF and GPS); otherwise `receiptPhoto(file)`. Its version is
  `photo.ts` photoVersion(kept copy): the first 16 hex characters of its SHA-256. A version already
  in the form gets 「這張已經加過了」; a file that cannot be opened or kept, `receiptPhotoErrorText`
  (「有 {n} 張照片打不開，沒有加進來」 for several). Scan copies are never in the outbox, the draft, the
  stash or a log. Offline works: nothing goes out yet. Each photo joins the form as soon as it is
  ready. While any is still being prepared (the pill's spinner), 儲存 is aria-disabled, and it and
  its keys (Enter, ⌘/Ctrl+Enter) say 「照片還在準備中，請稍等一下」 instead of saving; another group
  waits the same way, and the sheet's scan button is aria-disabled, so nothing goes out without the
  photos picked. An editor that is closed meanwhile prepares no further photo and says nothing.
- The options pill keeps the one-photo width with two or three, so they lay out exactly as one
  (at zh-TW 390 x 664 the pill takes the options row's second line, as 附收據 always has): no photo, 附收據
  (`editor-receipt-attach`); one photo, its thumbnail and 收據 (`editor-receipt-thumb`, a tap opens
  the 收據照片 sheet) and × (`editor-receipt-remove`, which takes it off the form; a stored one
  comes off at 儲存); two or three, the first one's thumbnail, 收據 and the count
  (`editor-receipt-count`) where the × was, and a tap opens the sheet.
- The 收據照片 sheet (`editor-receipts-sheet`, 完成): the photos as tiles in order
  (`editor-receipt-photo-<i>`, numbered when there are two or more, each with ×
  `editor-receipt-photo-remove-<i>`), ＋ 加一張 (`editor-receipt-add`, opens `editor-receipt-file`)
  while there are fewer than three, 「收據太長的話，可以分成最多三張，從上面拍到下面。群組的人都看得到這些照片。」,
  and, when the scan is offered, a yolk button (`editor-receipts-scan`): 掃描這張 / 2 張一起掃描 /
  3 張一起掃描, 已掃描 (aria-disabled) right after a scan of this exact list, 讀取中 with a spinner
  while it reads (a tap stops it), aria-disabled while a photo is being prepared. A tap on a tile
  (its open button, `editor-receipt-photo-open-<i>`) opens the viewer at that photo; its 關閉 comes
  back to the sheet, and its 移除這張 takes the photo off the form. The note 「這些照片已經掃描過了…」
  shows only while the list is the one scanned. The sheet has its own 「正在一起讀 {n} 張…」 live
  region (the page's is inert under it). Focus: the viewer and the sheet take each other's place, so
  each says where focus goes as it closes (Sheet `returnFocus`, looked up then): the viewer to the
  tile of the photo it showed (or the one now in its place), the sheet to the pill (附收據 once no
  photo is left).
- 掃描 / Scan (camera icon, `editor-scan`) sits in the expense editor header's empty right cell,
  only when adding an expense (not editing, not payments or refunds); icon only under 360 px; no
  new row. Offline it is aria-disabled and a tap says 「離線中不能掃描收據，連線後再試」. With no photo
  it opens `editor-scan-file`, adds what was picked, then scans them all at once; with photos not
  yet scanned as this list, one tap scans them all, with no picker (「掃描這 {n} 張收據照片」); with
  this exact list already scanned, it opens the sheet with 「這些照片已經掃描過了，加一張或移除一張就可以
  重新掃描」 and sends nothing. While it reads: a spinner and 讀取中 (and, for two or three, 「正在一起讀
  {n} 張…」 for screen readers); tapping again, leaving the editor or any change to the list stops
  it. With no photo, the scan is set up as the picked files arrive, before the first is prepared:
  讀取中 shows at once, and tapping again or leaving the editor stops it before anything is sent; it
  reads the form's list as it is once the last photo is in. 取消 meanwhile asks 放棄這筆費用？, and
  while that question is open the scan is held, even once the photos are ready: 放棄 stops it with
  nothing sent, 繼續編輯 sends it then. While photos are prepared through 附收據 or ＋ 加一張, a tap
  does nothing (aria-disabled). Leaving while a scan's 換成收據上的品項？ is open fills in nothing
  and says nothing on the next page.
- Asking first (App Review guideline 5.1.2(i): personal data shared with a third-party AI needs a
  clear notice and explicit permission first; the iPhone app asks with the same words). Before an
  account's first scan here, `runScan` shows a dialog: 「掃描會把收據照片傳給 AI」, then 「掃描時，這筆
  費用的收據照片會傳給第三方 AI 服務 Cloudflare Workers AI，讀出金額、日期、店名和品項。只附上、沒有掃描
  的照片不會傳給 AI，只會跟著這筆帳存起來給群組的人看。同意後，這個帳號在這裡掃描就不會再問，可以在「我的」
  重設。」 (review B4b-08: 「不會傳出去」 read as never uploaded), the link 隱私權政策
  (`/privacy/#zh-scan`, `#en-scan` in English), and 同意並掃描 / 取消 (English: "Scanning sends your
  receipt photos to AI", "When you scan, this expense's receipt photos are sent to Cloudflare
  Workers AI, a third-party AI service, to read the amount, date, store and items. Photos you only
  attach are not sent to the AI; they are only kept with the expense for your group to see. Once you
  agree, this account won't be asked again here, and you can reset this on the Me page.", Privacy
  policy, Agree and scan / Cancel). The consent's version stays `1`, so an earlier yes still holds. Nothing is sent before 同意並掃描; 取消
  sends nothing (a scan waiting for its photos stops) and the photos stay attached. With no photo
  the picker opens first, in the tap as iOS needs, and the question comes once the photos are
  prepared, before anything leaves the device. The answer is kept per account in this browser
  (`editorPrefs.hasScanConsent`: localStorage `evenly.scanConsent.<userId>` = `1`, the version of
  what was agreed to; without an account id or storage it is asked every time). 我的 has 收據掃描:
  「你已同意：掃描時，收據照片會傳給 Cloudflare Workers AI 讀取。」 with 下次掃描前再問我
  (`account-scan-consent-reset`), which resets it and says 「下次掃描前會再問你」; before any agreement,
  「第一次掃描前會先問你，同意後才會把收據照片傳給 Cloudflare Workers AI。」 (`account-scan-consent`,
  `data-agreed`).
- Sending (`receiptScan.ts` scanReceipt(photos, {currency, locale, signal})): one photo as
  `{image: <its scan copy>}`, exactly as before several photos; two or three as `{images}` in the
  form's order, each its scan copy when that is at most 1,000,000 characters, else its kept copy
  (at most about 800,000), so three always fit the 3 MiB body. The form's currency is the hint. The
  app waits 60 s for one photo and 90 s for two or three. The photos stay attached whatever the
  answer.
- The answer is applied in one step (`editorLogic.applyScan`, one exchange-rate fetch): an open
  sheet is closed first, and fields the person changed while it was reading are kept. The currency
  comes first (the currency picker's rules), then the printed total, the date if it is within the
  last 90 days (or tomorrow), the store name into an untouched description with its category (a
  category picked by hand stays), and the lines into `split.items` without changing the split
  method (when it already is 品項, the split sheet opens so people say who had each line). A dialog
  asks before it replaces 品項 lines someone typed (換掉 / 保留我的). If the person picked another
  currency while it was reading, the amounts are left out. A second scan replaces what the earlier
  one filled (lines, store name, category) while the form still shows it, which is right now that
  every scan reads every photo.
- A toast says what was filled in (「已從 {n} 張收據照片填入{f}」 for two or more, else 「已從收據填入
  {f}」) and where the lines went, what to check (the editor's notes and the Worker's `warnings`),
  「收據太長的話，可以加一張有總額的照片，再掃描一次」 when fewer than three photos were read and
  `totalFound` is false, and, the first time on a device (`evenly.scanReceiptNote.photos`), 「照片會
  附在這筆費用上，群組的人看得到；掃描會一起讀這筆的所有照片（最多三張）。不想留的話，點「收據」移除」. Its
  復原 (`revertScan`) puts back only the fields that still show the scan; anything typed since the
  scan (an amount, a 品項 line, a payer's or a person's amount, a rate) was typed in the scan's
  currency, so then the currency and the scan's amounts stay, and a second toast says why.
- Errors (`editorText.scanErrorText(e, photos)`): each 429 scope (`user`, `app`, `ai`), each
  `scan_failed` reason, offline, timeout, a photo that cannot be opened, too large, not a photo;
  for two or three photos, 429 `user`, `app` and `ai` say these photos do not fit today (a
  one-photo scan may still): 「你今天的收據掃描次數不夠讀這 {n} 張了，明天再試，或直接輸入」,
  「今天的收據掃描不夠一起讀這 {n} 張了，明天再試，或直接輸入」 / "Today's receipt scans can't cover {n}
  photos now. Try again tomorrow, or type it in", 「今天的收據辨識額度不夠一起讀這 {n} 張了，明天再試，或直接
  輸入」; `unreadable` and 413 speak of all of them. The photos stay attached.
- 儲存: `actions.saveExpense` first, then `actions.removeReceiptPhoto(gid, eid, version)` for each
  starting photo the form no longer has, then `actions.addReceiptPhoto(gid, eid, {version, image,
  width, height})` for each new photo, in order (removing first leaves room under three), so a new
  expense's photos go up right after its save; offline or on failure they wait in the outbox and
  retry like the save (section 8.4). An edit's 復原 puts back only the parts that save changed
  (`undoOfEdit`, review B5-04): it sends the copy the save was merged against (the entry as the
  form opened, or as a form brought back from the stash was first typed over), with `rateBase` =
  the group currency that copy's rate is for and `base` = the body the save sent. Its untouched
  parts are then the same in both, so a change someone else made meanwhile stays, even one the form
  has seen since (built from the entry as shown when saving, such a change counted as one of the
  save's and was undone without a word, or answered a false 409: review W1-correct-01), and a part
  changed again since answers 409. The trade-off: after two group currency changes while one form
  was open (TWD to JPY to TWD), 復原 writes back the rate the form opened with, converted, over the
  one stored since. The iPhone app builds it the same way, from the copy its form opened with, in
  記一筆 and 記錄還款 (review I1-correct-07; tests/worker/r3-undo-opened.test.ts), or, for a new
  entry's form that comes back as an edit of the entry its save made while the answer was lost, from
  what that save sent (review G1-correct-03). It does not undo photo changes. A new entry's 復原
  deletes it, and its photos are kept until the daily purge.
- The viewer (`ReceiptViewer.tsx`, for the editor and the detail page): a full-height sheet titled
  收據, or 收據 {i}/{n} for more (`receipt-viewer-count`), with 關閉 (`receipt-viewer-close`); one
  photo per page in a horizontal scroll-snap pager, each as wide as the sheet (the browser's pinch
  zoom works); with two or three, round ‹ and › over the edges (`receipt-viewer-prev`,
  `receipt-viewer-next`, 上一張 / 下一張, hidden at the ends; the one pressed to reach an end hands
  focus to the other) and ← →. Each photo loads in its own child (useReceiptImage is a hook); one
  that does not load says 「打不開收據照片」「它可能已被換掉或移除。」 instead of spinning. On the detail
  page, closing it (a removal too) puts focus on the tile of the photo it showed, or the one now in
  its place.
- The detail page shows the photos (`visiblePhotos`: the stored ones from their versioned GETs,
  minus queued removals, then queued adds from their data URLs). One photo: as before, 168 px, 移除收據
  beside it, and for a photo still in the outbox 「收據照片等待上傳」 or why it waits. Two or three:
  收據（{n} 張）, numbered tiles 128 px tall (`detail-receipt-<i>`), a line per queued photo,
  「第 {i} 張：」 + its status (`detail-receipt-status-<i>`, coral with 重試 / 放棄 for that photo once
  it failed; an upload past the third, refused because someone else filled the entry first, gets
  such a line with no tile, 第 4 張：「這筆已經有三張收據照片了，這張沒有存」), and 「點照片可以放大或移除」.
  A tap opens the viewer at that photo; for an active member
  its footer has 移除收據 (one photo) or 移除這張, which asks 「移除這張收據照片？」「群組裡的人都不會再看到它，
  移除後不能復原。」 [移除], removes that photo through the outbox and says 已移除收據照片. Expense rows show
  the receipt glyph after the title when the entry has stored or queued photos, said as 「有收據照片」
  or 「有 {n} 張收據照片」.
- Their errors (`editorText.receiptStatusText`): the day's uploads used up (`receipts_quota`, and
  429 for the account's 40), the store full (`receipts_full`), three photos already
  (`limit_reached`: 「這筆已經有三張收據照片了，這張沒有存」), too large, the entry gone, offline; a photo
  that cannot be opened (`receiptPhotoErrorText`).
- `App.tsx` `changeText` (unsynced changes kept after a sign-out) says 「「{d}」的一張收據照片」 /
  'a receipt photo of "{d}"' for an add and 「移除「{d}」的一張收據照片」 / 'removing a receipt photo of
  "{d}"' for a drop. `public/sw.js` was `evenly-v6` then (only the cache name changed), so open tabs
  and Home Screen apps got 有新版本 sooner and the window with old builds stayed short; it is
  `evenly-v7` since 2026-11-07 (section 8.5).

### 8.8 Build and deploy
- `npm run deploy:staging` and `npm run deploy` run `scripts/deploy.sh staging|production`.
  Production refuses uncommitted changes unless `ALLOW_DIRTY=1`. Never run a bare
  `wrangler deploy`: `[assets]` uploads whatever `dist/` holds.
- Build (`scripts/build-web.sh`, also `npm run build:site`): a same-origin app (`BASE_PATH=/`,
  `VITE_API_BASE=same-origin`) in an emptied `dist/`, plus `dist/version.json`
  `{commit, dirty, builtAt}`. It fails without `index.html`, `sw.js`, `_headers`,
  `privacy/index.html` and `support/index.html` (the privacy and support pages, plain HTML in
  `public/`), or when a bundle names `workers.dev` or `127.0.0.1`.
- Pending D1 migrations stop the deploy unless `MIGRATE=1` (then they are applied first); then
  `wrangler deploy [--env staging]` uploads the Worker together with `dist/`.
- Smoke checks on the deployed site, 5 tries each: `/api/health` names the environment,
  `/version.json` the commit, `/api/health` opened as a page is still JSON, `/` is the app, a
  missing `/assets/` file is 404, `/privacy/` and `/support/` are pages. Production checks
  https://evenly-api.richlovegod.workers.dev/ unless `SMOKE_URLS` names other sites.
- `public/_headers`: `/assets/*` immutable for a year, `/sw.js` no-cache, every file nosniff,
  `strict-origin-when-cross-origin` and `X-Frame-Options: DENY`. The Worker's own answer for `/`
  sets the same three plus `Cache-Control: private, no-cache` and, on https, HSTS.
- After a production deploy, `node tests/e2e/prod-smoke.cjs [site]` signs up a throwaway account
  and deletes it again. Production mails codes and never answers with one, so the account comes
  from `POST /api/auth/signup` (a name alone) fetched by the loaded page: same origin, so the
  cookie path is still the one tested, and the page then reloads into the sign-in. It signs up
  nothing unless `/api/health`, from Node and from the loaded page, says `EXPECT_ENV` (default
  `production`), sends a Bearer cleanup to the origin that answered the signup, and checks that
  `GET /api/push/status` hands out the `VAPID_PUBLIC_KEY` that `wrangler.toml` lists for that
  environment. The UI tests on staging (`flows.cjs`, `cookie-flows.cjs`) sign up with email codes
  and read each code from the start answer (`devCode`, staging's test mode).
- Cutover and rollback (the steps: README, "Cutover and rollback"). The cutover is a deploy.sh
  run with the top-level `routes = [{ pattern = "split.ginochang.com", custom_domain = true }]`
  (staging keeps `routes = []`); without a terminal, wrangler replaces the DNS-only `split` CNAME
  without asking. After the old record's TTL (5 minutes), production deploys pass
  `SMOKE_URLS="https://split.ginochang.com/ https://evenly-api.richlovegod.workers.dev/"`, then
  prod-smoke runs on split.ginochang.com.
- Since the iPhone builds after 1.1 call `/api` on split.ginochang.com (review A2-04), the
  ginochang.com zone must not challenge `/api/*` on that host (Bot Fight Mode, Under Attack mode,
  managed challenges, Browser Integrity Check), or must exempt that path: the app cannot pass a
  challenge, and it has no `cf_clearance` cookie. Before the build with the new address ships,
  check that POST, PUT and DELETE on `/api/*` from the "EvenlyApp/<version> (iPhone; iOS …)"
  User-Agent are not challenged (a JPEG `PUT` on `.../receipts/...`, `POST /api/auth/apple`,
  `PUT /api/push/apns`); the lead's 2026-11-07 check covered `GET /api/me` only.
- Roll forward, or `wrangler rollback <version-id>` only to versions deploy.sh deployed from the
  first one with `[assets]` on (README records its id). Never roll back past it while the custom
  domain is attached: older versions have no `[assets]` (`/` is a JSON 404), read only Bearer
  (open cookie tabs sign out), and run `runDaily` on every cron event, the minutely one
  included, which a rollback keeps (triggers are not versioned).
- Back to GitHub Pages: deploy without the `routes` line and with `crons = ["0 9 * * *"]` (stops
  the push sender; removing the line does not detach the domain, but left in, the next deploy
  would attach it again), detach the domain (Workers & Pages > evenly-api > Settings > Domains &
  Routes, or the Workers Domains API), recreate the CNAME `split` -> `richlovegod.github.io`
  (DNS only), check GitHub's certificate for split.ginochang.com, and keep workers.dev on for
  older builds. iPhone builds after 1.1 call https://split.ginochang.com/api: detaching the custom
  domain takes them offline (GitHub Pages answers their calls with HTML 404 or 405) until it is
  attached again; only the iPhone app 1.0 and 1.1 and old web builds keep working on workers.dev,
  except 1.1's Sign in with Google and linking Google on 我的 (Me), which start at `APP_URL`
  (`googleStartUrl`, whatever host the app asked) and come back to
  https://split.ginochang.com/app/auth/google, so they fail until the domain is attached to the
  Worker again (Apple, email codes and passwords keep working).

## 9. Vocabulary (use consistently)
| zh-TW | English |
|---|---|
| 總覽 | Home |
| 群組 | Groups |
| 朋友 | Friends |
| 動態 | Activity |
| 我的 | Me (the tab and the page title; sentences say "on the Me page" and "Me › Sign-in". Until 2026-11-07 it was Account, which also named the account itself and did not fit the tab bar: Gino reversed that, review C1-01. The 帳號 / Account card on the page and "My account: {name}" stay) |
| 新增費用 | Add expense |
| 結清 / 記錄還款 | Settle up / Record a payment |
| 你借出 ¥X | you lent ¥X |
| 你借入 ¥X | you borrowed ¥X |
| 沒有參與 | not involved |
| A 付給 B ¥X | A paid B ¥X |
| 欠你 ¥X | owes you ¥X |
| 你欠 ¥X | you owe ¥X |
| 你可以拿回 ¥X | you get back ¥X |
| 你要付 ¥X | you owe ¥X |
| 已結清 | settled up |
| 付款人 | Paid by |
| 分法 | Split |
| 平均 / 金額 / 比例 / 份數 / 加減 / 品項 | Equally / Exact amounts / Percentages / Shares / Adjustment / By item |
| 簡化債務 | Simplify debts |
| 匯率 | Exchange rate |
| 重複：不重複 / 每週 / 每兩週 / 每月 / 每年 | Repeat: never / weekly / every 2 weeks / monthly / yearly |
| 只刪除這一筆 / 刪除並停止重複 | Delete only this one / Delete and stop repeating (both apps, deleting the newest copy of a repeating entry; section 8.3, Expense detail) |
| 已刪除。沒有前一筆可以接手，所以重複也停止了。 | Deleted. No earlier entry could take over, so the repeat stopped too. (both apps, after 只刪除這一筆 answered `seriesKept: false`) |
| 邀請連結 | Invite link |
| 邀請朋友 / 加為朋友 / 重設連結 | Invite friends / Add as a friend / Reset link |
| 日常 / 旅行 / 室友 (the invite messages) | Everyday / Trip / Roommates |
| 收款方式 | How to pay me |
| 等待同步 / 同步失敗 | Waiting to sync / Sync failed |
| 兩人帳本 | Friend ledger (both apps; the store, support and privacy texts too, never 一對一帳本 / 1:1 ledger) |
| 你和 {name} 現在是朋友了 | You and {name} are friends now (both apps, after 加為朋友) |
| 邀請文案 / 複製文案 / 已複製文案和連結 | Message / Copy message / Message and link copied |
| 還沒結清 | To settle |
| 依重複設定自動新增 | Added automatically (repeating) (an entry's history) |
| 結算圖卡 / 分享結算圖卡 | Summary card / Share summary card |
| 已恢復上次沒儲存的內容 / 清除 | Brought back what you had not saved / Clear (the editor's kept form, both apps) |
| 白板剛被別人改過，已換成你寫的內容 (with 復原) | Someone else just changed the whiteboard. It now has what you wrote (both apps); iOS also 已復原白板 / Whiteboard restored |
| 白板之後又改過了，所以沒有復原 | The whiteboard changed again since, so nothing was undone (both apps: that notice's 復原 once the whiteboard has changed again) |
| 連不上伺服器，拿不到這天的匯率。可以手動輸入，連上網路後也會自動再試。 | Can't reach the server for this day's rate. Type one, or it will try again once you are online. (iPhone app only; the web falls back to cached rates) |

## 10. Out of scope for v1
Email notifications (the only email is the sign-in code); push notifications for edits, deletes and restores of entries already
announced, for comments and for recurring copies; quiet hours (no time zone is stored for them
since 2026-11-07, review B4b-12: they would need one asked for again); a per-group mute (the three kinds switch off for every group at once); more than three
receipt photos per expense, reordering them, and scanning photos already saved (editing an expense
offers no scan); receipt photos in the export (it has their metadata); unlinking a Google
account or an Apple ID (later: 取消連結 on 我的, for an account that keeps another way in; until
then the owner clears `users.google_sub` or `users.apple_sub` on request); passkeys, real-time
sockets, non-group
expenses with several friends at once (use a group). A native iOS app is built in its own repo
(evenly-ios) on the Bearer API; it links to `public/privacy/` and `public/support/` here, the only
copy of those pages.
