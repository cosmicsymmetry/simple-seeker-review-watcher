import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleTelegramUpdate, type BotDependencies } from "../src/bot";
import type { Env, SignInChallenge } from "../src/types";

function harness() {
  let challenge: SignInChallenge | null = null;
  let jwt: string | null = null;
  let authBroken = true;
  const replies: string[] = [];
  const deferred: Array<Promise<unknown>> = [];
  const deps: BotDependencies = {
    loadChallenge: vi.fn(async () => challenge),
    saveChallenge: vi.fn(async (_kv, next) => {
      challenge = next;
    }),
    clearChallenge: vi.fn(async () => {
      challenge = null;
    }),
    loadJwt: vi.fn(async () => jwt),
    saveJwt: vi.fn(async (_kv, next) => {
      jwt = next;
    }),
    loadAuthBroken: vi.fn(async () => authBroken),
    saveAuthBroken: vi.fn(async (_kv, next) => {
      authBroken = next;
    }),
    loadLastRun: vi.fn(async () => "2026-11-08T17:40:00.000Z"),
    startSignIn: vi.fn(async () => ({ kind: "code" as const, challengeToken: "new-challenge" })),
    verifySignInCode: vi.fn(async () => "verified-jwt"),
    reply: vi.fn(async (_env, text) => {
      replies.push(text);
    }),
    runPoll: vi.fn(async () => ({ ok: true })),
    now: () => new Date("2026-12-02T09:00:00.000Z"),
  };
  const env: Env = {
    REVIEW_WATCH: {} as KVNamespace,
    PORTAL_EMAIL: "publisher@example.com",
    PORTAL_PASSWORD: "password",
    TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_CHAT_ID: "295",
  };
  const send = (text: string, chatId: number | string = 295) =>
    handleTelegramUpdate(env, { message: { chat: { id: chatId }, text } }, (work) => {
      deferred.push(work);
    }, deps);
  return {
    deps,
    env,
    send,
    replies,
    deferred,
    getChallenge: () => challenge,
    setChallenge: (next: SignInChallenge | null) => {
      challenge = next;
    },
    getJwt: () => jwt,
    getAuthBroken: () => authBroken,
  };
}

describe("telegram bot", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => undefined));

  it("ignores messages from any other chat", async () => {
    const h = harness();
    await h.send("/login", 999);
    expect(h.deps.startSignIn).not.toHaveBeenCalled();
    expect(h.replies).toEqual([]);
  });

  it("verifies a code against the pending challenge and resumes polling", async () => {
    const h = harness();
    h.setChallenge({ challengeToken: "ch-1", requestedAt: "2026-12-02T08:00:00.000Z" });
    await h.send("123 456");
    expect(h.deps.verifySignInCode).toHaveBeenCalledWith("ch-1", "123456");
    expect(h.getJwt()).toBe("verified-jwt");
    expect(h.getChallenge()).toBeNull();
    expect(h.replies[0]).toMatch(/^Signed in/);
    expect(h.deferred).toHaveLength(1);
    expect(h.deps.runPoll).toHaveBeenCalledWith(h.env);
  });

  it("keeps the challenge when a code is rejected", async () => {
    const h = harness();
    h.setChallenge({ challengeToken: "ch-1", requestedAt: "2026-12-02T08:00:00.000Z" });
    vi.mocked(h.deps.verifySignInCode).mockRejectedValue(new Error("Incorrect code."));
    await h.send("000000");
    expect(h.getChallenge()?.challengeToken).toBe("ch-1");
    expect(h.getJwt()).toBeNull();
    expect(h.replies[0]).toContain("Incorrect code.");
    expect(h.deps.runPoll).not.toHaveBeenCalled();
  });

  it("explains when a code arrives with nothing pending", async () => {
    const h = harness();
    await h.send("123456");
    expect(h.deps.verifySignInCode).not.toHaveBeenCalled();
    expect(h.replies[0]).toContain("/login");
  });

  it("/login stores a new challenge and says where the code went", async () => {
    const h = harness();
    await h.send("/login");
    expect(h.getChallenge()).toEqual({
      challengeToken: "new-challenge",
      requestedAt: "2026-12-02T09:00:00.000Z",
    });
    expect(h.replies[0]).toContain("publisher@example.com");
  });

  it("/login refuses a second email within a minute", async () => {
    const h = harness();
    h.setChallenge({ challengeToken: "ch", requestedAt: "2026-12-02T08:59:30.000Z" });
    await h.send("/login");
    expect(h.deps.startSignIn).not.toHaveBeenCalled();
    expect(h.getChallenge()?.challengeToken).toBe("ch");
  });

  it("/status reports without touching the portal", async () => {
    const h = harness();
    await h.send("/status");
    expect(h.deps.startSignIn).not.toHaveBeenCalled();
    expect(h.replies[0]).toContain("token: none");
    expect(h.replies[0]).toContain("alerts paused by auth failure: yes");
  });

  it("answers anything else with help", async () => {
    const h = harness();
    await h.send("hello");
    expect(h.replies[0]).toContain("/login");
  });
});
