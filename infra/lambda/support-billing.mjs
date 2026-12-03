import { BillingClient, ListBillingViewsCommand } from "@aws-sdk/client-billing";
import { BillingconductorClient, CreateCustomLineItemCommand, DeleteCustomLineItemCommand, ListAccountAssociationsCommand, ListBillingGroupsCommand, ListCustomLineItemsCommand, ListCustomLineItemVersionsCommand, UpdateCustomLineItemCommand } from "@aws-sdk/client-billingconductor";
import { CostExplorerClient, GetCostAndUsageCommand, GetDimensionValuesCommand } from "@aws-sdk/client-cost-explorer";
import { DynamoDBClient, GetItemCommand, ScanCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { ListAccountsCommand, OrganizationsClient } from "@aws-sdk/client-organizations";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { gzipSync, gunzipSync } from "node:zlib";
import { assumeManagedRole, verifyManagedRoleAccess } from "./cross-account.mjs";
import { verifiedSecondaryMembers } from "./support-secondary-status.mjs";

const dynamodb = new DynamoDBClient({ maxAttempts: 6 });
const accountsTable = process.env.ACCOUNTS_TABLE;
const groupsTable = process.env.GROUPS_TABLE;
const automationRole = "TontianOrganizationAutomationRole";
const pmaGroupNames = new Set(["PMA", "CMA组"]);
const targetGroupNames = new Set([...pmaGroupNames, "老代付组"]);
const prefix = "AWSBusinessSupportPlus_";
const tolerance = 0.01;
const supportWebhookUrl = process.env.WECOM_SUPPORT_WEBHOOK_URL || "";
const supportWebhookSecretId = process.env.WECOM_SUPPORT_WEBHOOK_SECRET_ID || "";
const secrets = new SecretsManagerClient({ maxAttempts: 5 });
let supportWebhookUrlPromise;
const historyCachePrefix = "supportBillingHistory_";
const historyScans = new Map();

function fail(message, statusCode = 400) { const error = new Error(message); error.statusCode = statusCode; throw error; }
function parseJson(value, fallback) { try { return JSON.parse(value || ""); } catch { return fallback; } }
function cents(value) { return value === null || value === undefined ? null : Math.round(Number(value) * 100) / 100; }
function wait(milliseconds) { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
function transientCostError(error) {
  const name = String(error?.name || "");
  const message = String(error?.message || "").toLowerCase();
  return ["DataUnavailableException", "LimitExceededException", "ThrottlingException", "TooManyRequestsException"].includes(name)
    || message.includes("data is not available")
    || message.includes("too many requests")
    || message.includes("throttl");
}
function billingAccessDenied(error) {
  return [error?.name, error?.code, error?.Code].some((value) => /^(AccessDenied|Unauthorized|Forbidden)(Exception|Operation)?$/i.test(value || ""));
}
const secondaryAccessMessage = "缺少二级账单权限，仅一级对账";
function markSecondaryAccessSkipped(diagnostics, periodKey, item) {
  (diagnostics.secondaryAccessSkipped ||= {})[periodKey] = true;
  (diagnostics.groupStatus ||= {})[periodKey] = secondaryAccessMessage;
  if (item) Object.assign(item, { status: "secondary_skipped", suggestion: secondaryAccessMessage, customerViewVerified: false });
}
async function sendCostRequest(client, command, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { return await client.send(command); }
    catch (error) {
      lastError = error;
      if (!transientCostError(error) || attempt === attempts - 1) throw error;
      await wait(750 * (attempt + 1));
    }
  }
  throw lastError;
}
function itemValue(item, name) { return item?.[name]?.S || ""; }
function canonicalGroupName(name) { return name === "CMA组" ? "PMA" : name; }
function supportsBilling(item, groupName) {
  return groupName === "老代付组" || (pmaGroupNames.has(groupName) && ["pma", "cma"].includes(item.accountType?.S));
}

function zeroMappingCanPass(item) {
  return item?.status === "mapping_error" && item.aws !== null && Math.abs(Number(item.aws)) <= tolerance && (item.synced === null || item.synced === undefined || Math.abs(Number(item.synced)) <= tolerance);
}

function normalizeMappingStatuses(snapshot) {
  if (!Array.isArray(snapshot?.accounts)) return snapshot;
  for (const account of snapshot.accounts) {
    for (const key of ["current", "previous", "historical"]) {
      const item = account?.[key];
      if (!zeroMappingCanPass(item)) continue;
      item.status = "mapping_ignored";
      item.suggestion = "无费用，映射异常已忽略";
    }
  }
  return snapshot;
}

async function scanTable(TableName) {
  const items = []; let ExclusiveStartKey;
  do {
    const page = await dynamodb.send(new ScanCommand({ TableName, ExclusiveStartKey }));
    items.push(...(page.Items || []));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function listPayers() {
  const [groups, accounts] = await Promise.all([scanTable(groupsTable), scanTable(accountsTable)]);
  const targetGroups = new Map(groups.filter((item) => item.name?.S && targetGroupNames.has(item.name.S)).map((item) => [item.groupId.S, item.name.S]));
  return accounts.filter((item) => { const groupName = targetGroups.get(item.groupId?.S || ""); return groupName && supportsBilling(item, groupName); }).map((item) => payerFromItem(item, targetGroups.get(item.groupId?.S || ""))).sort((left, right) => left.groupName.localeCompare(right.groupName, "zh-CN") || left.remark.localeCompare(right.remark, "zh-CN"));
}

function payerFromItem(item, groupName) {
  const architecture = pmaGroupNames.has(groupName) ? item.accountType.S : "legacy_payer";
  const autoSyncOverrides = normalizeAutoSyncOverrides(parseJson(itemValue(item, "supportBillingAutoSyncOverrides"), {}));
  const snapshot = decorateAutoSync({ architecture, autoSyncOverrides }, normalizeMappingStatuses(parseJson(itemValue(item, "supportBillingSnapshot"), null)));
  return {
    accountId: item.accountId.S,
    remark: item.remark?.S || item.name?.S || item.accountId.S,
    region: item.region?.S || "us-east-1",
    groupId: item.groupId?.S || "",
    groupName: canonicalGroupName(groupName),
    architecture,
    registeredAt: itemValue(item, "createdAt"),
    autoSyncOverrides,
    lastScanAt: itemValue(item, "supportBillingLastScanAt"),
    lastAutoSyncAt: itemValue(item, "supportBillingLastAutoSyncAt"),
    lastStatus: itemValue(item, "supportBillingLastStatus"),
    lastMessage: itemValue(item, "supportBillingLastMessage"),
    snapshot,
    historyCache: Object.fromEntries(Object.entries(item).filter(([name, value]) => /^supportBillingHistory_\d{6}$/.test(name) && value.B).map(([name, value]) => [name, value.B])),
    suppressions: new Set(parseJson(itemValue(item, "supportBillingSuppressions"), [])),
    accountCount: snapshot?.accounts?.length || 0,
    pendingCount: (snapshot?.accounts || []).filter((account) => ["create", "update", "period_range_error"].includes(account.current?.status)).length,
    blockedCount: (snapshot?.accounts || []).filter((account) => ["query_error", "data_pending", "zero_risk", "mapping_error", "duplicate_cli"].includes(account.current?.status)).length,
  };
}

function publicPayer(payer) {
  return { accountId: payer.accountId, remark: payer.remark, groupName: payer.groupName, architecture: payer.architecture, autoSyncOverrides: payer.autoSyncOverrides, lastScanAt: payer.lastScanAt, lastStatus: payer.lastStatus, lastMessage: payer.lastMessage, accountCount: payer.accountCount, pendingCount: payer.pendingCount, blockedCount: payer.blockedCount,
    ...(payer.architecture === "cma" && payer.lastStatus !== "failed" ? { secondaryMembers: verifiedSecondaryMembers(payer.accountId, payer.snapshot) } : {}),
  };
}

function normalizeAutoSyncOverrides(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([accountId, enabled]) => /^\d{12}$/.test(accountId) && typeof enabled === "boolean"));
}

function accountAutoSyncEnabled(payer, accountId) {
  if (payer.architecture === "cma") return true;
  return Object.hasOwn(payer.autoSyncOverrides || {}, accountId) ? payer.autoSyncOverrides[accountId] : payer.architecture === "pma";
}

function decorateAutoSync(payer, snapshot) {
  if (!snapshot?.accounts) return snapshot;
  for (const account of snapshot.accounts) account.autoSyncEnabled = accountAutoSyncEnabled(payer, account.id);
  return snapshot;
}

async function requirePayer(accountId) {
  if (!/^\d{12}$/.test(String(accountId || ""))) fail("代付账号 ID 不正确");
  const result = await dynamodb.send(new GetItemCommand({ TableName: accountsTable, Key: { accountId: { S: String(accountId) } }, ConsistentRead: true }));
  if (!result.Item) fail("代付账号不存在", 404);
  const groupId = result.Item.groupId?.S || "";
  const group = groupId ? await dynamodb.send(new GetItemCommand({ TableName: groupsTable, Key: { groupId: { S: groupId } }, ConsistentRead: true })) : {};
  const groupName = group.Item?.name?.S || "";
  if (!targetGroupNames.has(groupName) || !supportsBilling(result.Item, groupName)) fail("此账号未接入 Support 对账");
  return payerFromItem(result.Item, groupName);
}

async function clientsFor(payer) {
  const credentials = await assumeManagedRole({
    roleArn: `arn:aws:iam::${payer.accountId}:role/${automationRole}`,
    sessionName: `nexus-support-${Date.now()}`,
    durationSeconds: 900,
    maxAttempts: 5,
  });
  return {
    billing: new BillingClient({ region: "us-east-1", credentials, maxAttempts: 5 }),
    conductor: new BillingconductorClient({ region: "us-east-1", credentials, maxAttempts: 5 }),
    cost: new CostExplorerClient({ region: "us-east-1", credentials, maxAttempts: 5 }),
    organizations: new OrganizationsClient({ region: "us-east-1", credentials, maxAttempts: 5 }),
  };
}

export async function openBillingClients(payer, open = clientsFor) {
  try { return await open(payer); }
  catch (error) {
    if (payer.architecture === "cma" && error?.targetRoleArn === `arn:aws:iam::${payer.accountId}:role/${automationRole}` && billingAccessDenied(error)) return null;
    throw error;
  }
}

function skippedSecondaryScan(periods) {
  const diagnostics = { scannedAccounts: 0, viewWarnings: [], accountDiscoveryRefreshed: false };
  for (const period of periods) markSecondaryAccessSkipped(diagnostics, period.key);
  return { accounts: [], diagnostics };
}

function chinaDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { year: Number(value.year), month: Number(value.month), day: Number(value.day) };
}
function dateString(date) { return date.toISOString().slice(0, 10); }
function monthString(date) { return date.toISOString().slice(0, 7); }
function monthAfter(period) { const [year, month] = period.split("-").map(Number); return monthString(new Date(Date.UTC(year, month, 1))); }
export function supportBillingRange(period) { return { InclusiveStartBillingPeriod: period, ExclusiveEndBillingPeriod: monthAfter(period) }; }
function periodDefinitions(selected = ["current", "previous"]) {
  const now = chinaDateParts();
  const today = new Date(Date.UTC(now.year, now.month - 1, now.day));
  const currentStart = new Date(Date.UTC(now.year, now.month - 1, 1));
  const previousStart = new Date(Date.UTC(now.year, now.month - 2, 1));
  const currentEnd = now.day === 1 ? new Date(today.getTime() + 86400000) : today;
  const values = [
    { key: "current", billingPeriod: monthString(currentStart), start: dateString(currentStart), end: dateString(currentEnd) },
    { key: "previous", billingPeriod: monthString(previousStart), start: dateString(previousStart), end: dateString(currentStart) },
  ];
  return values.filter((item) => selected.includes(item.key));
}

