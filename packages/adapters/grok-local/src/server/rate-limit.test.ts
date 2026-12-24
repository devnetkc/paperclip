import { describe, expect, it, vi } from "vitest";
import {
  GROK_RATE_LIMIT_BASE_DELAY_MS,
  GROK_RATE_LIMIT_MAX_DELAY_MS,
  GROK_RATE_LIMIT_RETRY_AFTER_CAP_MS,
  classifyGrokRateLimit,
  formatGrokRateLimitAlert,
  formatGrokRateLimitFailure,
  grokRateLimitDelayMs,
  grokUsageApproach,
  parseGrokRetryAfterMs,
  retryGrokRateLimitedAttempt,
  sleepMs,
} from "./rate-limit.js";

const TEAM_ERROR = "resource-exhausted: Too many requests for team 1b4c73b4-9542-4142-9e76-4a2faa441e2f and model grok-4.7";

function attempt(text: string, exitCode = 1) {
  return {
    proc: { exitCode, signal: null, timedOut: false, stdout: "", stderr: text },
    parsed: { errorMessage: text },
  };
}

describe("grok rate-limit classification", () => {
  it("classifies a team resource-exhausted error and reads Retry-After seconds", () => {
    const hit = classifyGrokRateLimit({
      stdout: "",
      stderr: `${TEAM_ERROR}\nretry-after: 12`,
      errorMessage: TEAM_ERROR,
    });
    expect(hit).toMatchObject({ kind: "team", retryAfterMs: 12_000 });
  });

  it("classifies a ramp slow_down ahead of a team id", () => {
    const hit = classifyGrokRateLimit({
      stdout: "",
      stderr: `429 {"code":"slow_down"} retry-after: 3 ${TEAM_ERROR}`,
    });
    expect(hit?.kind).toBe("ramp");
    expect(hit?.retryAfterMs).toBe(3_000);
  });

  it("ignores unrelated process failures", () => {
    expect(classifyGrokRateLimit({
      stdout: "session not found",
      stderr: "Grok exited with code 1",
    })).toBeNull();
  });

  it("parses an HTTP-date Retry-After from a fixed clock", () => {
    const now = Date.parse("2026-12-24T18:00:00.000Z");
    expect(parseGrokRetryAfterMs("retry-after: Wed, 24 Dec 2026 18:00:30 GMT", now)).toBe(30_000);
  });

  it("caps a huge Retry-After", () => {
    expect(parseGrokRetryAfterMs("retry-after: 999999")).toBe(GROK_RATE_LIMIT_RETRY_AFTER_CAP_MS);
  });
});

describe("grok rate-limit delay", () => {
  it("doubles the base delay and applies symmetric jitter", () => {
    expect(grokRateLimitDelayMs({ retryIndex: 1, retryAfterMs: null, random: () => 0.5 }))
      .toBe(GROK_RATE_LIMIT_BASE_DELAY_MS);
    expect(grokRateLimitDelayMs({ retryIndex: 1, retryAfterMs: null, random: () => 0 }))
      .toBe(750);
    expect(grokRateLimitDelayMs({ retryIndex: 3, retryAfterMs: null, random: () => 0.5 }))
      .toBe(4_000);
  });

  it("waits at least Retry-After and caps the exponential term", () => {
    expect(grokRateLimitDelayMs({ retryIndex: 1, retryAfterMs: 90_000, random: () => 0.5 }))
      .toBe(90_000);
    expect(grokRateLimitDelayMs({ retryIndex: 12, retryAfterMs: null, random: () => 0.5 }))
      .toBe(GROK_RATE_LIMIT_MAX_DELAY_MS);
  });

  it("warns only as usage approaches the tier", () => {
    expect(grokUsageApproach("usage is 79% of your rate limit")).toBeNull();
    expect(grokUsageApproach("usage is 80% of your rate limit")).toBe(80);
    expect(grokUsageApproach("no quota figure")).toBeNull();
  });
});

describe("grok rate-limit retry loop", () => {
  it("retries a resource-exhausted failure, fires the alert, and stops when the next attempt succeeds", async () => {
    const logs: string[] = [];
    const run = vi.fn(async () => attempt("", 0));
    const sleep = vi.fn(async () => {});
    const result = await retryGrokRateLimitedAttempt({
      attempt: attempt(`${TEAM_ERROR}\nretry-after: 2`),
      run,
      log: async (line) => { logs.push(line); },
      sleep,
      random: () => 0.5,
      now: () => Date.parse("2026-12-24T18:00:00.000Z"),
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2_000, undefined);
    expect(logs.some((line) => line.includes("event=resource-exhausted") && line.includes("kind=team"))).toBe(true);
    expect(result.report?.exhausted).toBe(false);
    expect(result.attempt.proc.exitCode).toBe(0);
  });

  it("reports a clear failure after the retry budget is spent", async () => {
    const logs: string[] = [];
    const result = await retryGrokRateLimitedAttempt({
      attempt: attempt(TEAM_ERROR),
      run: async () => attempt(TEAM_ERROR),
      log: async (line) => { logs.push(line); },
      sleep: async () => {},
      random: () => 0.5,
      now: () => Date.parse("2026-12-24T18:00:00.000Z"),
      maxRetries: 2,
    });
    expect(result.report).toMatchObject({
      exhausted: true,
      kind: "team",
      attempts: 3,
      maxAttempts: 3,
      retryNotBefore: "2026-12-24T18:00:02.000Z",
    });
    expect(formatGrokRateLimitFailure(result.report!)).toContain("exhausted after 3 attempts");
    expect(logs.some((line) => line.startsWith("Grok rate limit exhausted"))).toBe(true);
    expect(formatGrokRateLimitAlert({
      level: "alert",
      event: "resource-exhausted",
      kind: "team",
      attempt: 1,
      maxAttempts: 3,
    })).toContain("[paperclip] grok rate-limit alert");
  });

  it("warns when a successful run reports usage near the tier limit", async () => {
    const logs: string[] = [];
    const result = await retryGrokRateLimitedAttempt({
      attempt: attempt("notice: 92% of your rate limit", 0),
      run: async () => attempt("", 0),
      log: async (line) => { logs.push(line); },
      sleep: async () => {},
    });
    expect(result.report?.exhausted).toBe(false);
    expect(logs).toEqual([
      "[paperclip] grok rate-limit alert level=warning event=usage-approaching-tier usedPercent=92",
    ]);
  });

  it("does not retry a timeout or an unrelated failure", async () => {
    const run = vi.fn(async () => attempt("nope"));
    const timedOut = {
      proc: { exitCode: null, signal: null, timedOut: true, stdout: "", stderr: TEAM_ERROR },
      parsed: { errorMessage: TEAM_ERROR },
    };
    const timeoutResult = await retryGrokRateLimitedAttempt({
      attempt: timedOut,
      run,
      log: async () => {},
      sleep: async () => {},
    });
    expect(run).not.toHaveBeenCalled();
    expect(timeoutResult.report).toBeNull();

    const other = await retryGrokRateLimitedAttempt({
      attempt: attempt("session not found"),
      run,
      log: async () => {},
      sleep: async () => {},
    });
    expect(run).not.toHaveBeenCalled();
    expect(other.report).toBeNull();
  });
});

describe("sleepMs", () => {
  it("resolves immediately for a non-positive delay and rejects when already aborted", async () => {
    await expect(sleepMs(0)).resolves.toBeUndefined();
    const controller = new AbortController();
    controller.abort();
    await expect(sleepMs(1_000, controller.signal)).rejects.toThrow(/aborted/i);
  });
});
