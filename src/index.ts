import { deriveChanges, formatAlert } from "./diff";
import { AuthError, DappError, jwtUsable, pollPortal, startSignIn, type SignInResult } from "./portal";
import { handleTelegramUpdate } from "./bot";
import { CODE_NEEDED_TITLE, codeNeededBody, errorDescription, log } from "./util";

export { log, errorDescription };
import {
  clearJwt,
  loadAuthBroken,
  loadChallenge,
  loadJwt,
  loadState,
  saveAuthBroken,
  saveChallenge,
  saveJwt,
  saveState,
} from "./state";
import { sendTelegram, TelegramError } from "./telegram";
import type { Env, PollResult, ReviewState, SignInChallenge, StateRecord } from "./types";

export interface RunOutcome {
  ok: boolean;
  awaitingCode?: boolean;
  seeded?: boolean;
  eventCount?: number;
}

export interface RunDependencies {
  loadState: (kv: KVNamespace) => Promise<StateRecord>;
  saveState: (kv: KVNamespace, state: ReviewState, lastRun: string | null) => Promise<void>;
  loadAuthBroken: (kv: KVNamespace) => Promise<boolean>;
  saveAuthBroken: (kv: KVNamespace, broken: boolean) => Promise<void>;
  loadJwt: (kv: KVNamespace) => Promise<string | null>;
  saveJwt: (kv: KVNamespace, jwt: string) => Promise<void>;
  clearJwt: (kv: KVNamespace) => Promise<void>;
  loadChallenge: (kv: KVNamespace) => Promise<SignInChallenge | null>;
  saveChallenge: (kv: KVNamespace, challenge: SignInChallenge) => Promise<void>;
  startSignIn: (email: string | undefined, password: string | undefined) => Promise<SignInResult>;
  pollPortal: (env: Pick<Env, "DAPP_ID">, jwt: string) => Promise<PollResult>;
  notify: (
    token: string | undefined,
    chatId: string | undefined,
    title: string,
    body: string,
  ) => Promise<boolean>;
  now: () => Date;
}

const defaultDependencies: RunDependencies = {
  loadState,
  saveState,
  loadAuthBroken,
  saveAuthBroken,
  loadJwt,
  saveJwt,
  clearJwt,
  loadChallenge,
  saveChallenge,
  startSignIn,
  pollPortal,
  notify: sendTelegram,
  now: () => new Date(),
};

export async function notifySafely(
  env: Env,
  title: string,
  body: string,
  deps: RunDependencies,
): Promise<void> {
  try {
    const sent = await deps.notify(
      env.TELEGRAM_BOT_TOKEN,
      env.TELEGRAM_CHAT_ID,
      title,
      body,
    );
    if (!sent) log("notification skipped: Telegram secrets are not both configured", deps.now);
  } catch (error) {
    // Telegram's URL contains the bot token, so log only class/status, never
    // an exception message or response body that might echo the URL.
    if (error instanceof TelegramError) {
      log(
        `telegram failed (${error.name}${error.status === null ? "" : `, HTTP ${error.status}`})`,
        deps.now,
      );
    } else {
      const type = error instanceof Error ? error.name : typeof error;
      log(`telegram failed (${type})`, deps.now);
    }
  }
}

async function markPollFailure(
  env: Env,
  authBroken: boolean,
  error: unknown,
  haveCredentials: boolean,
  deps: RunDependencies,
): Promise<RunOutcome> {
  if (!authBroken) {
    const hint = haveCredentials
      ? "Sign-in or polling failed. Check PORTAL_EMAIL and PORTAL_PASSWORD, or the portal may be down or rate-limited. Send /login to retry the sign-in."
      : "Set PORTAL_EMAIL and PORTAL_PASSWORD so the token can refresh, or provide a fresh PORTAL_JWT.";
    await notifySafely(
      env,
      "Seeker Review Watch: portal unreachable",
      `${errorDescription(error)}\n${hint}`,
      deps,
    );
    await deps.saveAuthBroken(env.REVIEW_WATCH, true);
  }
  log(`poll failed after self-heal attempt: ${errorDescription(error)}`, deps.now);
  return { ok: false };
}

/**
 * Returns a usable JWT, or the outcome to end the run with. Signs in at most
 * once per pending challenge: every signIn can email a code, so while one is
 * waiting for its code the cron never asks again (/login in Telegram does).
 */
async function obtainJwt(
  env: Env,
  authBroken: boolean,
  deps: RunDependencies,
): Promise<string | RunOutcome> {
  const haveCredentials = Boolean(env.PORTAL_EMAIL && env.PORTAL_PASSWORD);
  if (!haveCredentials) {
    const error = new AuthError("no usable portal token and no credentials to sign in");
    return markPollFailure(env, authBroken, error, false, deps);
  }

  const pending = await deps.loadChallenge(env.REVIEW_WATCH);
  if (pending) {
    log(`waiting for the sign-in code requested at ${pending.requestedAt}`, deps.now);
    return { ok: false, awaitingCode: true };
  }

  let result: SignInResult;
  try {
    log("no usable token; signing in", deps.now);
    result = await deps.startSignIn(env.PORTAL_EMAIL, env.PORTAL_PASSWORD);
  } catch (error) {
    return markPollFailure(env, authBroken, error, true, deps);
  }

  if (result.kind === "jwt") {
    await deps.saveJwt(env.REVIEW_WATCH, result.jwt);
    return result.jwt;
  }

  await deps.saveChallenge(env.REVIEW_WATCH, {
    challengeToken: result.challengeToken,
    requestedAt: deps.now().toISOString(),
  });
  await deps.saveAuthBroken(env.REVIEW_WATCH, true);
  await notifySafely(env, CODE_NEEDED_TITLE, codeNeededBody(env.PORTAL_EMAIL), deps);
  log("portal emailed a sign-in code; waiting for it in Telegram", deps.now);
  return { ok: false, awaitingCode: true };
}