function historicalPeriods() {
  const now = chinaDateParts();
  return Array.from({ length: 5 }, (_, index) => {
    const start = new Date(Date.UTC(now.year, now.month - 3 - index, 1));
    const end = new Date(Date.UTC(now.year, now.month - 2 - index, 1));
    return { key: "historical", billingPeriod: monthString(start), start: dateString(start), end: dateString(end) };
  });
}

function requestedPeriod(value = "current") {
  if (value === "current" || value === "previous") return value;
  if (historicalPeriods().some((period) => period.billingPeriod === value)) return value;
  fail("账期不正确，请选择本月或过去6个月");
}

function historicalCacheName(month) { return `${historyCachePrefix}${month.replace("-", "")}`; }

function readHistoricalSnapshot(payer, month) {
  const data = payer.historyCache?.[historicalCacheName(month)];
  if (!data) return null;
  try {
    const snapshot = JSON.parse(gunzipSync(data, { maxOutputLength: 4_000_000 }).toString("utf8"));
    return snapshot?.historyMonth === month && Array.isArray(snapshot.accounts) ? decorateAutoSync(payer, normalizeMappingStatuses(snapshot)) : null;
  } catch { return null; }
}

async function saveHistoricalSnapshot(payer, snapshot) {
  const name = historicalCacheName(snapshot.historyMonth);
  const compressed = gzipSync(JSON.stringify(snapshot));
  // Five bounded history entries leave room for the existing 350 KB live snapshot.
  if (compressed.byteLength > 8000) {
    console.warn("Support history snapshot exceeds database cache budget", payer.accountId, snapshot.historyMonth);
    return;
  }
  const retained = new Set(historicalPeriods().map((period) => historicalCacheName(period.billingPeriod)));
  const expired = Object.keys(payer.historyCache || {}).filter((key) => !retained.has(key));
  const names = { "#history": name };
  const remove = expired.map((key, index) => { names[`#old${index}`] = key; return `#old${index}`; });
  await dynamodb.send(new UpdateItemCommand({
    TableName: accountsTable,
    Key: { accountId: { S: payer.accountId } },
    ConditionExpression: "attribute_exists(accountId)",
    UpdateExpression: `SET #history=:history${remove.length ? ` REMOVE ${remove.join(", ")}` : ""}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: { ":history": { B: compressed } },
  }));
  payer.historyCache = { ...payer.historyCache, [name]: compressed };
}

async function scanHistoricalAction(payer, month, persist = saveHistoricalSnapshot) {
  const definition = historicalPeriods().find((period) => period.billingPeriod === month);
  if (!definition) fail("该月份不在可查询的过去6个月内");
  const key = `${payer.accountId}:${payer.architecture}:${month}`;
  if (historyScans.has(key)) return historyScans.get(key);
  const task = Promise.resolve().then(async () => {
    const clients = await openBillingClients(payer);
    const result = clients ? await collectBilling(payer, clients, [definition]) : skippedSecondaryScan([definition]);
    for (const account of result.accounts) {
      account.current = blankPeriod();
      account.previous = blankPeriod();
      const item = account.historical;
      if (payer.suppressions.has(`${account.id}:${month}`) && !item.customLineItemArn) {
        item.status = "manual_deleted";
        item.suggestion = "该账期已人工删除";
      }
    }
    const snapshot = { lastScanAt: new Date().toISOString(), months: Object.fromEntries(periodDefinitions().map((period) => [period.key, period.billingPeriod])), historyMonth: month, accounts: result.accounts, diagnostics: result.diagnostics };
    await persist(payer, snapshot);
    return snapshot;
  }).finally(() => historyScans.delete(key));
  historyScans.set(key, task);
  return task;
}

async function listBillingViews(client, period, options = {}) {
  const result = []; let nextToken;
  const activeTimeRange = {
    activeAfterInclusive: new Date(`${period.start}T00:00:00.000Z`),
    activeBeforeInclusive: new Date(Date.parse(`${period.end}T00:00:00.000Z`) - 1),
  };
  do { const page = await client.send(new ListBillingViewsCommand({ activeTimeRange, billingViewTypes: ["BILLING_TRANSFER"], maxResults: 100, ...options, nextToken })); result.push(...(page.billingViews || [])); nextToken = page.nextToken; } while (nextToken);
  return result;
}
async function listBillingGroups(client, billingPeriod) {
  const result = []; let NextToken;
  do { const page = await client.send(new ListBillingGroupsCommand({ BillingPeriod: billingPeriod, MaxResults: 100, NextToken })); result.push(...(page.BillingGroups || [])); NextToken = page.NextToken; } while (NextToken);
  return result;
}
async function listCustomLineItems(client, billingPeriod) {
  const result = []; let NextToken;
  do { const page = await client.send(new ListCustomLineItemsCommand({ BillingPeriod: billingPeriod, MaxResults: 100, NextToken })); result.push(...(page.CustomLineItems || [])); NextToken = page.NextToken; } while (NextToken);
  return result;
}
async function listAssociations(client, billingPeriod, groupArn) {
  const result = []; let NextToken;
  do { const page = await client.send(new ListAccountAssociationsCommand({ BillingPeriod: billingPeriod, ...(groupArn ? { Filters: { Association: groupArn } } : {}), NextToken })); result.push(...(page.LinkedAccounts || [])); NextToken = page.NextToken; } while (NextToken);
  return result;
}
async function listOrganizationAccounts(client) {
  const result = []; let NextToken;
  do { const page = await client.send(new ListAccountsCommand({ NextToken })); result.push(...(page.Accounts || [])); NextToken = page.NextToken; } while (NextToken);
  return result;
}

async function costPeriod(client, period, view = null, includeAccounts = true) {
  const result = { sourceAccountId: view?.sourceAccountId || null, viewName: view?.name || null, period: period.key, accounts: {}, support: {}, invalidSupport: new Set(), error: null };
  const viewInput = view ? { BillingViewArn: view.arn } : {};
  try {
    if (includeAccounts) {
      let NextPageToken;
      do {
        const page = await sendCostRequest(client, new GetDimensionValuesCommand({ TimePeriod: { Start: period.start, End: period.end }, Dimension: "LINKED_ACCOUNT", ...viewInput, NextPageToken }));
        for (const item of page.DimensionValues || []) result.accounts[item.Value] = item.Attributes?.description || item.Value;
        NextPageToken = page.NextPageToken;
      } while (NextPageToken);
    }
    let NextPageToken;
    do {
      const page = await sendCostRequest(client, new GetCostAndUsageCommand({ TimePeriod: { Start: period.start, End: period.end }, Granularity: "MONTHLY", Metrics: ["UnblendedCost"], Filter: { Dimensions: { Key: "RECORD_TYPE", Values: ["Support"] } }, GroupBy: [{ Type: "DIMENSION", Key: "LINKED_ACCOUNT" }], ...viewInput, NextPageToken }));
      for (const block of page.ResultsByTime || []) for (const group of block.Groups || []) {
        const accountId = group.Keys?.[0]; if (!accountId) continue;
        const metric = group.Metrics?.UnblendedCost;
        if (metric?.Unit !== "USD" || !metric.Amount || !Number.isFinite(Number(metric.Amount))) result.invalidSupport.add(accountId);
        result.support[accountId] = (result.support[accountId] || 0) + Number(metric?.Amount || 0);
        result.accounts[accountId] ||= accountId;
      }
      NextPageToken = page.NextPageToken;
    } while (NextPageToken);
  } catch (error) { result.error = `${error?.name || "Error"}: ${error?.message || error}`; }
  return result;
}

function canonicalPeriod(item, accountId) {
  const match = String(item.Name || "").match(new RegExp(`^${prefix}${accountId}_(\\d{6})$`));
  if (!match) return null;
  const year = Number(match[1].slice(0, 4)); const month = Number(match[1].slice(4));
  return year >= 2000 && month >= 1 && month <= 12 ? `${year}-${String(month).padStart(2, "0")}` : null;
}
function managedCli(item, accountId) { return canonicalPeriod(item, accountId) !== null && item.AccountId === accountId && item.ChargeDetails?.Type === "FEE"; }
function cliCandidate(item, accountId, period) { const name = String(item.Name || ""); const yyyymm = period.replace("-", ""); return item.AccountId === accountId && (name === `${prefix}${accountId}_${yyyymm}` || (name.toLowerCase().includes("support") && name.includes(yyyymm) && item.ChargeDetails?.Type === "FEE")); }
function cliAmount(item) { const value = item.ChargeDetails?.Flat?.ChargeValue; return value === undefined || value === null ? null : Number(value); }
function status(aws, synced, queryError, mappingError, duplicate) {
  if (queryError) return ["query_error", "AWS 查询异常"];
  if (duplicate) return ["duplicate_cli", "发现重复 Support 账单项"];
  if (mappingError && aws !== null && Math.abs(Number(aws)) <= tolerance && (synced === null || Math.abs(Number(synced)) <= tolerance)) return ["mapping_ignored", "无费用，映射异常已忽略"];
  if (mappingError) return ["mapping_error", "账单组映射不明确"];
  if (aws === 0 && synced !== null && synced !== 0) return ["zero_risk", "疑似清零，已停止写入"];
  if (synced === null) return aws === 0 ? ["normal", "无 Support 费用"] : ["create", "建议创建"];
  if (Math.abs(aws - synced) <= tolerance) return ["normal", "金额一致"];
  return ["update", "建议更新"];
}
function periodItem(accountId, aws, candidates, activeItems, period, queryError, mappingError, groupArn, member) {
  const activeManaged = activeItems.filter((item) => managedCli(item, accountId));
  const chargedManaged = activeManaged.filter((item) => Math.abs(cliAmount(item) || 0) > tolerance);
  const carryovers = chargedManaged.filter((item) => canonicalPeriod(item, accountId) !== period);
  const duplicate = candidates.length > 1 || chargedManaged.length > 1;
  const visible = [...new Map([...activeManaged, ...candidates].map((item) => [item.Arn || item.Name, item])).values()];
  const values = visible.map(cliAmount);
  const synced = visible.length && values.every((value) => value !== null) ? values.reduce((sum, value) => sum + value, 0) : null;
  let state; let suggestion;
  if (!member && !queryError && !mappingError) [state, suggestion] = ["native_visible", "未加入 Billing Group，无需同步"];
  else if (carryovers.length) [state, suggestion] = ["period_range_error", "历史账单项跨月，需先修正周期"];
  else [state, suggestion] = status(aws, synced, queryError, mappingError, duplicate);
  const exact = candidates.length === 1 && !duplicate && !carryovers.length ? candidates[0] : null;
  return { aws: cents(aws), synced: cents(synced), status: state, suggestion, billingGroupMember: member, billingGroupArn: groupArn, customLineItemArn: exact?.Arn || null, customLineItemName: exact?.Name || null, managedCustomLineItems: activeManaged.map((item) => ({ arn: item.Arn, name: item.Name, accountId: item.AccountId, chargeValue: cents(cliAmount(item)), originalPeriod: canonicalPeriod(item, accountId), activePeriod: period })) };
}
function accountShell(id, name, payer) { return { id, name, cma: "未识别 CMA", sourceAccountId: payer.accountId, architecture: payer.architecture, autoSyncEnabled: accountAutoSyncEnabled(payer, id), current: null, previous: null, history: [] }; }

async function conductorData(clients, periods) {
  const groups = {}; const items = {};
  await Promise.all(periods.map(async (period) => { [groups[period.key], items[period.key]] = await Promise.all([listBillingGroups(clients.conductor, period.billingPeriod), listCustomLineItems(clients.conductor, period.billingPeriod)]); }));
  return { groups, items };
}

async function scanPma(payer, clients, periods, discovery) {
  const viewsByPeriod = Object.fromEntries(await Promise.all(periods.map(async (period) => [period.key, await (discovery?.viewsFor(payer, period, clients) ?? listBillingViews(clients.billing, period))])));
  const views = [...new Map(Object.values(viewsByPeriod).flat().map((view) => [view.arn, view])).values()];
  const healthyByPeriod = Object.fromEntries(periods.map((period) => [period.key, (viewsByPeriod[period.key] || []).filter((view) => view.healthStatus?.statusCode === "HEALTHY")]));
  const healthy = [...new Map(Object.values(healthyByPeriod).flat().map((view) => [view.arn, view])).values()];
  const { groups, items } = await conductorData(clients, periods);
  const results = await Promise.all(periods.flatMap((period) => healthyByPeriod[period.key].map((view) => discovery?.costFor(payer, period, view, clients) ?? costPeriod(clients.cost, period, view, true))));
  const viewWarnings = [...new Map(results.filter((result) => result.error).map((result) => [`${result.period}:${result.sourceAccountId}`, { period: result.period, sourceAccountId: result.sourceAccountId, viewName: result.viewName, error: result.error }])).values()];
  const usableResults = results.filter((result) => !result.error);
  const accountIds = new Set(usableResults.flatMap((result) => [...Object.keys(result.accounts), ...Object.keys(result.support)]));
  for (const values of Object.values(items)) for (const item of values) if (item.AccountId) accountIds.add(item.AccountId);
  const accounts = [];
  for (const accountId of [...accountIds].sort()) {
    const inferred = usableResults.filter((result) => result.accounts[accountId] || Object.hasOwn(result.support, accountId));
    const sourceIds = [...new Set(inferred.map((result) => result.sourceAccountId).filter(Boolean))].sort();
    const name = inferred.map((result) => result.accounts[accountId]).find(Boolean) || accountId;
    const account = accountShell(accountId, name, payer);
    for (const period of periods) {
      const periodViews = healthyByPeriod[period.key] || [];
      const direct = usableResults.filter((result) => result.period === period.key && (result.accounts[accountId] || Object.hasOwn(result.support, accountId)));
      const ids = [...new Set(direct.map((result) => result.sourceAccountId).filter(Boolean))].sort();
      const relevantIds = ids.length ? ids : sourceIds;
      const relevant = usableResults.filter((result) => result.period === period.key && relevantIds.includes(result.sourceAccountId));
      const matches = groups[period.key].filter((group) => relevantIds.includes(group.PrimaryAccountId));
      const mappingError = relevantIds.length !== 1 || matches.length !== 1 || relevantIds.some((id) => periodViews.filter((view) => view.sourceAccountId === id).length !== 1);
      const group = matches.length === 1 ? matches[0] : null;
      if (period.key === "current" || account.cma === "未识别 CMA") account.cma = group?.Name || group?.PrimaryAccountId || (relevantIds.length === 1 ? `CMA ${relevantIds[0]}` : "未识别 CMA");
      const failed = relevant.length === 0;
      if (failed) {
        for (const sourceAccountId of relevantIds) viewWarnings.push({ period: period.key, sourceAccountId, viewName: `CMA ${sourceAccountId}`, error: "当前账期没有可用账单视图" });
      }
      const aws = failed ? null : relevant.reduce((sum, result) => sum + Number(result.support[accountId] || 0), 0);
      const candidates = items[period.key].filter((item) => cliCandidate(item, accountId, period.billingPeriod));
      account[period.key] = periodItem(accountId, aws, candidates, items[period.key], period.billingPeriod, failed, mappingError, group?.Arn || null, true);
      if (!failed && !mappingError) account[period.key].sourceCmaAccountId = relevantIds[0];
    }
    accounts.push(account);
  }
  const discoveryPeriod = periods.find((period) => period.key === "current") || periods[0];
  const discoveryViews = discoveryPeriod ? viewsByPeriod[discoveryPeriod.key] || [] : [];
  const discoveryResults = discoveryPeriod ? results.filter((result) => result.period === discoveryPeriod.key) : [];
  const accountDiscoveryRefreshed = Boolean(
    discoveryPeriod
      && discoveryViews.length > 0
      && discoveryViews.every((view) => view.healthStatus?.statusCode === "HEALTHY")
      && discoveryResults.length === discoveryViews.length
      && discoveryResults.every((result) => !result.error),
  );
  let discoveryError = "";
  if (!discoveryPeriod) discoveryError = "本次没有可扫描的账期";
  else if (!discoveryViews.length) discoveryError = "未读取到可用于发现成员账号的账单视图";
  else if (discoveryViews.some((view) => view.healthStatus?.statusCode !== "HEALTHY")) discoveryError = "部分账单视图状态异常，成员账号名单未完整刷新";
  else if (discoveryResults.some((result) => result.error)) discoveryError = "部分账单视图查询失败，成员账号名单未完整刷新";
  if (discoveryError) viewWarnings.push({ period: discoveryPeriod?.key || "current", sourceAccountId: payer.accountId, viewName: payer.remark, error: discoveryError });
  return {
    accounts,
    diagnostics: {
      billingViews: views.length,
      healthyBillingViews: healthy.length,
      scannedAccounts: accounts.length,
      accountDiscoveryRefreshed,
      discoveryError,
      viewWarnings: [...new Map(viewWarnings.map((warning) => [`${warning.period}:${warning.sourceAccountId}:${warning.error}`, warning])).values()],
    },
  };
}

async function scanLegacy(payer, clients, periods) {
  const { groups, items } = await conductorData(clients, periods);
  const associations = {};
  await Promise.all(periods.map(async (period) => { associations[period.key] = await listAssociations(clients.conductor, period.billingPeriod); }));
  const names = {};
  let organizationRefreshed = false;
  let organizationError = "";
  try {
    for (const item of await listOrganizationAccounts(clients.organizations)) if (item.Id) names[item.Id] = item.Name || item.Id;
    organizationRefreshed = true;
  } catch (error) {
    organizationError = `${error?.name || "OrganizationsError"}: ${error?.message || "读取组织账号失败"}`;
  }
  const costs = {};
  await Promise.all(periods.map(async (period) => { costs[period.key] = await costPeriod(clients.cost, period, null, Object.keys(names).length === 0); }));
  const viewWarnings = Object.values(costs).filter((result) => result.error).map((result) => ({ period: result.period, sourceAccountId: payer.accountId, viewName: payer.remark, error: result.error }));
  const accountIds = new Set([...Object.keys(names), payer.accountId]);
  for (const result of Object.values(costs)) { Object.keys(result.accounts).forEach((id) => accountIds.add(id)); Object.keys(result.support).forEach((id) => accountIds.add(id)); }
  for (const values of Object.values(associations)) for (const item of values) if (item.AccountId) accountIds.add(item.AccountId);
  const accounts = [];
  for (const accountId of [...accountIds].sort()) {
    const name = names[accountId] || Object.values(costs).map((result) => result.accounts[accountId]).find(Boolean) || accountId;
    const account = accountShell(accountId, name, payer); account.cma = payer.remark;
    for (const period of periods) {
      const matches = associations[period.key].filter((item) => item.AccountId === accountId);
      const primary = groups[period.key].filter((group) => group.PrimaryAccountId === accountId);
      const arns = new Set([...matches.map((item) => item.BillingGroupArn), ...primary.map((group) => group.Arn)].filter(Boolean));
      const member = arns.size > 0;
      const mappingError = arns.size > 1 || [...arns].some((arn) => !groups[period.key].some((group) => group.Arn === arn));
      const result = costs[period.key];
      const aws = result.error ? null : Number(result.support[accountId] || 0);
      const candidates = items[period.key].filter((item) => cliCandidate(item, accountId, period.billingPeriod));
      account[period.key] = periodItem(accountId, aws, candidates, items[period.key], period.billingPeriod, Boolean(result.error), mappingError, arns.size === 1 ? [...arns][0] : null, member);
    }
    accounts.push(account);
  }
  const discoveryPeriod = periods.find((period) => period.key === "current") || periods[0];
  const discoveryCost = discoveryPeriod ? costs[discoveryPeriod.key] : null;
  const accountDiscoveryRefreshed = organizationRefreshed || Boolean(discoveryCost && !discoveryCost.error);
  const discoveryError = accountDiscoveryRefreshed ? "" : organizationError || discoveryCost?.error || "成员账号名单未完整刷新";
  if (discoveryError) viewWarnings.push({ period: discoveryPeriod?.key || "current", sourceAccountId: payer.accountId, viewName: payer.remark, error: discoveryError });
  return {
    accounts,
    diagnostics: {
      organizationAccounts: Object.keys(names).length,
      billingGroups: Object.fromEntries(periods.map((period) => [period.key, groups[period.key].length])),
      scannedAccounts: accounts.length,
      accountDiscoveryRefreshed,
      discoveryError,
      organizationWarning: organizationError,
      viewWarnings,
    },
  };
}

function isOriginalPriceName(value) { return ["原价", "yuanjia"].includes(String(value || "").trim().toLowerCase()); }
function isOwnedGroup(arn, id) { return new RegExp(`^arn:aws:billingconductor::${id}:billinggroup/[A-Za-z0-9]{10,12}$`).test(arn || ""); }
function isOwnedLineItem(arn, id) { return new RegExp(`^arn:aws:billingconductor::${id}:customlineitem/[A-Za-z0-9]{10}$`).test(arn || ""); }
function ownedView(view, id) { return view?.arn?.startsWith(`arn:aws:billing::${id}:billingview/`) && view.healthStatus?.statusCode === "HEALTHY"; }

export function createPmaDiscovery(payers, assumeClients = clientsFor) {
  const pmas = payers.filter((payer) => payer.architecture === "pma");
  const clients = new Map();
  const views = new Map();
  const costs = new Map();
  const dayRange = (period) => `${period.start}:${period.end}`;
  const once = (cache, key, work) => {
    if (!cache.has(key)) cache.set(key, Promise.resolve().then(work));
    return cache.get(key);
  };
  const connection = (pma, known) => once(clients, pma.accountId, () => known || assumeClients(pma));
  const viewsFor = (pma, period, known) => once(views, `${pma.accountId}:${dayRange(period)}`, async () =>
    listBillingViews((await connection(pma, known)).billing, period, { ownerAccountId: pma.accountId }));
  const costFor = (pma, period, view, known) => once(costs, `${view.arn}:${dayRange(period)}`, async () =>
    costPeriod((await connection(pma, known)).cost, period, view, true));
  const resolve = async (cma, period) => {
    // A failed view listing cannot be taken as proof that another PMA doesn't own this CMA.
    const inventories = await Promise.all(pmas.map(async (parent) =>
      (await viewsFor(parent, period)).map((view) => ({ parent, view }))));
    const matches = inventories.flat().filter(({ view }) => view.sourceAccountId === cma.accountId);
    if (matches.length !== 1 || !ownedView(matches[0].view, matches[0].parent.accountId)) {
      throw new Error("没有唯一可用的上级 PMA 账单转账视图");
    }
    const { parent, view } = matches[0];
    const upstream = await costFor(parent, period, view);
    if (upstream.error || upstream.sourceAccountId !== cma.accountId) throw new Error(upstream.error || "上级账单来源不符");
    return { parent, upstream };
  };
  return { viewsFor, costFor, resolve };
}

async function customerViewCosts(client, period, viewArn, ids) {
  const result = new Map();
  let NextPageToken;
  do {
    const page = await sendCostRequest(client, new GetCostAndUsageCommand({
      BillingViewArn: viewArn,
      TimePeriod: { Start: period.start, End: period.end },
      Granularity: "MONTHLY",
      Filter: { Dimensions: { Key: "LINKED_ACCOUNT", Values: ids } },
      Metrics: ["UnblendedCost"],
      GroupBy: [{ Type: "DIMENSION", Key: "LINKED_ACCOUNT" }, { Type: "DIMENSION", Key: "SERVICE" }],
      NextPageToken,
    }));
    for (const block of page.ResultsByTime || []) for (const entry of block.Groups || []) {
      const [id, service] = entry.Keys || [];
      const metric = entry.Metrics?.UnblendedCost;
      if (!ids.includes(id) || !service || !metric?.Amount || metric.Unit !== "USD" || !Number.isFinite(Number(metric.Amount))) {
        throw new Error("客户账单费用明细不完整或不是 USD");
      }
      const value = result.get(id) || { support: false, conductor: 0 };
      const amount = Number(metric.Amount);
      if (/support/i.test(service) && cents(Math.abs(amount)) > 0) value.support = true;
      if (/billing[\s_-]*conductor|custom[\s_-]*line[\s_-]*item|line-item-created/i.test(service)) value.conductor += amount;
      result.set(id, value);
    }
    NextPageToken = page.NextPageToken;
  } while (NextPageToken);
  return result;
}

export async function scanCma(payer, clients, periods, discovery) {
  const accounts = new Map();
  const viewWarnings = [];
  const diagnostics = { groupStatus: {}, viewWarnings };
  const { groupStatus } = diagnostics;
  let localDiscovery;
  const warn = (period, error) => viewWarnings.push({ period: period.key, sourceAccountId: payer.accountId, viewName: payer.remark, error });
  const holding = (item, state, suggestion) => Object.assign(item, { status: state, suggestion });
  const ordered = [...periods].sort((a, b) => (a.key === "current" ? -1 : b.key === "current" ? 1 : 0));
  for (const period of ordered) {
    const billingPeriod = period.billingPeriod;
    let groups;
    try {
      groups = (await listBillingGroups(clients.conductor, billingPeriod)).filter((entry) => isOriginalPriceName(entry.Name));
    } catch (error) {
      if (!billingAccessDenied(error)) throw error;
      markSecondaryAccessSkipped(diagnostics, period.key);
      continue;
    }
    if (!groups.length) {
      groupStatus[period.key] = "未找到「原价」账单组，不执行二级同步";
      continue;
    }
    const group = groups[0];
    if (groups.length !== 1 || !isOwnedGroup(group.Arn, payer.accountId) || group.BillingGroupType === "TRANSFER_BILLING" || group.Status !== "ACTIVE") {
      groupStatus[period.key] = "「原价」账单组不唯一、未启用或不属于此 CMA";
      warn(period, groupStatus[period.key]);
      continue;
    }
    let members, cli;
    try {
      members = await listAssociations(clients.conductor, billingPeriod, group.Arn);
      if (members.length) cli = await listCustomLineItems(clients.conductor, billingPeriod);
    } catch (error) {
      if (!billingAccessDenied(error)) throw error;
      markSecondaryAccessSkipped(diagnostics, period.key);
      continue;
    }
    const ids = [...new Set(members.filter((member) => member.BillingGroupArn === group.Arn && /^\d{12}$/.test(member.AccountId) && member.AccountId !== payer.accountId).map((member) => member.AccountId))];
    groupStatus[period.key] = ids.length ? "" : "「原价」账单组没有成员账号";
    if (!ids.length) continue;
    let upstream, parent;
    try {
      const resolver = discovery || await (localDiscovery ||= listPayers().then((payers) => createPmaDiscovery(payers)));
      ({ parent, upstream } = await resolver.resolve(payer, period));
    } catch (error) {
      warn(period, `无法核对上级 PMA：${error.message || error}`);
      upstream = null;
    }

    const check = [];
    for (const id of ids) {
      const account = accounts.get(id) || accountShell(id, upstream?.accounts[id] || id, payer);
      account.cma = group.Name;
      accounts.set(id, account);
      const matched = upstream && Object.hasOwn(upstream.accounts, id) && !upstream.invalidSupport?.has(id);
      const value = Number(upstream?.support[id] ?? 0);
      const aws = matched && Number.isFinite(value) && value >= 0 ? cents(value) : null;
      const local = cli.filter((entry) => entry.AccountId === id && entry.BillingGroupArn === group.Arn);
      const existing = local.filter((entry) => canonicalPeriod(entry, id) === billingPeriod && managedCli(entry, id)
        && entry.Description === `AWS Business Support+ fee (${billingPeriod})`
        && isOwnedLineItem(entry.Arn, payer.accountId) && Number.isFinite(cliAmount(entry)) && cliAmount(entry) >= 0
        && (!entry.CurrencyCode || entry.CurrencyCode === "USD"));
      const item = periodItem(id, aws, existing, local, billingPeriod, aws === null, false, group.Arn, true);
      item.billingGroupName = group.Name;
      if (parent) {
        item.parentPmaName = parent.remark || parent.accountId;
        item.parentPmaAccountId = parent.accountId;
      }
      account[period.key] = item;
      if (local.length !== existing.length || existing.length > 1) {
        holding(item, "duplicate_cli", "已有其他自定义账单项或跨月项，未自动写入");
      } else if (aws === null) {
        holding(item, "data_pending", "上级 PMA 暂无可核对的成员账单，未写入");
      } else if (aws > 0 || item.synced > 0) {
        check.push({ id, item });
      }
    }
    if (!check.length || period.key === "historical") continue;
    let visible;
    try {
      const views = (await listBillingViews(clients.billing, period, { billingViewTypes: ["BILLING_GROUP"], ownerAccountId: payer.accountId }))
        .filter((view) => view.name === group.Name && ownedView(view, payer.accountId));
      if (views.length !== 1) throw new Error("找不到唯一可用的「原价」客户账单视图");
      visible = await customerViewCosts(clients.cost, period, views[0].arn, check.map(({ id }) => id));
    } catch (error) {
      if (billingAccessDenied(error)) {
        for (const { item } of check) markSecondaryAccessSkipped(diagnostics, period.key, item);
        continue;
      }
      warn(period, `无法核对客户账单：${error.message || error}`);
    }
    for (const { id, item } of check) {
      item.customerViewRead = Boolean(visible);
      const customer = visible?.get(id);
      if (!customer || (item.synced > 0 && cents(customer.conductor) === 0 && !customer.support)) {
        holding(item, "data_pending", "客户账单数据未更新，暂不写入");
      } else if (customer.support || Math.abs(cents(customer.conductor) - (item.synced || 0)) > tolerance) {
        holding(item, "duplicate_cli", "客户账单已有 Support 费用或未识别的自定义费用，未写入");
      } else {
        item.customerViewVerified = true;
      }
    }
  }
  const discoveryKey = ordered[0]?.key;
  return {
    accounts: [...accounts.values()],
    diagnostics: {
      ...diagnostics, scannedAccounts: accounts.size,
      accountDiscoveryRefreshed: !diagnostics.secondaryAccessSkipped?.[discoveryKey] && (!groupStatus[discoveryKey] || !viewWarnings.some((warning) => warning.period === discoveryKey)),
      discoveryError: groupStatus[discoveryKey] || "",
    },
  };
}

async function collectBilling(payer, clients, periods, sharedCosts) {
  if (payer.architecture === "cma") return scanCma(payer, clients, periods, sharedCosts);
  return payer.architecture === "pma" ? scanPma(payer, clients, periods, sharedCosts) : scanLegacy(payer, clients, periods);
}

function blankPeriod() { return { aws: null, synced: null, status: "query_error", suggestion: "尚未扫描", billingGroupMember: false, billingGroupArn: null, customLineItemArn: null, customLineItemName: null, managedCustomLineItems: [] }; }
async function scanWithClients(payer, clients, selected = ["current", "previous"], previous = payer.snapshot, sharedCosts) {
  const periods = periodDefinitions(selected);
  const result = clients ? await collectBilling(payer, clients, periods, sharedCosts) : skippedSecondaryScan(periods);
  const old = new Map((previous?.accounts || []).map((account) => [account.id, account]));
  const warnings = result.diagnostics?.viewWarnings || [];
  const affectedByWarning = (account) => payer.architecture !== "cma" && warnings.some((warning) => warning.sourceAccountId && (account?.sourceAccountId === warning.sourceAccountId || String(account?.cma || "").includes(warning.sourceAccountId)));
  const pendingPeriod = (item) => ({ ...(item || blankPeriod()), status: "data_pending", suggestion: "AWS 账单数据待更新" });
  for (const account of result.accounts) {
    const prior = old.get(account.id);
    account.history = prior?.history || [];
    if (affectedByWarning(account) || affectedByWarning(prior)) {
      for (const period of periods) {
        if (account[period.key]?.status !== "query_error") continue;
        const priorPeriod = prior?.[period.key];
        account[period.key] = priorPeriod && !["query_error", "data_pending"].includes(priorPeriod.status) ? priorPeriod : pendingPeriod(account[period.key]);
      }
    }
    for (const key of ["current", "previous"]) if (!account[key]) {
      const definition = periodDefinitions([key])[0];
      account[key] = !selected.includes(key) && previous?.months?.[key] === definition.billingPeriod && prior?.[key]
        ? prior[key] : { ...blankPeriod(), ...(payer.architecture === "cma" && selected.includes(key) ? { status: "native_visible", suggestion: "该账期不在「原价」账单组内" } : {}) };
    }
    for (const period of periodDefinitions()) {
      const item = account[period.key];
      if (payer.suppressions.has(`${account.id}:${period.billingPeriod}`) && !item.customLineItemArn) { item.status = "manual_deleted"; item.suggestion = "已人工删除，本月不自动重建"; }
    }
  }
  const scannedIds = new Set(result.accounts.map((account) => account.id));
  if (warnings.length) {
    for (const prior of previous?.accounts || []) {
      if (scannedIds.has(prior.id) || !affectedByWarning(prior)) continue;
      const carried = { ...prior, history: prior.history || [] };
      for (const period of periods) if (carried[period.key]?.status === "query_error") carried[period.key] = pendingPeriod(carried[period.key]);
      result.accounts.push(carried);
    }
    result.accounts.sort((left, right) => String(left.name || left.id).localeCompare(String(right.name || right.id)));
  }
  const definitions = periodDefinitions();
  return { lastScanAt: new Date().toISOString(), months: Object.fromEntries(definitions.map((item) => [item.key, item.billingPeriod])), accounts: result.accounts, diagnostics: result.diagnostics };
}

async function saveSnapshot(payer, snapshot, status, message, automatic = false) {
  const serialized = JSON.stringify(snapshot);
  if (Buffer.byteLength(serialized, "utf8") > 350000) fail("扫描结果过大，已停止保存，请拆分账单主体");
  if (payer.architecture === "cma" && status === "success" && snapshot.diagnostics?.secondaryAccessSkipped?.current && !verifiedSecondaryMembers(payer.accountId, snapshot).some((member) => member.month === snapshot.months.current)) status = "secondary_skipped";
  const values = { ":snapshot": { S: serialized }, ":scan": { S: snapshot.lastScanAt }, ":status": { S: status }, ":message": { S: String(message || "").slice(0, 500) }, ":suppressions": { S: JSON.stringify([...payer.suppressions]) } };
  let expression = "SET supportBillingSnapshot=:snapshot, supportBillingLastScanAt=:scan, supportBillingLastStatus=:status, supportBillingLastMessage=:message, supportBillingSuppressions=:suppressions";
  if (automatic) { expression += ", supportBillingLastAutoSyncAt=:automatic"; values[":automatic"] = { S: new Date().toISOString() }; }
  const sameRegistration = payer.architecture === "cma" && payer.registeredAt;
  if (sameRegistration) values[":registeredAt"] = { S: payer.registeredAt };
  await dynamodb.send(new UpdateItemCommand({
    TableName: accountsTable, Key: { accountId: { S: payer.accountId } }, UpdateExpression: expression, ExpressionAttributeValues: values,
    ConditionExpression: sameRegistration ? "attribute_exists(accountId) AND createdAt = :registeredAt" : "attribute_exists(accountId)",
  }));
  payer.snapshot = snapshot; payer.lastScanAt = snapshot.lastScanAt; payer.lastStatus = status; payer.lastMessage = message;
  return snapshot;
}

async function saveAutoSyncPreference(payer) {
  await dynamodb.send(new UpdateItemCommand({
    TableName: accountsTable,
    Key: { accountId: { S: payer.accountId } },
    ConditionExpression: "attribute_exists(accountId)",
    UpdateExpression: "SET supportBillingAutoSyncOverrides=:overrides",
    ExpressionAttributeValues: { ":overrides": { S: JSON.stringify(payer.autoSyncOverrides) } },
  }));
}

async function setAutoSyncAction(payer, targetAccountId, enabled, persist = saveAutoSyncPreference) {
  if (payer.architecture === "cma") fail("二级 CMA 沿用账单同步计划，无需手动启停");
  const accountId = String(targetAccountId || "");
  if (!/^\d{12}$/.test(accountId)) fail("成员账号 ID 不正确");
  if (typeof enabled !== "boolean") fail("自动同步开关状态不正确");
  payer.autoSyncOverrides = { ...(payer.autoSyncOverrides || {}), [accountId]: enabled };
  decorateAutoSync(payer, payer.snapshot);
  await persist(payer);
  return { payer: publicPayer(payer), snapshot: payer.snapshot };
}

async function markFailure(payer, message) {
  const values = { ":status": { S: "failed" }, ":message": { S: String(message || "").slice(0, 500) } };
  const sameRegistration = payer.architecture === "cma" && payer.registeredAt;
  if (sameRegistration) values[":registeredAt"] = { S: payer.registeredAt };
  try {
    await dynamodb.send(new UpdateItemCommand({
      TableName: accountsTable, Key: { accountId: { S: payer.accountId } },
      UpdateExpression: "SET supportBillingLastStatus=:status, supportBillingLastMessage=:message",
      ConditionExpression: sameRegistration ? "attribute_exists(accountId) AND createdAt = :registeredAt" : "attribute_exists(accountId)",
      ExpressionAttributeValues: values,
    }));
  } catch (error) {
    if (error?.name !== "ConditionalCheckFailedException") throw error;
    // The portal account was removed or re-registered while scanning.
  }
}

function normalizeTargets(targets) { return new Set((Array.isArray(targets) ? targets : []).map(String).filter((value) => /^\d{12}$/.test(value)).slice(0, 500)); }
function addHistory(account, action, amount) { account.history = [{ date: new Date().toISOString(), action, amount: moneyString(amount) }, ...(account.history || [])].slice(0, 10); }
function moneyString(value) { return value === null || value === undefined ? "—" : `$${cents(value).toFixed(2)}`; }

async function listVersions(client, arn) {
  const result = []; let NextToken;
  do { const page = await client.send(new ListCustomLineItemVersionsCommand({ Arn: arn, MaxResults: 100, NextToken })); result.push(...(page.CustomLineItemVersions || [])); NextToken = page.NextToken; } while (NextToken);
  return result;
}

async function repairRanges(clients, snapshot, periodKey, targets) {
  let failed = 0; const seen = new Set(); const requested = [];
  for (const account of snapshot.accounts) {
    if (targets && !targets.has(account.id)) continue;
    const item = account[periodKey];
    if (item.status !== "period_range_error") continue;
    for (const managed of item.managedCustomLineItems || []) {
      if (!managed.arn || !managed.originalPeriod || managed.originalPeriod === managed.activePeriod || Math.abs(managed.chargeValue || 0) <= tolerance || seen.has(managed.arn)) continue;
      seen.add(managed.arn);
      const expectedName = `${prefix}${account.id}_${managed.originalPeriod.replace("-", "")}`;
      if (managed.name !== expectedName || managed.accountId !== account.id || !/^arn:aws[a-z-]*:billingconductor::\d{12}:customlineitem\/[A-Za-z0-9]+$/.test(managed.arn)) { failed += 1; continue; }
      try {
        const versions = await listVersions(clients.conductor, managed.arn);
        const valid = versions.some((version) => version.AccountId === account.id && version.Name === expectedName && version.StartBillingPeriod === managed.originalPeriod && (!version.EndBillingPeriod || version.EndBillingPeriod > managed.activePeriod));
        if (!valid) {
          failed += 1;
          item.status = "period_range_error";
          item.suggestion = "周期修正失败：账单项版本校验未通过";
          continue;
        }
      await clients.conductor.send(new DeleteCustomLineItemCommand({
        Arn: managed.arn,
        BillingPeriodRange: {
          InclusiveStartBillingPeriod: managed.activePeriod,
        },
      }));
        requested.push({ arn: managed.arn, accountId: account.id, activePeriod: managed.activePeriod, item });
      } catch (error) {
        failed += 1;
        item.status = "period_range_error";
        item.suggestion = `周期修正失败：${String(error?.message || error).slice(0, 180)}`;
      }
    }
  }
  if (!requested.length) return { repaired: 0, failed };
  const unresolved = await waitForRemovedCarryovers(clients.conductor, requested);
  for (const repair of requested) {
    if (!unresolved.has(repair.arn)) continue;
    failed += 1;
    repair.item.status = "period_range_error";
    repair.item.suggestion = "周期修正待确认：AWS 已接收删除，但旧费用暂未移除";
  }
  return { repaired: requested.length - unresolved.size, failed };
}

async function waitForRemovedCarryovers(client, repairs) {
  let unresolved = new Set(repairs.map((item) => item.arn));
  const periods = [...new Set(repairs.map((item) => item.activePeriod))];
  for (let attempt = 0; attempt < 5 && unresolved.size; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000 * (2 ** (attempt - 1))));
    try {
      const items = (await Promise.all(periods.map((period) => listCustomLineItems(client, period)))).flat();
      const byArn = new Map(items.map((item) => [item.Arn, item]));
      unresolved = new Set([...unresolved].filter((arn) => {
        const item = byArn.get(arn);
        return item && Math.abs(cliAmount(item) || 0) > tolerance;
      }));
    } catch {
      // A transient verification failure is retried; unresolved items fail closed.
    }
  }
  return unresolved;
}

export async function writeSync(payer, clients, snapshot, periodKey, targets, automatic = false, repaired = 0, repairFailed = 0, persist = saveSnapshot) {
  const period = snapshot.months[periodKey];
  const summary = { created: 0, updated: 0, repaired, deleted: 0, failed: repairFailed, skipped: 0, syncedAmount: 0 };
  for (const account of snapshot.accounts) {
    if (targets && !targets.has(account.id)) continue;
    const item = account[periodKey];
    if (!["create", "update"].includes(item.status) || item.aws === null || item.aws <= 0 || item.billingGroupMember === false || !item.billingGroupArn || (item.status === "update" && !item.customLineItemArn)) { summary.skipped += 1; continue; }
    const amount = cents(item.aws); const name = `${prefix}${account.id}_${period.replace("-", "")}`; const description = `AWS Business Support+ fee (${period})`;
    const action = item.status;
    try {
      if (payer.architecture === "cma") {
        if (!item.customerViewVerified || !item.parentPmaName || !isOriginalPriceName(item.billingGroupName) || !isOwnedGroup(item.billingGroupArn, payer.accountId) || !Number.isFinite(amount)) {
          throw new Error("二级原价账单组或客户可见费用未通过校验");
        }
        if (action === "update") {
          if (!isOwnedLineItem(item.customLineItemArn, payer.accountId)) throw new Error("账单项不属于此 CMA");
          const versions = await listVersions(clients.conductor, item.customLineItemArn);
          if (!versions.some((version) => version.AccountId === account.id && version.Name === name && version.Description === description
            && version.BillingGroupArn === item.billingGroupArn && version.ChargeDetails?.Type === "FEE"
            && version.StartBillingPeriod === period && version.EndBillingPeriod === monthAfter(period))) {
            throw new Error("账单项未确认只覆盖本账期，未更新");
          }
        }
      }
      if (item.status === "create") {
        const response = await clients.conductor.send(new CreateCustomLineItemCommand({ ClientToken: `nexus-support-${payer.accountId}-${account.id}-${period.replace("-", "")}`, Name: name, Description: description, BillingGroupArn: item.billingGroupArn, BillingPeriodRange: supportBillingRange(period), ChargeDetails: { Flat: { ChargeValue: amount }, Type: "FEE" }, AccountId: account.id, ComputationRule: "CONSOLIDATED" }));
        item.customLineItemArn = response.Arn; summary.created += 1;
      } else {
        try {
          await clients.conductor.send(new UpdateCustomLineItemCommand({
            Arn: item.customLineItemArn,
            Name: name,
            Description: description,
            ChargeDetails: { Flat: { ChargeValue: amount } },
            ...(payer.architecture === "cma" || periodKey === "previous" ? { BillingPeriodRange: supportBillingRange(period) } : {}),
          }));
        } catch (error) {
          if (payer.architecture === "cma" || !/invalid custom line item billing period range/i.test(String(error?.message || error))) throw error;
          const staleArn = item.customLineItemArn;
          const versions = await listVersions(clients.conductor, staleArn);
          const valid = versions.some((version) => version.AccountId === account.id && version.Name === name && version.StartBillingPeriod === period);
          if (!valid) throw new Error("账单项安全校验未通过，未执行重建");
          await clients.conductor.send(new DeleteCustomLineItemCommand({
            Arn: staleArn,
            ...(periodKey === "previous" ? { BillingPeriodRange: supportBillingRange(period) } : {}),
          }));
          const unresolved = await waitForRemovedCarryovers(clients.conductor, [{ arn: staleArn, activePeriod: period }]);
          if (unresolved.has(staleArn)) throw new Error("AWS 已接收删除，但异常账单项暂未移除");
          const response = await clients.conductor.send(new CreateCustomLineItemCommand({
            ClientToken: `nexus-repair-${payer.accountId}-${account.id}-${period.replace("-", "")}-${staleArn.split("/").pop()}`.slice(0, 64),
            Name: name,
            Description: description,
            BillingGroupArn: item.billingGroupArn,
            BillingPeriodRange: supportBillingRange(period),
            ChargeDetails: { Flat: { ChargeValue: amount }, Type: "FEE" },
            AccountId: account.id,
            ComputationRule: "CONSOLIDATED",
          }));
          item.customLineItemArn = response.Arn;
          summary.repaired += 1;
        }
        summary.updated += 1;
      }
      summary.syncedAmount = cents(summary.syncedAmount + amount);
      item.customLineItemName = name; item.synced = amount; item.status = "normal"; item.suggestion = "金额一致"; addHistory(account, automatic ? "自动同步" : action === "create" ? "创建" : "更新", amount);
    } catch (error) {
      if (payer.architecture === "cma" && billingAccessDenied(error)) {
        markSecondaryAccessSkipped(snapshot.diagnostics ||= {}, periodKey, item);
        summary.skipped += 1;
      } else {
        summary.failed += 1; item.status = "query_error"; item.suggestion = `同步失败：${error?.message || error}`;
      }
    }
  }
  if (snapshot.diagnostics?.secondaryAccessSkipped?.[periodKey] && verifiedSecondaryMembers(payer.accountId, snapshot).some((member) => member.month === period)) {
    snapshot.diagnostics.groupStatus[periodKey] = "部分二级账单项权限不足，已跳过";
  }
  const warningCount = supportWarningCount(payer, snapshot);
  const message = snapshot.diagnostics?.groupStatus?.[periodKey] || `创建 ${summary.created}，更新 ${summary.updated}，修正 ${summary.repaired}，失败 ${summary.failed}${warningCount ? `，${warningCount} 个账单视图本次跳过` : ""}`;
  await persist(payer, snapshot, summary.failed || warningCount ? "partial" : "success", message, automatic);
  return { summary, snapshot };
}

async function scanAction(payer, persist = saveSnapshot) {
  const clients = await openBillingClients(payer);
  const snapshot = await scanWithClients(payer, clients);
  const warningCount = supportWarningCount(payer, snapshot);
  await persist(payer, snapshot, warningCount ? "partial" : "success", snapshot.diagnostics?.groupStatus?.current || (warningCount ? `${warningCount} 个账单视图本次跳过` : `扫描 ${snapshot.accounts.length} 个账号`));
  return snapshot;
}

function beijingDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

function scannedSuccessfullyToday(payer, now = new Date()) {
  return Boolean(payer.snapshot && payer.lastScanAt && payer.lastStatus === "success" && beijingDate(payer.lastScanAt) === beijingDate(now));
}

function beijingDayNumber(value) {
  const parts = chinaDateParts(value);
  return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86400000);
}

export function supportBillingScheduleDecision(payer, now = new Date()) {
  const current = chinaDateParts(now);
  const daysInMonth = new Date(Date.UTC(current.year, current.month, 0)).getUTCDate();
  const monthEndDaily = current.day >= daysInMonth - 2;
  if (scannedSuccessfullyToday(payer, now)) return { due: false, reason: "already-successful-today", monthEndDaily, elapsedDays: 0 };

  const lastAutomatic = new Date(payer.lastAutoSyncAt || "");
  const elapsedDays = Number.isNaN(lastAutomatic.getTime()) ? null : beijingDayNumber(now) - beijingDayNumber(lastAutomatic);
  if (monthEndDaily) return { due: true, reason: "month-end-daily", monthEndDaily, elapsedDays };
  if (current.day <= 10) return { due: true, reason: "previous-month-closeout", monthEndDaily, elapsedDays };
  if (elapsedDays === null) return { due: true, reason: "first-automatic-scan", monthEndDaily, elapsedDays };
  return { due: elapsedDays >= 3, reason: elapsedDays >= 3 ? "three-day-cadence" : "waiting-three-day-cadence", monthEndDaily, elapsedDays };
}

export function scheduledSupportPeriods(now = new Date()) {
  return chinaDateParts(now).day <= 10 ? ["previous", "current"] : ["current"];
}

export function executedSupportBillingResults(results) {
  return results.filter((item) => item.skipped !== true);
}

function notificationText(value) {
  return String(value ?? "").replace(/[<>&`\r\n]/g, " ").trim().slice(0, 80);
}

async function loadSupportWebhookUrl() {
  if (supportWebhookUrl) return supportWebhookUrl;
  if (!supportWebhookSecretId) throw new Error("企业微信机器人未配置");
  if (!supportWebhookUrlPromise) {
    supportWebhookUrlPromise = secrets.send(new GetSecretValueCommand({ SecretId: supportWebhookSecretId })).then((result) => {
      if (!result.SecretString) throw new Error("企业微信机器人密钥为空");
      let value = result.SecretString.trim();
      try {
        const parsed = JSON.parse(value);
        value = String(parsed.webhookUrl || parsed.url || "").trim();
      } catch {}
      return value;
    }).catch((error) => {
      supportWebhookUrlPromise = undefined;
      throw error;
    });
  }
  return supportWebhookUrlPromise;
}

async function sendSupportWebhook(content) {
  const webhook = new URL(await loadSupportWebhookUrl());
  if (webhook.protocol !== "https:" || webhook.hostname !== "qyapi.weixin.qq.com" || webhook.pathname !== "/cgi-bin/webhook/send" || !webhook.searchParams.get("key")) throw new Error("企业微信机器人地址不正确");
  const response = await fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ msgtype: "markdown", markdown: { content } }),
    signal: AbortSignal.timeout(6000),
  });
  const payload = await response.json();
  if (!response.ok || payload?.errcode !== 0) throw new Error(payload?.errmsg || `企业微信通知失败：HTTP ${response.status}`);
}

