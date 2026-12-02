# Simple Seeker Review Watcher

This Cloudflare Worker checks the newest Solana dApp Store reviews for your Seeker dApp and sends Telegram alerts for new reviews, edits, publisher reply changes, and changes outside the visible review window. It runs in your own Cloudflare account and is free at this schedule: the Worker runs about 72 times per day, compared with the Workers free tier allowance of 100,000 requests per day.

The first successful run saves the current state without sending a review-change alert. Later runs compare against that snapshot. If the first success follows an outage, it sends only the portal-recovery alert. The public `GET /` endpoint shows only the last successful run, total review count, and average rating.

## Prerequisites

- Node.js 22 or newer and npm
- A free [Cloudflare account](https://dash.cloudflare.com/sign-up)
- A Solana Mobile publisher portal login for your own publisher account
- A Telegram bot and a Telegram chat where the bot can send messages

## Create a Telegram bot

1. Open [@BotFather](https://t.me/BotFather) in Telegram.
2. Send `/newbot` and follow the prompts.
3. Copy the bot token. It looks like `123456789:AA...`. Treat it as a password.
4. Open your new bot and send it `/start`. A Telegram bot cannot message you until you have started a chat with it, so do not skip this step.
5. Open [@getmyid_bot](https://t.me/getmyid_bot) and send it any message. It replies with your numeric id. That number is `TELEGRAM_CHAT_ID`.

For a group, add both your bot and @getmyid_bot to the group and send a message there. @getmyid_bot reports the group's chat id, which begins with a minus sign, such as `-1001234567890`. Keep the minus sign. You can remove @getmyid_bot from the group afterwards, but your own bot has to stay.

Never paste your bot token into a chat, an issue, or a terminal transcript you plan to share. @getmyid_bot never needs it.

## Deploy with an AI coding agent

If you use Claude Code, Codex, Cursor, or a similar agent, paste the prompt below into a session opened in any empty directory. It clones the repository itself, handles the mechanical parts, and hands the credential steps back to you, because no coding agent should be typing your portal password.

```text
Clone https://github.com/cosmicsymmetry/simple-seeker-review-watcher into a new
directory, cd into it, and read README.md. If that directory already exists,
use it and pull the latest commit instead of cloning again. Then deploy the
Worker to my own Cloudflare account:

1. Run `npm install`, then `npm run typecheck && npm test`. Stop and tell me if
   either fails.
2. Run `npx wrangler whoami`. If I am not logged in, stop and ask me to run
   `npx wrangler login` myself, because it opens a browser.
3. Run `npx wrangler kv namespace create REVIEW_WATCH`. Take the id from the
   output and use it to replace REPLACE_WITH_YOUR_KV_NAMESPACE_ID in
   wrangler.jsonc. Do not rename the binding; the code looks for REVIEW_WATCH.
4. Secrets. Do not ask me to type any secret into this conversation, do not read
   one back to me, and do not write one into any file. Print these commands and
   let me run them myself, one at a time, each of which prompts for its value:
       npx wrangler secret put PORTAL_EMAIL
       npx wrangler secret put PORTAL_PASSWORD
       npx wrangler secret put TELEGRAM_BOT_TOKEN
       npx wrangler secret put TELEGRAM_CHAT_ID
   Then wait for me to confirm. If I do not have a Telegram bot token or chat id
   yet, walk me through the "Create a Telegram bot" section of README.md first.
5. Run `npx wrangler deploy`. Report the workers.dev URL and confirm the cron
   trigger was registered. Then print the TELEGRAM_WEBHOOK_SECRET and setWebhook
   commands from the "Sign-in codes" section of README.md, with my workers.dev
   URL filled in, and let me run them myself.
6. Verify. Curl the workers.dev URL; it should return plain text that includes
   the line "last run: never". Then run `npx wrangler tail` and wait for the
   next 20-minute tick.
7. Tell me what that run logged. "seeded state" means it worked: the first run
   saves a snapshot silently and the first Telegram alert arrives on the next
   actual change. If it logged an error instead, diagnose it using the
   Troubleshooting section of README.md and tell me what to fix.

Rules: never print, echo, log, or commit a secret value. Do not commit or push
anything. If a step needs a browser or an interactive password prompt, hand it
back to me instead of trying to automate it.
```

The agent cannot complete steps 2 and 4 for you by design. Cloudflare login is a browser OAuth flow, and `wrangler secret put` reads its value from an interactive prompt, so your password and bot token go straight from your keyboard to Cloudflare without passing through the agent's context.

If you would rather do it yourself, the same deploy is written out manually below.

## Deploy step by step

Clone the repository and install its development dependencies:

```bash
git clone https://github.com/cosmicsymmetry/simple-seeker-review-watcher.git
cd simple-seeker-review-watcher
npm install
```

Log Wrangler into your Cloudflare account. The command opens a browser and ends with a successful login message:

```bash
npx wrangler login
```

Create the KV namespace that stores the review snapshot, cached JWT, and portal-outage latch:

```bash
npx wrangler kv namespace create REVIEW_WATCH
```

Wrangler prints a namespace id and usually a configuration block similar to:

```text
{ binding = "REVIEW_WATCH", id = "0123456789abcdef0123456789abcdef" }
```

Open `wrangler.jsonc` and replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID` with that id. Do not use a preview id from a different namespace.

Set the required secrets. Wrangler prompts for each value and uploads it without writing it into `wrangler.jsonc`:

```bash
npx wrangler secret put PORTAL_EMAIL
npx wrangler secret put PORTAL_PASSWORD
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

Email plus password is the recommended portal setup because the Worker can sign in again by itself when its JWT expires. The portal usually answers a sign-in with an emailed 6-digit code, so also set up the Telegram reply described in [Sign-in codes](#sign-in-codes). As a manual bootstrap alternative, you can set a portal JWT:

```bash
npx wrangler secret put PORTAL_JWT
```

A manual JWT is optional and is tried only when KV has no cached JWT. Cached token resolution is `jwt` in KV, then `PORTAL_JWT`, then a new sign-in with email and password.

Deploy the Worker:

```bash
npx wrangler deploy
```

The output includes a `workers.dev` URL and confirms the cron trigger. Visiting that URL returns public status text. The cron runs every 20 minutes.

## Sign-in codes

Since November 2026 the publisher portal answers a correct email and password with a 6-digit code sent to the account's email address, instead of a JWT. A portal JWT lasts 7 days and there is no refresh call, so expect to enter a code about once a week.

When the Worker has no usable JWT, it signs in once, saves the pending sign-in in KV (`signin_challenge`), and sends a Telegram message asking for the code. It then waits: while a code is pending, scheduled runs do not sign in again, so a slow reply never turns into a stream of code emails. Reply to your bot with the 6 digits. The Worker verifies the code, stores the new JWT, polls at once, and sends the portal-recovery alert.

The bot also understands two commands:

- `/login` emails a new code, for example when the old one expired. It refuses a second request within a minute.
- `/status` shows the token's expiry, whether a code is pending, and the last successful poll, without contacting the portal.

Only messages from `TELEGRAM_CHAT_ID` are acted on. Everything else is ignored.

To receive your replies, the Worker needs a Telegram webhook. Create a random secret, save it on the Worker, and deploy:

```bash
openssl rand -hex 32
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler deploy
```

Then point the bot at the Worker. `read -rs` keeps the token and secret out of your shell history:

```bash
read -rs BOT_TOKEN        # paste the bot token, press Enter
read -rs WEBHOOK_SECRET   # paste the same secret you gave wrangler, press Enter
curl -s "https://api.telegram.org/bot$BOT_TOKEN/setWebhook" \
  --data-urlencode "url=https://simple-seeker-review-watcher.YOUR_SUBDOMAIN.workers.dev/telegram" \
  --data-urlencode "secret_token=$WEBHOOK_SECRET" \
  --data-urlencode 'allowed_updates=["message"]'
```

Telegram should answer `"Webhook was set"`. When `TELEGRAM_WEBHOOK_SECRET` is unset, `POST /telegram` returns 404. A request without the matching `X-Telegram-Bot-Api-Secret-Token` header returns 401. A bot with a webhook can no longer be read with `getUpdates`, so use a bot dedicated to this Worker.

## Find your DAPP_ID

Leave `DAPP_ID` as an empty string in `wrangler.jsonc` when your publisher account has exactly one dApp. The Worker calls the publisher portal's authenticated `listDapps` procedure and selects that dApp automatically.

Note that `listDapps` returns every dApp on the account, including empty drafts and unpublished submissions. A leftover test entry with zero reviews still counts, so auto-discovery is less often available than you might expect. It never guesses: it fails with the full list instead, and pinning `DAPP_ID` is the normal end state. Pinning it also drops each run from four portal requests to three.

When the account has several dApps, the run log names every choice as `name=id`. Read it with:

```bash
npx wrangler tail
```

You will see a message similar to:

```text
DappError: multiple dApps found; set DAPP_ID to one of: App One=abc-123, App Two=def-456
```

Put the selected id in the `vars` section of `wrangler.jsonc`, then deploy again:

```jsonc
"vars": {
  "DAPP_ID": "abc-123"
}
```

`DAPP_ID` is an identifier, not a secret.

## Verify the Worker

Workers Logs are the log surface. Keep a live stream open during a scheduled run:

```bash
npx wrangler tail
```

The first successful poll should log `seeded state` and send no Telegram message. Later unchanged runs log `no changes`. Logs never include the password, bot token, or JWT.

To test a scheduled run locally, copy the example secrets and start Wrangler:

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with local values.
npm run dev
```

In another terminal, call Wrangler's local scheduled endpoint:

```bash
curl "http://localhost:8787/__scheduled?cron=%2A%2F20%20%2A%20%2A%20%2A%20%2A"
```

Local Wrangler uses a local KV store, so this does not inspect or update production state unless you deliberately configure remote resources.

For an authenticated production run endpoint, create a long random token and save it as a secret:

```bash
openssl rand -hex 32
npx wrangler secret put TRIGGER_TOKEN
npx wrangler deploy
```

Then call the deployed Worker with that value:

```bash
curl -X POST \
  -H "Authorization: Bearer REPLACE_WITH_TRIGGER_TOKEN" \
  "https://simple-seeker-review-watcher.YOUR_SUBDOMAIN.workers.dev/run"
```

When `TRIGGER_TOKEN` is unset, `POST /run` returns 404. With a configured token, a missing or incorrect bearer token returns 401.

## Change the poll interval

Edit the cron expression in `wrangler.jsonc`, then redeploy:

```jsonc
"triggers": {
  "crons": ["*/20 * * * *"]
}
```

```bash
npx wrangler deploy
```

The publisher portal rate limit is roughly 30 requests per 10 minutes. Each ordinary run uses four portal requests when auto-discovery is active, or three when `DAPP_ID` is configured, plus at most one Telegram request. This stays within six subrequests in an ordinary run. When the portal rejects the JWT, the Worker makes at most one sign-in and one retry poll. Other failures, such as an outage or rate limiting, fail the run without signing in. Do not shorten the interval aggressively. If the cadence ever becomes much shorter, replace KV with a Durable Object to avoid races from KV's eventual consistency.

## What it detects

Each run fetches the newest three pages, up to 30 reviews, sorted newest first. It reports:

- `NEW` for a review id not previously seen
- `EDIT` when a rating or review text changes
- `REPLY ADDED`, `REPLY CHANGED`, or `REPLY REMOVED`
- Summary drift when the total changes in a way not explained by new reviews in the 30-review window
- Reply-count drift when the reply count changes without a visible reply event

Alerts contain at most 10 event lines, followed by the number omitted. State keeps older seen review ids so a review moving out of and later back into the window is not reported as new.

Before polling, the Worker reads the JWT's expiry and does not use an expired token. If the portal rejects the token anyway (HTTP 401), the Worker signs in once and retries once; if the portal asks for a code, it waits for your reply as described in [Sign-in codes](#sign-in-codes). Any other poll failure fails that run without signing in, because every sign-in can email a code. It never loops on sign-in, also because the portal returns the same HTTP 200 `Left` envelope for bad credentials and rate limiting. After an unrecoverable failure, it sends one portal-unreachable alert and writes an independent `auth_broken` latch, even if the initial state has not been seeded yet. Repeated failures stay quiet. The next success clears the latch and sends one recovery alert. If that recovery is the first successful run, the review snapshot is still seeded without a review-change alert.

## Troubleshooting

### signIn returned Left

A `Left` response does not prove the password is wrong. The portal also uses it for rate limiting. Confirm `PORTAL_EMAIL` and `PORTAL_PASSWORD`, then wait at least 10 minutes before trying again. Watch `npx wrangler tail` for the procedure and error category. The Worker makes only one fresh login attempt per recovery cycle, so it will not create a login storm.

### I keep getting sign-in code emails

Each email is one sign-in. The Worker signs in at most once per pending code, so a steady stream usually means an older deployment without code support is still running, or several deployments share one portal account. Run `npx wrangler deployments list` for every copy, and check that the deployed code includes `src/bot.ts`.

### Replying with the code does nothing

Check the webhook with `curl -s "https://api.telegram.org/bot$BOT_TOKEN/getWebhookInfo"`. The `url` must end in `/telegram`, and `last_error_message` shows a 401 when the Worker's `TELEGRAM_WEBHOOK_SECRET` differs from the `secret_token` given to `setWebhook`. Replies from any chat other than `TELEGRAM_CHAT_ID` are ignored by design. If the bot answers "Code not accepted" and says the code expired, send `/login` for a new one.

### No dApps found

Confirm that the login belongs to the publisher account that owns the dApp. If the portal lists it but auto-discovery does not, set its id explicitly as `DAPP_ID` in `wrangler.jsonc` and redeploy.

### Authentication fails and the credentials look correct

A secret may be set but empty. `wrangler secret put` accepts empty input and still reports success, and secrets are write-only, so there is no way to read one back and check it. An empty `PORTAL_PASSWORD` produces the same `Left` response as a wrong one. If you piped a value in from a script or a paste that may have been truncated, set the secret again interactively and watch for the prompt to accept a non-empty value:

```bash
npx wrangler secret put PORTAL_PASSWORD
```

If you script the upload, assert the value is non-empty before piping it, not after.

### Multiple dApps found

Run `npx wrangler tail`, wait for a poll, and copy the intended id from the logged `name=id` list into `DAPP_ID`. Redeploy after changing the variable.

### Telegram returns HTTP 400

The bot token was accepted, but the request data was not. The usual cause is a wrong chat id or a bot that has not been added to the target group. Ask @getmyid_bot for the id again and make sure a group id keeps its leading minus sign.

### Telegram returns HTTP 401

The bot token is invalid or has been revoked. Ask @BotFather for the current token and update it:

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
```

### KV binding is missing

An error mentioning `REVIEW_WATCH` usually means the namespace was not created, its id was not pasted into `wrangler.jsonc`, or the binding name was changed. The binding must be named exactly `REVIEW_WATCH`. Create it, update the id, and deploy again.

### I got an alert storm

Check that every deploy points to the same production KV namespace. Replacing the namespace, deleting the `state` key, or switching environments loses change history. A completely missing or unreadable state normally seeds silently, but a partially replaced state can make reviews look new. Stop forced runs, restore the intended KV binding, allow one run to settle, and inspect logs before triggering again. At the default 20-minute cadence, KV eventual consistency can at worst repeat a recent alert briefly; persistent repeats indicate a binding or state problem.

## Cost and limits

The cron expression runs 3 times per hour:

```text
3 runs/hour × 24 hours/day = 72 Worker invocations/day
72 / 100,000 free requests/day = 0.072% of the daily request allowance
```

An ordinary auto-discovered poll uses `listDapps` plus three review pages and, only when needed, one Telegram call. That is no more than five external subrequests. KV stores up to four small values named `state`, `jwt`, `auth_broken`, and `signin_challenge`. This workload is comfortably inside the Workers and KV free tiers. Cloudflare can change its limits, so check its current pricing page if you substantially change the schedule.

## Trust model

This is not a hosted service. There are no project accounts, telemetry, analytics, third-party scripts, or operator-controlled servers. The code runs in your Cloudflare account. Your portal password, Telegram bot token, Telegram webhook secret, optional portal JWT, and trigger token live in Cloudflare's secret store. Review state, the cached bearer token, the portal-outage latch, and any pending sign-in challenge live in your KV namespace. Sign-in codes travel from your Telegram chat to the Worker over the webhook and are not stored. The public status route exposes only information already public in the dApp Store and never echoes configuration or tokens.

Use this only with your own publisher account. Review the source and Cloudflare's secret-storage terms before deploying credentials.

## Development

Unit tests use Vitest with standard mocked `fetch`; no Cloudflare login, Miniflare, or Workers test pool is required:

```bash
npm install
npm run typecheck
npm test
```

CI runs install, typecheck, and tests on pushes and pull requests. There is intentionally no deploy workflow because it would require a Cloudflare API token in GitHub secrets. If you want continuous deployment, add a separate workflow that runs `npm ci` and `npm run deploy`, and configure `CLOUDFLARE_API_TOKEN` plus `CLOUDFLARE_ACCOUNT_ID` as repository secrets.

A Docker/Python variant of the same idea also exists if you prefer to run the watcher on your own machine or server.

## License

MIT
