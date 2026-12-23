import type { heartbeatRuns, nativeRunFinalizations } from "@paperclipai/db";
import type { LocalOwnerStamp } from "../owner-proof.js";
import { readControllerProcess } from "../controller-process-identity.js";

/**
 * Owner stamps for the native records that `proveOwnerGone` judges (plan
 * Phase 2). The ownership registry and the native recovery paths build their
 * stamps here, so one record has one proof.
 */

type ControllerRow = Pick<typeof nativeRunFinalizations.$inferSelect, "controllerBootId" | "controllerPid"
  | "controllerProcessStartedAt"> & {
  controllerHostHash?: string | null;
  controllerGeneration?: number | null;
  leaseOwner?: string | null;
};

/** Native controller ownership requires its recorded kernel/PID space before
 * a local PID observation. Independent durable stop evidence remains valid. */
export function nativeControllerOwnerStamp(row: ControllerRow, scope: string): LocalOwnerStamp {
  return {
    kind: "local", scope, generation: row.controllerGeneration ?? null, fenceToken: row.leaseOwner, host: null,
    processSpace: row.controllerHostHash ?? null,
    processSpaceUnrecorded: row.controllerHostHash == null, requireRecordedProcessSpace: true,
    bootId: row.controllerBootId, pid: row.controllerPid,
    processStartedAt: row.controllerProcessStartedAt?.toISOString() ?? null, processGroupId: null,
  };
}

type RunProcessRow = Pick<typeof heartbeatRuns.$inferSelect, "processPid" | "processGroupId" | "processStartedAt"> & {
  processHostHash?: string | null;
  processIsolatedPidNamespace?: boolean | null;
  controllerProcess?: unknown;
};

/** heartbeat_runs records the adapter child's PID, group, start time and,
 * since #19871, its PID space (`process_host_hash`, or "remote" for a sandbox
 * PID, which a local probe never judges). With `legacyFallback`, a row saved
 * before that column keeps the one-release local proof; without it, such a row
 * is unprovable. */
export function runProcessOwnerStamp(row: RunProcessRow, scope: string,
  options: { legacyFallback?: boolean } = {}): LocalOwnerStamp {
  // A controller process recorded with the row is the server boot the
  // cross-space proof answers through its instance lease (controllerInstance
  // probe), so the child stamp carries its boot id when one is recorded.
  const controller = readControllerProcess(row.controllerProcess);
  const isolatedPidNamespace = row.processIsolatedPidNamespace === true
    || (row.processIsolatedPidNamespace == null && controller?.isolatedPidNamespace === true);
  return {
    kind: "local", scope, generation: null, host: null, processSpace: row.processHostHash ?? null,
    ...(options.legacyFallback ? { processSpaceUnrecorded: row.processHostHash == null } : {}),
    bootId: controller?.bootId ?? null, pid: row.processPid, processStartedAt: row.processStartedAt?.toISOString() ?? null,
    processGroupId: row.processGroupId,
    ...(isolatedPidNamespace ? { isolatedPidNamespace: true } : {}),
  };
}

/**
 * The server process that is preparing a native run before its executor
 * claims the coordinator. Runtime selection writes the coordinator without a
 * controller or lease, and stops the run's legacy lease, so for that window
 * the run's recorded `controller_process` is the only owner on record.
 */
export function preparingControllerOwnerStamp(controller: {
  bootId: string; pid: number; hostHash: string; processStartedAt: string | null;
}): LocalOwnerStamp {
  return { kind: "local", scope: "native_preparing_controller", generation: null, host: null,
    processSpace: controller.hostHash, bootId: controller.bootId, pid: controller.pid,
    processStartedAt: controller.processStartedAt, processGroupId: null };
}