function pendingSupportCount(snapshot, periodKey) {
  const pendingStatuses = new Set(["create", "update", "period_range_error", "query_error", "data_pending", "zero_risk", "mapping_error", "duplicate_cli"]);
  return (snapshot.accounts || []).filter((account) => pendingStatuses.has(account?.[periodKey]?.status)).length;
}

function supportScanDiagnostics(snapshot, previousSnapshot) {
  const currentIds = new Set((snapshot?.accounts || []).map((account) => account.id));
  const previousIds = new Set((previousSnapshot?.accounts || []).map((account) => account.id));
  const refreshed = snapshot?.diagnostics?.accountDiscoveryRefreshed === true;
  const comparable = refreshed && Array.isArray(previousSnapshot?.accounts);
  return {
    refreshed,
    scannedAccounts: currentIds.size,
    addedAccounts: comparable ? [...currentIds].filter((accountId) => !previousIds.has(accountId)).length : null,
    removedAccounts: comparable ? [...previousIds].filter((accountId) => !currentIds.has(accountId)).length : null,
    error: snapshot?.diagnostics?.discoveryError || "",
  };
}

function supportSyncChanges(payer, snapshot, periodKey, targets, beforeSync) {
  return snapshot.accounts.filter((account) => !targets || targets.has(account.id)).flatMap((account) => {
    const before = beforeSync.get(account.id);
    const after = account[periodKey];
    if (!before || after.status === "secondary_skipped" || (before.synced === after.synced && !["create", "update", "period_range_error"].includes(before.status))) return [];
    const previousAmount = before.synced === null ? "未创建" : moneyString(before.synced);
    const confirmedAmount = after.synced ?? (after.aws === 0 ? 0 : null);
    const nextAmount = after.status === "normal" && confirmedAmount !== null ? moneyString(confirmedAmount) : "未完成";
    const cmaWrite = payer.architecture === "cma" && ["create", "update"].includes(before.status)
      && after.status === "normal" && after.customLineItemArn && before.synced !== after.synced;
    return [{
      accountId: account.id, accountName: account.name, previousAmount, nextAmount,
      ...(cmaWrite ? { secondaryGroup: after.billingGroupName, parentPmaName: after.parentPmaName } : {}),
    }];
  });
}

