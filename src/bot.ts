import { CODE_NEEDED_TITLE, codeNeededBody, errorDescription, log } from "./util";
import { jwtExpiry, jwtUsable, startSignIn, verifySignInCode, type SignInResult } from "./portal";
import {
  clearChallenge,
  loadAuthBroken,
  loadChallenge,
  loadJwt,
  loadState,
  saveAuthBroken,
  saveChallenge,
  saveJwt,
} from "./state";
import { sendTelegram } from "./telegram";
import type { Env, SignInChallenge } from "./types";

/** Don't let a double-tapped /login send two emails. */
export const LOGIN_COOLDOWN_MS = 60_000;

const HELP =
  "Reply with the 6-digit code from the portal email to sign in.\n" +
  "/login – email a new sign-in code\n" +
  "/status – token and last-run status";

export interface BotDependencies {
  loadChallenge: (kv: KVNamespace) => Promise<SignInChallenge | null>;
  saveChallenge: (kv: KVNamespace, challenge: SignInChallenge) => Promise<void>;
  clearChallenge: (kv: KVNamespace) => Promise<void>;
  loadJwt: (kv: KVNamespace) => Promise<string | null>;
  saveJwt: (kv: KVNamespace, jwt: string) => Promise<void>;
  loadAuthBroken: (kv: KVNamespace) => Promise<boolean>;
  saveAuthBroken: (kv: KVNamespace, broken: boolean) => Promise<void>;
  loadLastRun: (kv: KVNamespace) => Promise<string | null>;
  startSignIn: (email: string | undefined, password: string | undefined) => Promise<SignInResult>;
  verifySignInCode: (challengeToken: string, code: string) => Promise<string>;
  reply: (env: Env, text: string) => Promise<void>;
  /** Supplied by index.ts (a direct import would be circular). */
  runPoll: (env: Env) => Promise<unknown>;
  now: () => Date;
}

const defaultBotDependencies: BotDependencies = {
  loadChallenge,
  saveChallenge,
  clearChallenge,
  loadJwt,
  saveJwt,
  loadAuthBroken,
  saveAuthBroken,
  loadLastRun: async (kv) => (await loadState(kv)).lastRun,
  startSignIn,
  verifySignInCode,
  reply: async (env, text) => {
    try {
      await sendTelegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, "Seeker Review Watch", text);
    } catch (error) {
      log(`telegram reply failed (${error instanceof Error ? error.name : typeof error})`);
    }
  },
  runPoll: async () => {
    throw new Error("runPoll was not supplied");
  },
  now: () => new Date(),
};

interface TelegramMessage {
  chat?: { id?: number | string };
  text?: string;
}

function expiryText(jwt: string): string {
  const expiry = jwtExpiry(jwt);
  return expiry === null ? "unknown expiry" : `valid until ${new Date(expiry).toISOString()}`;
}

/**
 * Handles one webhook update. Only messages from TELEGRAM_CHAT_ID are acted on;
 * everything else is dropped silently.
 */
export async function handleTelegramUpdate(
  env: Env,
  update: unknown,
  defer: (work: Promise<unknown>) => void,
  overrides: Partial<BotDependencies> = {},
): Promise<void> {
  const deps: BotDependencies = { ...defaultBotDependencies, ...overrides };
  const message = (update as { message?: TelegramMessage } | null)?.message;
  if (!message || !env.TELEGRAM_CHAT_ID) return;
  if (String(message.chat?.id) !== String(env.TELEGRAM_CHAT_ID)) return;

  const text = (message.text || "").trim();
  const command = text.split(/[\s@]/)[0].toLowerCase();
  const digits = text.replace(/[\s-]/g, "");

  if (/^\d{6}$/.test(digits)) return submitCode(env, digits, defer, deps);
  if (command === "/login") return requestCode(env, deps);
  if (command === "/status") return reportStatus(env, deps);
  return deps.reply(env, HELP);
}

async function submitCode(
  env: Env,
  code: string,
  defer: (work: Promise<unknown>) => void,
  deps: BotDependencies,
): Promise<void> {
  const pending = await deps.loadChallenge(env.REVIEW_WATCH);
  if (!pending) {
    return deps.reply(env, "No sign-in is waiting for a code. Send /login to request one.");
  }

  let jwt: string;
  try {
    jwt = await deps.verifySignInCode(pending.challengeToken, code);
  } catch (error) {
    log(`verifySignInCode failed: ${errorDescription(error)}`, deps.now);
    return deps.reply(
      env,
      `Code not accepted (${errorDescription(error)}).\nCheck the email and reply again, or send /login for a new code.`,
    );
  }

  await deps.saveJwt(env.REVIEW_WATCH, jwt);
  await deps.clearChallenge(env.REVIEW_WATCH);
  log("sign-in code accepted; token saved", deps.now);
  await deps.reply(env, `Signed in, token ${expiryText(jwt)}. Checking reviews now.`);
  // runPoll sees the auth latch and sends "portal access recovered" itself.
  defer(deps.runPoll(env));
}

async function requestCode(env: Env, deps: BotDependencies): Promise<void> {
  if (!env.PORTAL_EMAIL || !env.PORTAL_PASSWORD) {
    return deps.reply(env, "PORTAL_EMAIL and PORTAL_PASSWORD are not configured on the worker.");
  }

  const pending = await deps.loadChallenge(env.REVIEW_WATCH);
  if (pending) {
    const age = deps.now().getTime() - Date.parse(pending.requestedAt);
    if (age >= 0 && age < LOGIN_COOLDOWN_MS) {
      return deps.reply(env, "A code was sent less than a minute ago. Reply with that one.");
    }
  }

  let result: SignInResult;
  try {
    result = await deps.startSignIn(env.PORTAL_EMAIL, env.PORTAL_PASSWORD);
  } catch (error) {
    log(`manual signIn failed: ${errorDescription(error)}`, deps.now);
    return deps.reply(env, `Sign-in failed: ${errorDescription(error)}`);
  }

  if (result.kind === "jwt") {
    await deps.saveJwt(env.REVIEW_WATCH, result.jwt);
    await deps.clearChallenge(env.REVIEW_WATCH);
    return deps.reply(env, `Signed in without a code, token ${expiryText(result.jwt)}.`);
  }

  await deps.saveChallenge(env.REVIEW_WATCH, {
    challengeToken: result.challengeToken,
    requestedAt: deps.now().toISOString(),
  });
  await deps.saveAuthBroken(env.REVIEW_WATCH, true);
  log("manual signIn: portal emailed a code", deps.now);
  return deps.reply(env, `${CODE_NEEDED_TITLE}\n\n${codeNeededBody(env.PORTAL_EMAIL)}`);
}

async function reportStatus(env: Env, deps: BotDependencies): Promise<void> {
  const [jwt, pending, authBroken, lastRun] = await Promise.all([
    deps.loadJwt(env.REVIEW_WATCH),
    deps.loadChallenge(env.REVIEW_WATCH),
    deps.loadAuthBroken(env.REVIEW_WATCH),
    deps.loadLastRun(env.REVIEW_WATCH),
  ]);
  const now = deps.now();
  const token = !jwt
    ? "none"
    : `${jwtUsable(jwt, now) ? "usable" : "EXPIRED"}, ${expiryText(jwt)}`;
  const lines = [
    `token: ${token}`,
    `waiting for code: ${pending ? `yes, requested ${pending.requestedAt}` : "no"}`,
    `alerts paused by auth failure: ${authBroken ? "yes" : "no"}`,
    `last successful poll: ${lastRun || "never"}`,
  ];
  return deps.reply(env, lines.join("\n"));
}
