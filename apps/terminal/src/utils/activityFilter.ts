import type { ActivityEventDto } from "../engine/apiTypes";

export type ActivityFilterInput = Pick<ActivityEventDto, "opcodeHex" | "actionName" | "summary">;

/**
 * Returns `true` for periodic Devnet state-sync heartbeat events (`0x02`, `DevnetMarketUpdate`,
 * `SyncPythLazerAndJito`, `DevnetRpcSync`, `DevnetBootstrapComplete`, or `"Live Devnet state update..."`).
 * Always preserves New Market Launches (`0x01`, `InitMarketAndSlab`, `DevnetMarketDiscovered`).
 */
export function isSlotSyncHeartbeat(ev: ActivityFilterInput): boolean {
  const op = (ev.opcodeHex || "").trim().toLowerCase();
  const action = (ev.actionName || "").trim().toLowerCase();
  const summary = (ev.summary || "").trim().toLowerCase();

  // Always keep New Market Launches (0x01)
  if (op === "0x01" || action === "initmarketandslab" || action === "devnetmarketdiscovered") {
    return false;
  }
  if (op === "0x02") return true;
  if (
    action === "devnetmarketupdate" ||
    action === "syncpythlazerandjito" ||
    action === "devnetrpcsync" ||
    action === "devnetbootstrapcomplete"
  ) {
    return true;
  }
  return summary.startsWith("live devnet state update");
}

/**
 * Returns `true` for Perps activity rows suppressed outside X-Ray mode:
 * - Periodic Devnet slot sync heartbeats (`isSlotSyncHeartbeat`)
 * - Maker requote / cancel / reduce order-book churn (`0x41`, `0x10`, `0x12`)
 */
export function isPerpsNoiseActivity(ev: ActivityFilterInput): boolean {
  if (isSlotSyncHeartbeat(ev)) return true;
  const op = (ev.opcodeHex || "").trim().toLowerCase();
  const action = (ev.actionName || "").trim().toLowerCase();
  if (op === "0x41" || op === "0x10" || op === "0x12") {
    return true;
  }
  if (
    action === "batchreplacequotes" ||
    action === "cancelorder" ||
    action === "reduceorder" ||
    action === "reduceorderqty" ||
    action === "cancelallorders"
  ) {
    return true;
  }
  return false;
}