function actionableSupportWarnings(payer, snapshot) {
  const warnings = snapshot?.diagnostics?.viewWarnings || [];
  return [...new Map(warnings.filter((warning) => {
    const message = String(warning.error || "");
    const duplicateDiscoverySummary = warning.sourceAccountId === payer.accountId && message.includes("成员账号名单未完整刷新");
    const unavailablePreviousView = warning.period === "previous" && message.includes("当前账期没有可用账单视图");
    return !duplicateDiscoverySummary && !unavailablePreviousView;
  }).map((warning) => [`${warning.period || "current"}:${warning.sourceAccountId || warning.viewName}`, warning])).values()];
}

function supportWarningCount(payer, snapshot) {
  return new Set(actionableSupportWarnings(payer, snapshot).map((warning) => warning.sourceAccountId || warning.viewName).filter(Boolean)).size;
}

function supportChangeLines(changes) {
  const secondaryGroups = new Map();
  const lines = [];
  for (const change of changes.slice(0, 10)) {
    const periodLabel = change.periodKey === "previous" ? "上月 · " : "";
    const name = notificationText(change.accountName);
    const payer = notificationText(change.payerName);
    const amounts = `${change.previousAmount} → ${change.nextAmount}`;
    if (!change.secondaryGroup || !change.parentPmaName) {
      lines.push(`${periodLabel}${payer} · ${name}：${amounts}`);
      continue;
    }
    const group = notificationText(change.secondaryGroup);
    const groupLabel = group === "原价" ? group : `原价（${group}）`;
    const heading = `**${periodLabel}${notificationText(change.parentPmaName)} → ${payer}｜${groupLabel}**`;
    const members = secondaryGroups.get(heading) || [];
    members.push(`${name}（${change.accountId}）：${amounts}\n此用户已加二级账单组 已开启二级同步`);
    secondaryGroups.set(heading, members);
  }
  for (const [heading, members] of secondaryGroups) lines.push("", heading, ...members.flatMap((member, index) => index ? ["", member] : [member]));
  if (changes.length > 10) lines.push(`另有 ${changes.length - 10} 项费用更新，请在网页查看`);
  return lines;
}