export async function runPoll(
  env: Env,
  overrides: Partial<RunDependencies> = {},
): Promise<RunOutcome> {
  const deps: RunDependencies = { ...defaultDependencies, ...overrides };
  const [record, authBroken] = await Promise.all([
    deps.loadState(env.REVIEW_WATCH),
    deps.loadAuthBroken(env.REVIEW_WATCH),
  ]);
  const haveCredentials = Boolean(env.PORTAL_EMAIL && env.PORTAL_PASSWORD);
  const now = deps.now();

  let jwt: string;
  try {
    const cached = await deps.loadJwt(env.REVIEW_WATCH);
    if (cached && jwtUsable(cached, now)) {
      jwt = cached;
    } else if (env.PORTAL_JWT && jwtUsable(env.PORTAL_JWT, now)) {
      jwt = env.PORTAL_JWT;
    } else {
      const obtained = await obtainJwt(env, authBroken, deps);
      if (typeof obtained !== "string") return obtained;
      jwt = obtained;
    }
  } catch (error) {
    return markPollFailure(env, authBroken, error, haveCredentials, deps);
  }

  let result: PollResult;
  try {
    result = await deps.pollPortal(env, jwt);
  } catch (firstError) {
    // Only a rejected token earns a new sign-in: each one can email a code, so
    // outages and rate limits just fail this run and the next cron tries again.
    if (!(firstError instanceof AuthError) || !haveCredentials) {
      return markPollFailure(env, authBroken, firstError, haveCredentials, deps);
    }

    log(`portal rejected the token (${errorDescription(firstError)}); signing in again`, deps.now);
    await deps.clearJwt(env.REVIEW_WATCH);
    const obtained = await obtainJwt(env, authBroken, deps);
    if (typeof obtained !== "string") return obtained;
    try {
      result = await deps.pollPortal(env, obtained);
      log("re-login succeeded; token refreshed", deps.now);
    } catch (retryError) {
      return markPollFailure(env, authBroken, retryError, haveCredentials, deps);
    }
  }

  const diff = deriveChanges(record.state, result.summary, result.reviews);

  if (authBroken) {
    await deps.saveAuthBroken(env.REVIEW_WATCH, false);
    await notifySafely(
      env,
      "Seeker Review Watch: portal access recovered",
      "Polling resumed.",
      deps,
    );
  }

  if (diff.seeded) {
    log(
      `seeded state: ${diff.state.summary_total} total reviews, window of ${Object.keys(diff.state.seen).length}`,
      deps.now,
    );
  } else if (diff.events.length > 0) {
    const alert = formatAlert(diff.events, result.summary.rating);
    await notifySafely(env, alert.title, alert.body, deps);
  } else {
    log(
      `no changes (${diff.state.summary_total} total, ${diff.state.reply_count} replies)`,
      deps.now,
    );
  }

  await deps.saveState(env.REVIEW_WATCH, diff.state, deps.now().toISOString());
  return { ok: true, seeded: diff.seeded, eventCount: diff.events.length };
}

export async function runScheduled(
  env: Env,
  poll: (env: Env) => Promise<RunOutcome> = runPoll,
): Promise<void> {
  try {
    await poll(env);
  } catch (error) {
    // Cron invocations must settle normally. Manual runs retain a non-2xx
    // response so unexpected failures remain visible to callers.
    log(`scheduled run caught: ${errorDescription(error)}`);
  }
}

async function statusResponse(env: Env): Promise<Response> {
  const record = await loadState(env.REVIEW_WATCH);
  const state = record.state;
  const lines = [
    "simple-seeker-review-watcher",
    `last run: ${record.lastRun || "never"}`,
    `total reviews: ${state?.summary_total ?? "unknown"}`,
    `average rating: ${state?.rating ?? "unknown"}`,
  ];
  return new Response(`${lines.join("\n")}\n`, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

export default {
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(runScheduled(env));
  },

  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") return statusResponse(env);

    if (request.method === "POST" && url.pathname === "/telegram") {
      if (!env.TELEGRAM_WEBHOOK_SECRET) return new Response("Not found\n", { status: 404 });
      if (request.headers.get("x-telegram-bot-api-secret-token") !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized\n", { status: 401 });
      }
      let update: unknown;
      try {
        update = await request.json();
      } catch {
        return new Response("ok\n");
      }
      try {
        await handleTelegramUpdate(
          env,
          update,
          (work) => {
            if (ctx) ctx.waitUntil(work);
          },
          { runPoll: (target) => runPoll(target) },
        );
      } catch (error) {
        log(`telegram update caught: ${errorDescription(error)}`);
      }
      // Always 200: a non-2xx makes Telegram redeliver the same update.
      return new Response("ok\n");
    }

    if (request.method === "POST" && url.pathname === "/run") {
      if (!env.TRIGGER_TOKEN) return new Response("Not found\n", { status: 404 });
      if (request.headers.get("authorization") !== `Bearer ${env.TRIGGER_TOKEN}`) {
        return new Response("Unauthorized\n", { status: 401 });
      }
      try {
        const outcome = await runPoll(env);
        return Response.json(outcome, { status: outcome.ok ? 200 : 503 });
      } catch (error) {
        log(`manual run caught: ${errorDescription(error)}`);
        return Response.json({ ok: false }, { status: 500 });
      }
    }

    return new Response("Not found\n", { status: 404 });
  },
};
