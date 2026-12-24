/**
 * Bounded retries for xAI/Grok `resource-exhausted` and HTTP 429 responses.
 *
 * The Grok CLI surfaces team and ramp limits as a failed process, not as a
 * header the adapter can read directly. Retry-After is taken from that text
 * when the CLI includes it. There is no new agent config: the constants below
 * are the whole policy.
 */

export const GROK_RATE_LIMIT_MAX_RETRIES = 5;
export const GROK_RATE_LIMIT_BASE_DELAY_MS = 1_000;
export const GROK_RATE_LIMIT_MAX_DELAY_MS = 60_000;
export const GROK_RATE_LIMIT_JITTER_RATIO = 0.25;
/** Explicit Retry-After is honored above the backoff cap, but not without a bound. */
export const GROK_RATE_LIMIT_RETRY_AFTER_CAP_MS = 15 * 60 * 1000;
export const GROK_RATE_LIMIT_USAGE_WARN_PERCENT = 80;

export type GrokRateLimitKind = "team" | "ramp" | "unknown";

export interface GrokRateLimitHit {
  kind: GrokRateLimitKind;
  retryAfterMs: number | null;
  message: string;
}

export interface GrokRateLimitReport {
  exhausted: boolean;
  kind: GrokRateLimitKind | null;
  attempts: number;
  maxAttempts: number;
  retryAfterMs: number | null;
  retryNotBefore: string | null;
  message: string | null;
  alerts: string[];
}

export interface GrokRateLimitAttempt {
  proc: {
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
  };
  parsed: { errorMessage: string | null };
}