export function supportDataWarnings(payer, snapshot) {
  const count = supportWarningCount(payer, snapshot);
  return count ? [`${notificationText(payer.remark)}：${count} 个账单视图暂无数据，本次跳过`] : [];
}

export function supportSyncNotificationContents(payer, snapshot, periodKey, targets, automatic, summary, beforeSync, now = new Date()) {
  const changes = supportSyncChanges(payer, snapshot, periodKey, targets, beforeSync);
  const details = supportChangeLines(changes.map((change) => ({ ...change, payerName: payer.remark, periodKey })));
  const summaryLine = [summary.failed ? `失败 ${summary.failed}` : "", summary.repaired ? `修正 ${summary.repaired}` : ""].filter(Boolean).join("｜");
  const time = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  const title = summary.failed ? "Support+ 对账失败" : changes.length ? "Support+ 费用更新" : "Support+ 对账完成";
  return [[
    `**${title}｜${time}**`,
    ...(summaryLine ? [summaryLine] : []),
    ...(!changes.length ? ["无费用变化"] : []),
    ...details,
  ].join("\n")];
}

async function sendSupportSyncNotification(payer, snapshot, periodKey, targets, automatic, summary, beforeSync) {
  const contents = supportSyncNotificationContents(payer, snapshot, periodKey, targets, automatic, summary, beforeSync);
  for (const [index, content] of contents.entries()) {
    if (index) await new Promise((resolve) => setTimeout(resolve, 3100));
    await sendSupportWebhook(content);
  }
}

