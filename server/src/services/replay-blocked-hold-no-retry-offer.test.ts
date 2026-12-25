import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getExecutionBlocker } from "./execution-blocker.js";
import { taskInterruptionPresentations } from "./task-interruption-presentation.js";
import { assignedWorkSweep } from "./recovery/assigned-work-sweep.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "../__tests__/helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) console.warn(`Skipping replay-blocked hold tests: ${recoveryPostgresSupport.reason}`);

/**
 * VNEAA-225. A run failed before any provider work (an HTTP 401 from the
 * adapter), so automatic recovery recorded a hold whose replay is blocked:
 * `cause: legacy_execution_requires_reconciliation`, `outcome: blocked`,
 * `evidence.automaticRecovery.replay: "blocked"`. The hold's owner can never be
 * proved -- the run belongs to an agent the issue was since reassigned away
 * from -- so the execution blocker refuses Retry.
 *
 * The task view used to answer the opposite: its failed-run fallback offers
 * Retry unconditionally, and the assigned-work invariant reads that offer as a
 * `retry_offered` violation and keeps sending continuation wakes. Admission
 * refuses each wake against the same hold, which settles the attempt as
 * `not_started`, and the sweep backs off and tries again forever.
 *
 * One hold, one verdict. While a replay-blocked hold blocks the issue, no
 * surface may offer a Retry and the sweep must leave the hold to its owner.
 */
describePostgres("A replay-blocked hold offers no Retry", () => {
  let postgres: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    postgres = await startRecoveryPostgres("replay-blocked-no-retry-");
    db = createDb(postgres.connectionString);
  }, 240_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await postgres?.cleanup();
  });

  /**
   * The measured shape: one run by the original agent, failed before dispatch,
   * a resolved recovery action that blocks replay, and an issue since
   * reassigned to a different agent.
   */
  async function seed() {
    const companyId = randomUUID();
    const originalAgentId = randomUUID();
    const reassignedAgentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const actionId = randomUUID();
    const now = Date.now();
    await db.insert(companies).values({ id: companyId, name: "Blocked replay", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values([
      { id: originalAgentId, companyId, name: "Original", adapterType: "paperclip_runner", status: "idle", adapterConfig: {} },
      { id: reassignedAgentId, companyId, name: "Reassigned", adapterType: "paperclip_runner", status: "idle", adapterConfig: {} },
    ]);
    await db.insert(issues).values({ id: issueId, companyId, title: "A task that failed before it started",
      status: "in_progress", assigneeAgentId: reassignedAgentId, issueNumber: 1, identifier: `R${companyId.slice(0, 6)}-1`,
      createdAt: new Date(now - 3_600_000), updatedAt: new Date(now - 600_000) });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: originalAgentId, issueId, status: "failed",
      runtimeMode: "legacy", errorCode: "adapter_failed", error: "HTTP invoke failed with status 401",
      invocationSource: "on_demand", contextSnapshot: { issueId, taskId: issueId },
      createdAt: new Date(now - 3_000_000), startedAt: new Date(now - 2_990_000), finishedAt: new Date(now - 2_980_000),
      resultJson: { stopReason: "adapter_failed" } });
    await db.insert(issueRecoveryActions).values({ id: actionId, companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "legacy_execution_requires_reconciliation", fingerprint: runId,
      status: "resolved", outcome: "blocked",
      nextAction: "Automatic recovery stopped. Recorded work is preserved; actions with unverified outcomes will not be repeated.",
      evidence: { runId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } } });
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return { companyId, issueId, runId, actionId, issue: issue! };
  }

  function wakeQueue(companyId: string) {
    const calls: Array<{ agentId: string; issueId: string }> = [];
    const enqueueWakeup = vi.fn(async (agentId: string, opts?: { payload?: Record<string, unknown> | null }) => {
      calls.push({ agentId, issueId: String(opts?.payload?.issueId) });
      const [wake] = await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation",
        triggerDetail: "system", reason: "assigned_work_invariant", payload: opts?.payload ?? {}, status: "queued" }).returning();
      return { id: wake.id };
    });
    return { calls, enqueueWakeup };
  }

  it("refuses Retry on the execution blocker once the issue is reassigned", async () => {
    const f = await seed();
    const blocker = await getExecutionBlocker(db, f.companyId, f.issueId);
    expect(blocker).toMatchObject({ cause: "legacy_execution_requires_reconciliation", canRetry: false });
  });

  it("never offers Retry in the task view while that hold blocks the issue", async () => {
    const f = await seed();
    const presentation = (await taskInterruptionPresentations(db, f.companyId, [
      { id: f.issue.id, companyId: f.issue.companyId, status: f.issue.status,
        assigneeAgentId: f.issue.assigneeAgentId, projectId: f.issue.projectId },
    ])).get(f.issueId);
    expect(presentation?.canRetry).toBe(false);
  });

  it("leaves the hold to its owner instead of looping on refused wakes", async () => {
    const f = await seed();
    const queue = wakeQueue(f.companyId);
    const sweep = assignedWorkSweep(db, { enqueueWakeup: queue.enqueueWakeup as never });
    const check = await sweep.checkIssue({ companyId: f.companyId, issueId: f.issueId });
    expect(check?.outcome).toBe("left_to_hold_owner");
    expect(check?.verdict.reason).not.toBe("retry_offered");
    expect(queue.calls).toEqual([]);
  });
});