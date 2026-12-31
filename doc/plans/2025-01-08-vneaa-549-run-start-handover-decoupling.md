# VNEAA-549: Enable `runStartHandover` for self-hosted blue-green switchover

## Problem

`runStartHandover` is gated behind `deploymentListenUrl !== null` in `server/src/index.ts:1392`, which restricts it to volume-free/cloud mode only. This prevents self-hosted Olaf instances from using single-leader run-start handover during blue-green container switchover.

## Solution

Decouple `runStartHandover` from the volume-free gate so it can operate in any deployment mode where `controllerInstanceLeaseWork` and `heartbeatSchedulerEnabled` are true.

## Implementation

### 1. Decouple `runStartHandover` from `deploymentListenUrl`

**File:** `server/src/index.ts`

Change line 1392 from:
```typescript
const runStartHandover = deploymentListenUrl !== null && controllerInstanceLeaseWork && config.heartbeatSchedulerEnabled
```

to:
```typescript
const runStartHandover = controllerInstanceLeaseWork && config.heartbeatSchedulerEnabled
```

This removes the `deploymentListenUrl !== null` gate while preserving the existing `controllerInstanceLeaseWork` and `heartbeatSchedulerEnabled` conditions.

### 2. Verify single-leader semantics

The handover logic in `server/src/services/run-start-handover.ts` already implements single-leader semantics:
- Uses a DB marker (`controller_instances` table) with lease expiration
- Newer server writes marker, older server yields
- `begin()` takes over, `release()` clears marker
- Cohort-aware sibling grouping prevents unnecessary yielding within same cohort

No changes needed here.

### 3. Verify N-1 migration safety

The `supportsCohortIdColumn()` function in `run-start-handover.ts` already handles N-1 compatibility:
- Detects once per handover instance whether `controller_instances.cohort_id` exists
- Never runs in default single-worker mode
- Issues zero recurring queries once resolved
- Falls back to process_space parsing when column doesn't exist

No changes needed here.

### 4. Add Vitest tests

Add tests for the new condition in `server/src/__tests__/`:
- Test `runStartHandover` creation when `controllerInstanceLeaseWork` and `heartbeatSchedulerEnabled` are true but `deploymentListenUrl` is null
- Test `runStartHandover` is null when either `controllerInstanceLeaseWork` or `heartbeatSchedulerEnabled` is false
- Verify no regression in existing handover behavior tests

## Verification

1. Run `pnpm verify` to confirm local checks pass
2. Run `pnpm -r typecheck` to confirm type safety
3. Open PR with all PR template sections filled

## Scope

- Changes restricted to `vns/paperclip` code, tests, and PR
- No live Olaf changes
- No assignment/waking of MindsHub agents (VNEAA-505 freeze)