export function dailySupportSyncNotificationContent(results, now = new Date()) {
  const payerFailures = results.filter((item) => item.error);
  const totals = results.reduce((sum, item) => ({
    pending: sum.pending + Number(item.pending || 0),
    synced: sum.synced + Number(item.synced || 0),
    repaired: sum.repaired + Number(item.repaired || 0),
    failed: sum.failed + Number(item.failed || 0),
  }), { pending: 0, synced: 0, repaired: 0, failed: 0 });
  const changes = results.flatMap((item) => (item.changes || []).map((change) => ({ ...change, payerName: item.payerName })));
  const time = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  const failureLines = payerFailures.map((item) => `${notificationText(item.payerName || item.accountId)}：执行失败，请在网页查看`);
  const totalFailures = totals.failed + failureLines.length;
  const hasChanges = totals.synced > 0;
  const fullyRefreshed = results.length > 0 && results.every((item) => !item.error && item.scan?.refreshed === true);
  const addedAccounts = results.reduce((sum, item) => sum + Number(item.scan?.addedAccounts || 0), 0);
  const title = totalFailures ? "Support+ 对账失败" : hasChanges ? "Support+ 费用更新" : "Support+ 对账完成";
  const summary = [totalFailures ? `失败 ${totalFailures}` : "", totals.repaired ? `修正 ${totals.repaired}` : ""].filter(Boolean).join("｜");
  const changeLines = supportChangeLines(changes);
  return [
    `**${title}｜${time}**`,
    ...(summary ? [summary] : []),
    ...(!hasChanges && !totalFailures ? [fullyRefreshed && addedAccounts ? `新增账号 ${addedAccounts} 个` : "无费用变化"] : []),
    ...changeLines,
    ...failureLines,
  ].join("\n");
}

