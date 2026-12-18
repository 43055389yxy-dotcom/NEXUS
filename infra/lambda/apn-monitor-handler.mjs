import { isApnMonitorScheduledEvent, preflightApnMonitorAccess, runScheduledApnMonitor } from "./apn-monitor.mjs";
import { checkCrossAccountBridge } from "./cross-account.mjs";
import { scanBillingTransfers } from "./billing-transfer-scan.mjs";
import { createScheduledHandler } from "./scheduled-handler.mjs";

const scheduledHandler = createScheduledHandler({
  task: "apn-monitor",
  matches: isApnMonitorScheduledEvent,
  run: runScheduledApnMonitor,
  checkBridge: checkCrossAccountBridge,
  checkAccess: preflightApnMonitorAccess,
  requiredEnvironment: ["ACCOUNTS_TABLE", "GROUPS_TABLE", "APN_MONITOR_TABLE"],
});

export async function handler(event = {}) {
  if (event.billingTransferScan === true) return scanBillingTransfers();
  return scheduledHandler(event);
}
