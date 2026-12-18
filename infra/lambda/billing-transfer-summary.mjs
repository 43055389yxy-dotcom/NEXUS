import { QueryCommand } from "@aws-sdk/client-dynamodb";

const monitorTable = process.env.APN_MONITOR_TABLE || "TontianApnMonitor";

function timestamp(value) {
  return value ? Date.parse(value) : NaN;
}

export function summarizeBillingTransfers(transfers, accountId, checkedAt, { stale = false, now = Date.now() } = {}) {
  const records = transfers.filter(transfer => transfer.cmaId === accountId && Number.isFinite(timestamp(transfer.start)));
  const valid = records.filter(record =>
    ["ACCEPTED", "WITHDRAWN"].includes(record.status)
    && (!record.end || timestamp(record.end) > timestamp(record.start))
  ).sort((a, b) => timestamp(a.start) - timestamp(b.start));
  const started = valid.filter(record => timestamp(record.start) <= now);
  const active = started.findLast(record => !record.end || timestamp(record.end) > now);
  const upcoming = valid.find(record => timestamp(record.start) > now);
  const pending = records.find(record => record.status === "REQUESTED" && timestamp(record.start) > now);
  const latest = active || upcoming || started.at(-1) || pending;
  const ranges = started.map(record => [
    timestamp(record.start), Math.min(now, record.end ? timestamp(record.end) + 1 : now),
  ]).sort((a, b) => a[0] - b[0]);
  let duration = 0;
  let durationMonths = 0;
  let coveredUntil = -Infinity;
  for (const [start, end] of ranges) {
    const uncoveredStart = Math.max(start, coveredUntil);
    duration += Math.max(0, end - uncoveredStart);
    // Each elapsed portion is measured as a fraction of its UTC billing month.
    for (let cursor = uncoveredStart; cursor < end;) {
      const date = new Date(cursor);
      const monthStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
      const nextMonth = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      const segmentEnd = Math.min(end, nextMonth);
      durationMonths += (segmentEnd - cursor) / (nextMonth - monthStart);
      cursor = segmentEnd;
    }
    coveredUntil = Math.max(coveredUntil, end);
  }
  const status = stale || now - timestamp(checkedAt) > 2 * 86400000 ? "stale" : active ? "active" : upcoming ? "scheduled" : pending ? "pending" : started.length ? "ended" : "none";
  return {
    pmaId: latest?.pmaId || null,
    firstStart: started[0]?.start || null,
    currentStart: (active || upcoming || pending)?.start || null,
    durationDays: started.length ? Math.floor(duration / 86400000) : null,
    durationMonths: started.length ? Number(durationMonths.toFixed(9)) : null,
    status,
    checkedAt,
  };
}

async function readLatestScan(db, accountId) {
  let latest;
  let ExclusiveStartKey;
  do {
    const page = await db.send(new QueryCommand({
      TableName: monitorTable,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
      ExpressionAttributeValues: { ":pk": { S: `BILLING_TRANSFER#${accountId}` }, ":prefix": { S: "SCAN#" } },
      ScanIndexForward: false,
      Limit: 10,
      ExclusiveStartKey,
    }));
    for (const item of page.Items || []) {
      const result = JSON.parse(item.resultJson.S);
      const snapshot = { ...result, checkedAt: item.checkedAt.S };
      latest ||= snapshot;
      if (Array.isArray(result.transfers)) return { ...snapshot, stale: Boolean(latest.error) };
    }
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return latest;
}

export async function attachBillingTransferSummaries(db, accounts) {
  const cmas = accounts.filter(account => account.accountType === "cma");
  if (!cmas.length) return accounts;
  const pmas = accounts.filter(account => account.accountType === "pma");
  const snapshots = new Map(await Promise.all([...pmas, ...cmas].map(async account => {
    try {
      return [account.accountId, await readLatestScan(db, account.accountId)];
    } catch (error) {
      console.warn("Billing transfer snapshot read failed", { accountId: account.accountId, error: error.name });
      return [account.accountId, { error: error.name }];
    }
  })));
  const pmaSnapshots = pmas.map(account => snapshots.get(account.accountId)).filter(snapshot => Array.isArray(snapshot?.transfers));
  return accounts.map(account => {
    if (account.accountType !== "cma") return account;
    const own = snapshots.get(account.accountId);
    const fallback = pmaSnapshots.flatMap(snapshot => snapshot.transfers.filter(transfer => transfer.cmaId === account.accountId));
    const parentSource = fallback.length ? {
      transfers: fallback,
      checkedAt: pmaSnapshots.map(snapshot => snapshot.checkedAt).sort()[0],
      stale: pmaSnapshots.some(snapshot => snapshot.stale),
    } : null;
    const ownSource = Array.isArray(own?.transfers) ? own : null;
    const source = ownSource && (!parentSource || ownSource.checkedAt >= parentSource.checkedAt)
      ? ownSource : parentSource;
    const billingTransfer = source
      ? summarizeBillingTransfers(source.transfers, account.accountId, source.checkedAt, { stale: source.stale })
      : { status: own?.error ? "unavailable" : "unknown", checkedAt: own?.checkedAt || null };
    return { ...account, billingTransfer };
  });
}