async function sendDailySupportSyncNotification(results) {
  const content = dailySupportSyncNotificationContent(results);
  await sendSupportWebhook(content);
}

export function supportScanSummaryContent(payers, now = new Date()) {
  const time = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  const money = (value) => value === null || value === undefined ? "未创建" : `USD ${cents(value).toFixed(2)}`;
  const changes = payers.flatMap((payer) => (payer.snapshot?.accounts || []).flatMap((account) => {
    const item = account.current;
    if (!item || !["create", "update", "period_range_error"].includes(item.status)) return [];
    return [`${notificationText(payer.remark)} · ${notificationText(account.name)}：${money(item.synced)} → ${money(item.aws)}`];
  }));
  const failures = payers.filter((payer) => payer.lastStatus === "failed").map((payer) => `${notificationText(payer.remark)}：${notificationText(payer.lastMessage || "扫描失败")}`);
  const details = [...changes, ...failures];
  const visible = details.slice(0, 12);
  if (details.length > visible.length) visible.push(`另有 ${details.length - visible.length} 项，请在网页查看`);
  return [
    `**Support+ 扫描完成｜${time}**`,
    ...(visible.length ? visible : ["无费用变化"]),
  ].join("\n");
}

async function sendSupportScanSummaryNotification(payers) {
  await sendSupportWebhook(supportScanSummaryContent(payers));
}

export async function sendSupportBillingNotificationHealthcheck() {
  const payers = await listPayers();
  await sendSupportScanSummaryNotification(payers);
  return { notified: true, accounts: payers.length };
}

async function syncAction(payer, periodKey, targets, automatic = false, persist = saveSnapshot, notify = true, sharedCosts) {
  const clients = await openBillingClients(payer);
  const previousSnapshot = payer.snapshot;
  const scanPeriods = payer.architecture === "cma" ? [periodKey] : automatic ? ["current"] : ["current", "previous"];
  let snapshot = await scanWithClients(payer, clients, scanPeriods, payer.snapshot, sharedCosts);
  const writeTargets = automatic ? new Set(snapshot.accounts.filter((account) => accountAutoSyncEnabled(payer, account.id)).map((account) => account.id)) : targets;
  const beforeSync = new Map(snapshot.accounts.filter((account) => !writeTargets || writeTargets.has(account.id)).map((account) => [account.id, { synced: account[periodKey].synced, status: account[periodKey].status }]));
  const repair = payer.architecture === "cma" ? { repaired: 0, failed: 0 } : await repairRanges(clients, snapshot, periodKey, writeTargets);
  if (repair.repaired) snapshot = await scanWithClients(payer, clients, scanPeriods, snapshot, sharedCosts);
  const result = await writeSync(payer, clients, snapshot, periodKey, writeTargets, automatic, repair.repaired, repair.failed, persist);
  const changes = supportSyncChanges(payer, result.snapshot, periodKey, writeTargets, beforeSync);
  const warnings = supportDataWarnings(payer, result.snapshot);
  result.summary.pending = pendingSupportCount(result.snapshot, periodKey);
  result.summary.synced = changes.length;
  const scan = supportScanDiagnostics(result.snapshot, previousSnapshot);
  const permissionSkipOnly = result.snapshot.diagnostics?.secondaryAccessSkipped?.[periodKey] && !result.summary.failed && !changes.length && !warnings.length;
  if (notify && !permissionSkipOnly) {
    try { await sendSupportSyncNotification(payer, result.snapshot, periodKey, writeTargets, automatic, result.summary, beforeSync); }
    catch (error) { console.error("Support billing WeCom notification failed", error); }
  }
  return { ...result, changes, warnings, scan };
}