const RATE_LIMIT_RE = /resource[-_\s]?exhausted|\btoo many requests\b|\brate limit exceeded\b|\b429\b|slow_down/i;
const RAMP_RE = /slow_down|ramp[-\s]?limit/i;
const TEAM_RE = /too many requests for team|\bteam\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const RETRY_AFTER_SECONDS_RE = /retry[-_\s]?after(?:[-_\s]?seconds)?["']?\s*[:=]\s*"?(\d+(?:\.\d+)?)/i;
const RETRY_AFTER_HTTP_DATE_RE = /retry-after:\s*([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}[^\n\r]*)/i;
const USAGE_PERCENT_RE = /(\d{1,3}(?:\.\d+)?)\s*%\s*(?:of\s+)?(?:your\s+)?(?:the\s+)?(?:rate\s+)?limit/i;

function clampRetryAfterMs(ms: number): number | null {
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.min(Math.round(ms), GROK_RATE_LIMIT_RETRY_AFTER_CAP_MS);
}

export function parseGrokRetryAfterMs(text: string, nowMs = Date.now()): number | null {
  const seconds = RETRY_AFTER_SECONDS_RE.exec(text);
  if (seconds) {
    const value = Number(seconds[1]);
    if (Number.isFinite(value)) return clampRetryAfterMs(value * 1000);
  }
  const httpDate = RETRY_AFTER_HTTP_DATE_RE.exec(text);
  if (httpDate) {
    const at = Date.parse(httpDate[1] ?? "");
    if (Number.isFinite(at)) return clampRetryAfterMs(Math.max(0, at - nowMs));
  }
  return null;
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  return line.slice(0, 240);
}

export function classifyGrokRateLimit(input: {
  stdout: string;
  stderr: string;
  errorMessage?: string | null;
}): GrokRateLimitHit | null {
  const text = [input.errorMessage ?? "", input.stdout, input.stderr].filter(Boolean).join("\n");
  if (!RATE_LIMIT_RE.test(text)) return null;
  const kind: GrokRateLimitKind = RAMP_RE.test(text) ? "ramp" : TEAM_RE.test(text) ? "team" : "unknown";
  return {
    kind,
    retryAfterMs: parseGrokRetryAfterMs(text),
    message: firstLine(input.errorMessage?.trim() || input.stderr || input.stdout),
  };
}

export function grokUsageApproach(text: string, threshold = GROK_RATE_LIMIT_USAGE_WARN_PERCENT): number | null {
  const match = USAGE_PERCENT_RE.exec(text);
  if (!match) return null;
  const used = Number(match[1]);
  if (!Number.isFinite(used) || used < threshold || used > 1000) return null;
  return used;
}

/** Exponential backoff with ±25% jitter, then at least the provider Retry-After. */
export function grokRateLimitDelayMs(input: {
  retryIndex: number;
  retryAfterMs: number | null;
  random?: () => number;
}): number {
  const retryIndex = Math.max(1, Math.floor(input.retryIndex));
  const exponential = Math.min(
    GROK_RATE_LIMIT_BASE_DELAY_MS * 2 ** (retryIndex - 1),
    GROK_RATE_LIMIT_MAX_DELAY_MS,
  );
  const random = input.random ?? Math.random;
  const unit = Math.min(1, Math.max(0, random()));
  const jitter = exponential * GROK_RATE_LIMIT_JITTER_RATIO * (unit * 2 - 1);
  const computed = Math.max(0, Math.round(exponential + jitter));
  const hinted = input.retryAfterMs ?? 0;
  return Math.max(computed, hinted);
}

export function formatGrokRateLimitAlert(input: {
  level: "alert" | "warning";
  event: "resource-exhausted" | "usage-approaching-tier";
  kind?: GrokRateLimitKind | null;
  attempt?: number;
  maxAttempts?: number;
  retryAfterMs?: number | null;
  delayMs?: number | null;
  usedPercent?: number | null;
}): string {
  const fields = [
    "level=" + input.level,
    "event=" + input.event,
    input.kind ? "kind=" + input.kind : null,
    input.attempt != null ? "attempt=" + input.attempt : null,
    input.maxAttempts != null ? "maxAttempts=" + input.maxAttempts : null,
    input.retryAfterMs != null ? "retryAfterMs=" + input.retryAfterMs : null,
    input.delayMs != null ? "delayMs=" + input.delayMs : null,
    input.usedPercent != null ? "usedPercent=" + input.usedPercent : null,
  ].filter(Boolean);
  return `[paperclip] grok rate-limit alert ${fields.join(" ")}`;
}

export function formatGrokRateLimitFailure(report: GrokRateLimitReport): string {
  const kind = report.kind ?? "unknown";
  const detail = report.message ? ` ${report.message}` : "";
  const next = report.retryNotBefore ? ` Next retry window: ${report.retryNotBefore}.` : "";
  return `Grok rate limit exhausted after ${report.attempts} attempts (${kind} limit).${detail}${next} No further automatic retries will run in this turn.`;
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error("The operation was aborted");
}

function attemptText(attempt: GrokRateLimitAttempt): string {
  return [attempt.parsed.errorMessage ?? "", attempt.proc.stdout, attempt.proc.stderr].join("\n");
}

function rateLimitFailure(attempt: GrokRateLimitAttempt): GrokRateLimitHit | null {
  if (attempt.proc.timedOut || attempt.proc.signal) return null;
  if ((attempt.proc.exitCode ?? 0) === 0) return null;
  return classifyGrokRateLimit({
    stdout: attempt.proc.stdout,
    stderr: attempt.proc.stderr,
    errorMessage: attempt.parsed.errorMessage,
  });
}

export async function retryGrokRateLimitedAttempt<T extends GrokRateLimitAttempt>(input: {
  attempt: T;
  run: () => Promise<T>;
  log: (line: string) => Promise<void>;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
  maxRetries?: number;
}): Promise<{ attempt: T; report: GrokRateLimitReport | null }> {
  const sleep = input.sleep ?? sleepMs;
  const now = input.now ?? Date.now;
  const maxRetries = input.maxRetries ?? GROK_RATE_LIMIT_MAX_RETRIES;
  const maxAttempts = maxRetries + 1;
  const alerts: string[] = [];
  let usageWarned = false;
  let attempt = input.attempt;
  let retries = 0;
  let lastDelayMs: number | null = null;
  let hit = rateLimitFailure(attempt);

  const noteUsage = async (current: T) => {
    if (usageWarned) return;
    const usedPercent = grokUsageApproach(attemptText(current));
    if (usedPercent == null) return;
    usageWarned = true;
    const line = formatGrokRateLimitAlert({
      level: "warning",
      event: "usage-approaching-tier",
      usedPercent,
    });
    alerts.push(line);
    await input.log(line);
  };

  await noteUsage(attempt);
  while (hit && retries < maxRetries) {
    retries += 1;
    const delayMs = grokRateLimitDelayMs({
      retryIndex: retries,
      retryAfterMs: hit.retryAfterMs,
      random: input.random,
    });
    lastDelayMs = delayMs;
    const line = formatGrokRateLimitAlert({
      level: "alert",
      event: "resource-exhausted",
      kind: hit.kind,
      attempt: retries,
      maxAttempts,
      retryAfterMs: hit.retryAfterMs,
      delayMs,
    });
    alerts.push(line);
    await input.log(line);
    input.signal?.throwIfAborted();
    await sleep(delayMs, input.signal);
    input.signal?.throwIfAborted();
    attempt = await input.run();
    hit = rateLimitFailure(attempt);
    await noteUsage(attempt);
  }

  if (!hit && alerts.length === 0) return { attempt, report: null };

  const exhausted = Boolean(hit);
  const waitMs = hit?.retryAfterMs ?? lastDelayMs;
  const retryNotBefore = exhausted && waitMs != null && waitMs > 0
    ? new Date(now() + waitMs).toISOString()
    : null;
  const report: GrokRateLimitReport = {
    exhausted,
    kind: hit?.kind ?? (alerts.length > 0 ? classifyFromAlerts(alerts) : null),
    attempts: retries + 1,
    maxAttempts,
    retryAfterMs: hit?.retryAfterMs ?? null,
    retryNotBefore,
    message: hit?.message ?? null,
    alerts,
  };
  if (exhausted) {
    const failure = formatGrokRateLimitFailure(report);
    alerts.push(failure);
    report.alerts = alerts;
    await input.log(failure);
  }
  return { attempt, report };
}

function classifyFromAlerts(alerts: string[]): GrokRateLimitKind | null {
  const joined = alerts.join("\n");
  if (/kind=ramp/.test(joined)) return "ramp";
  if (/kind=team/.test(joined)) return "team";
  if (/kind=unknown/.test(joined)) return "unknown";
  return null;
}
