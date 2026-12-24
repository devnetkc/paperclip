---
title: Grok
summary: Grok CLI local adapter, including rate-limit retries
---

The `grok_local` adapter runs the Grok CLI for a Paperclip agent. Grok 4.7 agents, including Grok Consultant · grok-7, use this adapter with `model` set to `grok-4.7`.

## Rate limits

xAI limits each model by requests per second and tokens per minute. The tier follows cumulative API spend and is visible in the Grok Console, not in this adapter. A burst can also hit a ramp limit. Either limit fails the CLI process with `resource-exhausted` or HTTP 429. Ramp limits include `"code":"slow_down"` and a `retry-after` hint when the CLI prints one.

The adapter treats that failure as retryable inside the same run:

- Up to 5 retries after the first attempt (6 attempts total).
- Wait `min(1s * 2^(retry-1), 60s)`, then add ±25% jitter.
- If the failure text includes `Retry-After`, wait at least that long. Values above 15 minutes are clamped.
- A team limit (`Too many requests for team …`) and a ramp limit (`slow_down`) are logged separately.
- Timeouts, cancelled processes, and unrelated failures are not retried.
- There is no new agent configuration. These bounds are the policy.

Each retry writes a stderr line:

```text
[paperclip] grok rate-limit alert level=alert event=resource-exhausted kind=team attempt=1 maxAttempts=6 retryAfterMs=2000 delayMs=2000
```

When the CLI text includes a usage percent of 80 or more (`80% of your rate limit`), the adapter warns once:

```text
[paperclip] grok rate-limit alert level=warning event=usage-approaching-tier usedPercent=80
```

The Grok CLI does not currently report remaining requests or tokens, so this warning only fires when that percent is present in the process output. It does not read the Grok Console tier.

If every retry is still rate limited, the run fails with:

- `errorCode`: `rate_limit_exhausted`
- `errorFamily`: `provider_quota`
- `retryNotBefore`: an ISO timestamp
- `errorMessage`: how many attempts ran, which limit it was, and that this turn will not retry again
- `resultJson.rateLimit`: the same report, including the alert lines

Paperclip's existing quota scheduling uses `provider_quota` and `retryNotBefore` to wait before another heartbeat. A recovered run keeps `resultJson.rateLimit.exhausted` set to `false` so the alerts are still visible.

## Raising the provider limit

Spend-based tier upgrades happen automatically. A higher limit without additional spend, or an enterprise limit, is a Grok Console or xAI sales request. Do not change account spend or contact xAI about the account until a CTO approves that change. Non-urgent bulk work can use the xAI Batch API, which is not subject to ramp limits.

This retry behavior is inside the adapter process. It takes effect when the adapter build that contains it is deployed. It does not change a Grok process that is already running.