export async function syncScheduledPeriodsAction(payer, periodKeys, sharedCosts, persist = saveSnapshot, open = clientsFor) {
  const clients = await openBillingClients(payer, open);
  const previousSnapshot = payer.snapshot;
  let snapshot = await scanWithClients(payer, clients, periodKeys, previousSnapshot, sharedCosts);
  const writeTargets = new Set(snapshot.accounts.filter((account) => accountAutoSyncEnabled(payer, account.id)).map((account) => account.id));
  const summary = { created: 0, updated: 0, repaired: 0, deleted: 0, failed: 0, skipped: 0, syncedAmount: 0, pending: 0, synced: 0 };
  const changes = [];
  const noPersist = async (_payer, value) => value;

  for (const periodKey of periodKeys) {
    const beforeSync = new Map(snapshot.accounts.filter((account) => writeTargets.has(account.id)).map((account) => [account.id, { synced: account[periodKey].synced, status: account[periodKey].status }]));
    const repair = payer.architecture === "cma" ? { repaired: 0, failed: 0 } : await repairRanges(clients, snapshot, periodKey, writeTargets);
    if (repair.repaired) snapshot = await scanWithClients(payer, clients, periodKeys, snapshot, sharedCosts);
    const result = await writeSync(payer, clients, snapshot, periodKey, writeTargets, true, repair.repaired, repair.failed, noPersist);
    snapshot = result.snapshot;
    const periodChanges = supportSyncChanges(payer, snapshot, periodKey, writeTargets, beforeSync).map((change) => ({ ...change, periodKey }));
    for (const key of ["created", "updated", "repaired", "deleted", "failed", "skipped", "syncedAmount"]) summary[key] = cents(summary[key] + Number(result.summary[key] || 0));
    summary.pending += pendingSupportCount(snapshot, periodKey);
    summary.synced += periodChanges.length;
    changes.push(...periodChanges);
  }

  const warnings = supportDataWarnings(payer, snapshot);
  const warningCount = supportWarningCount(payer, snapshot);
  const message = snapshot.diagnostics?.groupStatus?.current || `创建 ${summary.created}，更新 ${summary.updated}，修正 ${summary.repaired}，失败 ${summary.failed}${warningCount ? `，${warningCount} 个账单视图本次跳过` : ""}`;
  const skipped = payer.architecture === "cma" && periodKeys.every((key) => snapshot.diagnostics?.secondaryAccessSkipped?.[key])
    && !summary.failed && !warnings.length && !changes.length;
  await persist(payer, snapshot, summary.failed || warnings.length ? "partial" : skipped ? "secondary_skipped" : "success", message, true);
  return { summary, snapshot, changes, warnings, scan: supportScanDiagnostics(snapshot, previousSnapshot),
    ...(skipped ? { skipped: true, skipReason: "secondary-access-unavailable" } : {}),
  };
}

async function deleteAction(payer, periodKey, targets, persist = saveSnapshot) {
  if (payer.architecture === "cma") fail("二级 CMA 不支持在此删除账单项");
  const clients = await clientsFor(payer);
  const snapshot = await scanWithClients(payer, clients);
  const period = snapshot.months[periodKey];
  const summary = { created: 0, updated: 0, repaired: 0, deleted: 0, failed: 0, skipped: 0 };
  const requested = [];
  for (const account of snapshot.accounts) {
    if (!targets.has(account.id)) continue;
    const item = account[periodKey]; const expected = `${prefix}${account.id}_${period.replace("-", "")}`;
    if (!item.customLineItemArn || item.customLineItemName !== expected) { summary.skipped += 1; continue; }
    try {
      await clients.conductor.send(new DeleteCustomLineItemCommand({
        Arn: item.customLineItemArn,
        ...(periodKey === "previous" ? { BillingPeriodRange: { InclusiveStartBillingPeriod: period } } : {}),
      }));
      requested.push({ arn: item.customLineItemArn, activePeriod: period, account, item });
    } catch (error) { summary.failed += 1; item.status = "query_error"; item.suggestion = `删除失败：${error?.message || error}`; }
  }
  const unresolved = requested.length ? await waitForNeutralizedCarryovers(clients.conductor, requested) : new Set();
  for (const request of requested) {
    if (unresolved.has(request.arn)) {
      summary.failed += 1;
      request.item.status = "query_error";
      request.item.suggestion = "删除失败：AWS 返回成功，但账单项仍然存在";
      continue;
    }
    payer.suppressions.add(`${request.account.id}:${period}`);
    request.item.synced = null; request.item.customLineItemArn = null; request.item.customLineItemName = null;
    request.item.status = "manual_deleted"; request.item.suggestion = "已人工删除，本月不自动重建";
    addHistory(request.account, "删除", null); summary.deleted += 1;
  }
  await persist(payer, snapshot, summary.failed ? "partial" : "success", `删除 ${summary.deleted}，失败 ${summary.failed}`);
  return { summary, snapshot };
}

export function isSupportBillingScheduledEvent(event) { return event?.task === "support-billing"; }

export async function preflightSupportBillingAccess() {
  // A CMA may intentionally have no second-level access. The normal scan checks
  // it separately; only the required primary payers belong in this healthcheck.
  return verifyManagedRoleAccess({ accounts: (await listPayers()).filter((payer) => payer.architecture !== "cma"), roleName: automationRole, sessionPrefix: "nexus-support-check" });
}

export async function runScheduledSupportBilling({ now = new Date() } = {}) {
  const payers = await listPayers(); const results = [];
  const sharedCosts = createPmaDiscovery(payers);
  payers.sort((left, right) => Number(left.architecture === "cma") - Number(right.architecture === "cma"));
  for (const payer of payers) {
    const schedule = supportBillingScheduleDecision(payer, now);
    if (!schedule.due) {
      results.push({ accountId: payer.accountId, payerName: payer.remark, skipped: true, skipReason: schedule.reason, schedule });
      continue;
    }
    try {
      const value = await syncScheduledPeriodsAction(payer, scheduledSupportPeriods(now), sharedCosts);
      results.push({ accountId: payer.accountId, payerName: payer.remark, ...value.summary, changes: value.changes, warnings: value.warnings, scan: value.scan, schedule,
        ...(value.skipped ? { skipped: true, skipReason: value.skipReason } : {}),
      });
    }
    catch (error) { await markFailure(payer, error?.message || "自动对账失败"); results.push({ accountId: payer.accountId, payerName: payer.remark, error: error?.message || "自动对账失败", schedule }); }
  }
  const executed = executedSupportBillingResults(results);
  if (executed.length) {
    try { await sendDailySupportSyncNotification(executed); }
    catch (error) { console.error("Support billing scheduled summary notification failed", error); }
  }
  return { accounts: results.length, executed: executed.length, skipped: results.length - executed.length, results };
}

export async function runLocalSupportBillingAction({ payer: source, state = {}, body, persist }) {
  const autoSyncOverrides = normalizeAutoSyncOverrides(state.autoSyncOverrides || source.autoSyncOverrides || {});
  const payer = { ...source, autoSyncOverrides, snapshot: null, suppressions: new Set(state.suppressions || []), lastScanAt: state.lastScanAt || "", lastAutoSyncAt: state.lastAutoSyncAt || "" };
  payer.snapshot = decorateAutoSync(payer, normalizeMappingStatuses(state.snapshot || null));
  const saveLocal = async (target, snapshot, status, message, automatic = false) => {
    target.snapshot = snapshot;
    target.lastScanAt = snapshot.lastScanAt;
    if (automatic) target.lastAutoSyncAt = new Date().toISOString();
    await persist({ ...state, snapshot, autoSyncOverrides: target.autoSyncOverrides, suppressions: [...target.suppressions], status, message, lastScanAt: snapshot.lastScanAt, lastAutoSyncAt: target.lastAutoSyncAt || "" });
    return snapshot;
  };
  if (body.action === "set_auto_sync") return setAutoSyncAction(payer, body.targetAccountId, body.enabled, async (target) => {
    await persist({ ...state, snapshot: target.snapshot, autoSyncOverrides: target.autoSyncOverrides, suppressions: [...target.suppressions], lastScanAt: target.lastScanAt || "", lastAutoSyncAt: target.lastAutoSyncAt || "" });
  });
  const period = requestedPeriod(body.period);
  if (period !== "current" && period !== "previous") {
    if (body.action === "snapshot") return { payer: publicPayer(payer), snapshot: decorateAutoSync(payer, state.historicalSnapshots?.[period] || null) };
    if (body.action !== "scan") fail("历史账期仅支持查看，不能同步或删除");
    const snapshot = await scanHistoricalAction(payer, period, async (_payer, value) => {
      const allowed = new Set(historicalPeriods().map((item) => item.billingPeriod));
      const histories = Object.fromEntries(Object.entries(state.historicalSnapshots || {}).filter(([month]) => allowed.has(month)));
      await persist({ ...state, historicalSnapshots: { ...histories, [period]: value } });
    });
    return { payer: publicPayer(payer), snapshot };
  }
  if (body.action === "scan") return { payer: publicPayer(payer), snapshot: await scanAction(payer, saveLocal) };
  const targets = normalizeTargets(body.targets);
  if (!targets.size) fail("请选择需要处理的成员账号");
  if (body.action === "sync") return syncAction(payer, period, targets, false, saveLocal);
  if (body.action === "delete") return deleteAction(payer, period, targets, saveLocal);
  fail("Invalid local Support billing action");
}

export async function handleSupportBillingRequest({ method, body, identity }) {
  if (identity?.role !== "super_admin" && identity?.role !== "admin") fail("Administrator permission required", 403);
  if (method === "GET") return { payers: (await listPayers()).map(publicPayer) };
  if (method !== "POST") fail("Method not allowed", 405);
  if (body.action === "notify_scan_summary") {
    const requestedIds = new Set(Array.isArray(body.accountIds) ? body.accountIds.map(String).filter((value) => /^\d{12}$/.test(value)) : []);
    const payers = (await listPayers()).filter((payer) => !requestedIds.size || requestedIds.has(payer.accountId));
    if (!payers.length) fail("没有可汇总的代付账号");
    await sendSupportScanSummaryNotification(payers);
    return { notified: true, accounts: payers.length };
  }
  const payer = await requirePayer(String(body.accountId || ""));
  if (body.action === "set_auto_sync") return setAutoSyncAction(payer, body.targetAccountId, body.enabled);
  const period = requestedPeriod(body.period);
  if (period !== "current" && period !== "previous") {
    if (body.action === "snapshot") return { payer: publicPayer(payer), snapshot: readHistoricalSnapshot(payer, period)
      || (payer.architecture === "cma" ? { lastScanAt: "", months: Object.fromEntries(periodDefinitions().map((item) => [item.key, item.billingPeriod])), historyMonth: period, accounts: [] } : null) };
    if (body.action !== "scan") fail("历史账期仅支持查看，不能同步或删除");
    return { payer: publicPayer(payer), snapshot: await scanHistoricalAction(payer, period) };
  }
  if (body.action === "snapshot") return { payer: publicPayer(payer), snapshot: payer.snapshot || { lastScanAt: "", months: Object.fromEntries(periodDefinitions().map((item) => [item.key, item.billingPeriod])), accounts: [] } };
  if (body.action === "scan") {
    if (scannedSuccessfullyToday(payer)) return { payer: publicPayer(payer), snapshot: payer.snapshot, skipped: true, message: "今日已同步，已跳过重复扫描" };
    try { return { payer: publicPayer(payer), snapshot: await scanAction(payer) }; }
    catch (error) {
      try { await markFailure(payer, error?.message || "扫描失败"); } catch {}
      throw error;
    }
  }
  const targets = normalizeTargets(body.targets);
  if (!targets.size) fail("请选择需要处理的成员账号");
  if (body.action === "sync") return syncAction(payer, period, targets);
  if (body.action === "delete") return deleteAction(payer, period, targets);
  fail("Invalid Support billing action");
}
