import { BatchWriteItemCommand, DynamoDBClient, PutItemCommand, QueryCommand, ScanCommand } from "@aws-sdk/client-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { assumeManagedRole, verifyManagedRoleAccess } from "./cross-account.mjs";
import { GetAwsOpportunitySummaryCommand, GetOpportunityCommand, ListOpportunitiesCommand, PartnerCentralSellingClient } from "@aws-sdk/client-partnercentral-selling";
import { GetBenefitApplicationCommand, ListBenefitAllocationsCommand, ListBenefitApplicationsCommand, PartnerCentralBenefitsClient } from "@aws-sdk/client-partnercentral-benefits";

const REGION = process.env.AWS_REGION || "us-east-1";
const PARTNER_REGION = process.env.APN_PARTNER_REGION || "us-east-1";
const ACCOUNTS_TABLE = process.env.ACCOUNTS_TABLE || "TontianAwsAccessAccounts";
const GROUPS_TABLE = process.env.GROUPS_TABLE || "TontianAwsAccessGroups";
const MONITOR_TABLE = process.env.APN_MONITOR_TABLE || "TontianApnMonitor";
const APN_ACCOUNT_ID = process.env.APN_ACCOUNT_ID || "";
const WEBHOOK_URL = process.env.WECOM_APN_WEBHOOK_URL || process.env.WECOM_SUPPORT_WEBHOOK_URL || "";
const WEBHOOK_SECRET_ID = process.env.WECOM_APN_WEBHOOK_SECRET_ID || "";
const db = new DynamoDBClient({ region: REGION });
const secrets = new SecretsManagerClient({ region: REGION });
const BENEFIT_WATCH_PREFIX = "WATCH_BENEFIT#";
const BENEFIT_ID = /^benappl-[0-9a-z]{14}$/;
let webhookUrlPromise;

const DEFAULT_APN_QUICK_LINKS = [
  { id: "support-cases", name: "创建工单", url: "https://partnercentral.awspartner.com/partnercentral2/s/zh-CN/support-cases" },
  { id: "wa-funding", name: "WA 资金支持", url: "https://012994659181-pff4pbg5.us-east-1.console.aws.amazon.com/partnercentral/funding?region=us-east-1" },
  { id: "billing-transfer", name: "账单转账", url: "https://012994659181-pff4pbg5.us-east-1.console.aws.amazon.com/partnercentral/channel?region=us-east-1" },
  { id: "opportunities", name: "PO / 商机管理", url: "https://012994659181-pff4pbg5.us-east-1.console.aws.amazon.com/partnercentral/opportunities?region=us-east-1" },
];

export const APN_MONITOR_TEMPLATES = [
  { id: "all", label: "全部", resourceTypes: [] },
  { id: "opportunity", label: "商机", resourceTypes: ["opportunity"] },
  { id: "benefit", label: "券申请", resourceTypes: ["benefit_application"] },
];

export const DEFAULT_MONITOR_RULES = [
  { id: "opportunity.awsStage", label: "商机 AWS 阶段变化", resourceType: "opportunity", field: "awsStage", enabled: true },
  { id: "benefit.stage", label: "券申请阶段变化", resourceType: "benefit_application", field: "stage", enabled: true },
  { id: "benefit.status", label: "券审批状态变化", resourceType: "benefit_application", field: "status", enabled: true },
  { id: "allocation.status", label: "资金分配状态变化", resourceType: "benefit_allocation", field: "status", enabled: true },
  { id: "po.status", label: "PO 状态变化", resourceType: "purchase_order", field: "status", enabled: true },
];

function attributeText(value) {
  if (!value) return "";
  if (typeof value.S === "string") return value.S;
  if (typeof value.N === "string") return value.N;
  return "";
}

function simpleItem(item) {
  return Object.fromEntries(Object.entries(item || {}).map(([key, value]) => [key, attributeText(value)]));
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function safeJson(value, max = 120000) {
  const result = JSON.stringify(value ?? null);
  return result.length <= max ? result : `${result.slice(0, max)}...`;
}

function iso(value) {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

async function scanAll(TableName) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const result = await db.send(new ScanCommand({ TableName, ExclusiveStartKey }));
    items.push(...(result.Items || []));
    ExclusiveStartKey = result.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function findApnAccounts() {
  const accounts = (await scanAll(ACCOUNTS_TABLE)).map(simpleItem);
  if (/^\d{12}$/.test(APN_ACCOUNT_ID)) {
    const account = accounts.find((item) => item.accountId === APN_ACCOUNT_ID);
    return [{ accountId: APN_ACCOUNT_ID, name: account?.remark || account?.name || "APN", region: account?.region || PARTNER_REGION }];
  }
  const groups = (await scanAll(GROUPS_TABLE)).map(simpleItem);
  const groupIds = new Set(groups.filter((group) => String(group.name).trim().toUpperCase() === "APN").map((group) => group.groupId));
  return accounts.filter((account) => /^\d{12}$/.test(account.accountId || "") && groupIds.has(account.groupId)).map((account) => ({
    accountId: account.accountId,
    name: account.remark || account.name || "APN",
    region: account.region || PARTNER_REGION,
  }));
}

async function partnerClients(accountId) {
  const credentials = await assumeManagedRole({
    roleArn: `arn:aws:iam::${accountId}:role/TontianOperationsRole`,
    sessionName: "nexus-apn-monitor",
    durationSeconds: 3600,
    region: REGION,
  });
  const config = { region: PARTNER_REGION, credentials };
  return { selling: new PartnerCentralSellingClient(config), benefits: new PartnerCentralBenefitsClient(config) };
}

async function mapLimited(items, concurrency, mapper) {
  const output = new Array(items.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      output[index] = await mapper(items[index]);
    }
  }));
  return output;
}

async function listAll(client, Command, key, input = {}) {
  const items = [];
  let NextToken;
  do {
    const result = await client.send(new Command({ Catalog: "AWS", MaxResults: 100, ...input, NextToken }));
    items.push(...(result[key] || []));
    NextToken = result.NextToken;
  } while (NextToken);
  return items;
}

function deepValue(value, pattern) {
  if (!value || typeof value !== "object") return "";
  for (const [key, child] of Object.entries(value)) {
    if (pattern.test(key) && (typeof child === "string" || typeof child === "number")) return String(child);
    const nested = deepValue(child, pattern);
    if (nested) return nested;
  }
  return "";
}

function businessType(value) {
  const source = safeJson(value, 20000).toLowerCase();
  if (/well[- ]?architected|wafr|\bwa\b/.test(source)) return "wa";
  if (/migration acceleration|\bmap\b/.test(source)) return "map";
  if (/proof of concept|\bpoc\b/.test(source)) return "poc";
  if (/market development|\bmdf\b/.test(source)) return "mdf";
  return "general";
}

function relatedOpportunity(resources) {
  for (const resource of resources || []) {
    const match = String(resource).match(/O\d{1,19}/i);
    if (match) return match[0].toUpperCase();
  }
  return "";
}

function resource(input) {
  return {
    status: "", stage: "", businessType: "general", fields: {}, relations: [], raw: {},
    projectId: `${input.resourceType}:${input.externalId}`,
    ...input,
  };
}

async function collectResources(account) {
  const { selling, benefits } = await partnerClients(account.accountId);
  const [opportunitySummaries, applicationSummaries, allocationSummaries] = await Promise.all([
    listAll(selling, ListOpportunitiesCommand, "OpportunitySummaries"),
    listAll(benefits, ListBenefitApplicationsCommand, "BenefitApplicationSummaries"),
    listAll(benefits, ListBenefitAllocationsCommand, "BenefitAllocationSummaries"),
  ]);

  const opportunities = (await mapLimited(opportunitySummaries, 5, async (summary) => {
    if (!summary.Id) return null;
    const [detailResult, awsResult] = await Promise.allSettled([
      selling.send(new GetOpportunityCommand({ Catalog: "AWS", Identifier: summary.Id })),
      selling.send(new GetAwsOpportunitySummaryCommand({ Catalog: "AWS", RelatedOpportunityIdentifier: summary.Id })),
    ]);
    const detail = detailResult.status === "fulfilled" ? detailResult.value : summary;
    const aws = awsResult.status === "fulfilled" ? awsResult.value : {};
    const customerName = detail.Customer?.Account?.CompanyName || summary.Customer?.Account?.CompanyName || "";
    const title = detail.Project?.Title || detail.Project?.ProjectTitle || customerName || summary.Id;
    return resource({
      accountId: account.accountId, resourceType: "opportunity", externalId: summary.Id, title,
      businessType: businessType({ summary, detail }), projectId: `opportunity:${summary.Id}`,
      status: detail.LifeCycle?.ReviewStatus || summary.LifeCycle?.ReviewStatus || "",
      stage: aws.LifeCycle?.Stage || summary.LifeCycle?.Stage || "",
      sourceUrl: `https://console.aws.amazon.com/partnercentral/opportunities?region=${PARTNER_REGION}`,
      fields: {
        awsStage: aws.LifeCycle?.Stage || "",
        partnerStage: detail.LifeCycle?.Stage || summary.LifeCycle?.Stage || "",
        reviewStatus: detail.LifeCycle?.ReviewStatus || summary.LifeCycle?.ReviewStatus || "",
        reviewComments: detail.LifeCycle?.ReviewComments || summary.LifeCycle?.ReviewComments || "",
        awsNextSteps: aws.LifeCycle?.NextSteps || aws.Insights?.NextBestActions || "",
        targetCloseDate: aws.LifeCycle?.TargetCloseDate || detail.LifeCycle?.TargetCloseDate || "",
        customerName,
        updatedAt: iso(summary.LastModifiedDate),
      },
      raw: { summary, detail, aws },
    });
  })).filter(Boolean);

  const applications = (await mapLimited(applicationSummaries, 5, async (summary) => {
    if (!summary.Id) return null;
    let detail = summary;
    try { detail = await benefits.send(new GetBenefitApplicationCommand({ Catalog: "AWS", Identifier: summary.Id })); } catch {}
    const relations = detail.AssociatedResources || summary.AssociatedResources || [];
    const opportunityId = relatedOpportunity(relations);
    return resource({
      accountId: account.accountId, resourceType: "benefit_application", externalId: summary.Id,
      title: detail.Name || summary.Name || summary.Id, businessType: businessType({ summary, detail }),
      projectId: opportunityId ? `opportunity:${opportunityId}` : `benefit:${summary.Id}`,
      status: detail.Status || summary.Status || "", stage: detail.Stage || summary.Stage || "",
      sourceUrl: `https://console.aws.amazon.com/partnercentral/funding?region=${PARTNER_REGION}`,
      fields: {
        status: detail.Status || summary.Status || "", stage: detail.Stage || summary.Stage || "",
        statusReason: detail.StatusReason || "", statusReasonCodes: detail.StatusReasonCodes || [],
        benefitId: detail.BenefitId || summary.BenefitId || "", programs: detail.Programs || summary.Programs || [],
        fulfillmentTypes: detail.FulfillmentTypes || summary.FulfillmentTypes || [], opportunityId,
        amount: deepValue(detail.BenefitApplicationDetails, /(^|_)(amount|requested.?amount|funding.?amount)($|_)/i),
        poNumber: deepValue(detail.BenefitApplicationDetails, /(^|_)(purchase.?order|po)(.?number|.?id)?($|_)/i),
        updatedAt: iso(detail.UpdatedAt || summary.UpdatedAt),
      },
      relations, raw: { summary, detail },
    });
  })).filter(Boolean);

  const applicationsById = new Map(applications.map((item) => [item.externalId, item]));
  const allocations = allocationSummaries.filter((summary) => summary.Id).map((summary) => {
    const parent = applicationsById.get(summary.BenefitApplicationId);
    return resource({
      accountId: account.accountId, resourceType: "benefit_allocation", externalId: summary.Id,
      title: summary.Name || summary.Id, businessType: parent?.businessType || businessType(summary),
      projectId: parent?.projectId || `allocation:${summary.Id}`, status: summary.Status || "",
      sourceUrl: `https://console.aws.amazon.com/partnercentral/funding?region=${PARTNER_REGION}`,
      fields: { status: summary.Status || "", statusReason: summary.StatusReason || "", benefitApplicationId: summary.BenefitApplicationId || "", fulfillmentTypes: summary.FulfillmentTypes || [], createdAt: iso(summary.CreatedAt), expiresAt: iso(summary.ExpiresAt) },
      relations: summary.BenefitApplicationId ? [summary.BenefitApplicationId] : [], raw: summary,
    });
  });

  const purchaseOrders = applications.flatMap((application) => {
    const poNumber = application.fields.poNumber;
    if (!poNumber) return [];
    const status = deepValue(application.raw, /(^|_)(po.?status|purchase.?order.?status)($|_)/i);
    return [resource({
      accountId: account.accountId, resourceType: "purchase_order", externalId: poNumber, title: `PO ${poNumber}`,
      businessType: application.businessType, projectId: application.projectId, status, sourceUrl: application.sourceUrl,
      fields: { status, benefitApplicationId: application.externalId }, relations: [application.externalId], raw: application.raw,
    })];
  });

  const waOpportunities = new Set(applications.filter((item) => item.businessType === "wa").map((item) => item.fields.opportunityId).filter(Boolean));
  for (const opportunity of opportunities) if (waOpportunities.has(opportunity.externalId)) opportunity.businessType = "wa";
  return [...opportunities, ...applications, ...allocations, ...purchaseOrders];
}

async function collectWatchedResources(account, watchlist, benefitWatchlist) {
  const { selling, benefits } = await partnerClients(account.accountId);
  const opportunityDetails = await mapLimited(watchlist, 5, async (opportunityId) => {
    const [detailResult, awsResult] = await Promise.allSettled([
      selling.send(new GetOpportunityCommand({ Catalog: "AWS", Identifier: opportunityId })),
      selling.send(new GetAwsOpportunitySummaryCommand({ Catalog: "AWS", RelatedOpportunityIdentifier: opportunityId })),
    ]);
    if (detailResult.status === "rejected") {
      return { opportunityId, error: detailResult.reason?.message || "无法读取商机" };
    }
    return { opportunityId, detail: detailResult.value, aws: awsResult.status === "fulfilled" ? awsResult.value : {} };
  });

  const opportunities = opportunityDetails.map(({ opportunityId, detail, aws, error }) => {
    if (!detail) return resource({
      accountId: account.accountId, resourceType: "opportunity", externalId: opportunityId, title: opportunityId,
      projectId: `opportunity:${opportunityId}`, status: "读取失败", stage: "",
      sourceUrl: `https://console.aws.amazon.com/partnercentral/opportunities?region=${PARTNER_REGION}`,
      fields: { awsStage: "", error: error || "无法读取商机" }, raw: { error },
    });
    const customerName = detail.Customer?.Account?.CompanyName || "";
    const title = detail.Project?.Title || detail.Project?.ProjectTitle || customerName || opportunityId;
    return resource({
      accountId: account.accountId, resourceType: "opportunity", externalId: opportunityId, title,
      businessType: businessType(detail), projectId: `opportunity:${opportunityId}`,
      status: "", stage: aws.LifeCycle?.Stage || "",
      sourceUrl: `https://console.aws.amazon.com/partnercentral/opportunities?region=${PARTNER_REGION}`,
      fields: { awsStage: aws.LifeCycle?.Stage || "", updatedAt: iso(detail.LastModifiedDate), customerName },
      raw: { detail, aws },
    });
  });

  const linkedApplications = [];
  let hasLinkError = false;
  for (const opportunity of opportunityDetails) {
    if (!opportunity.detail?.Arn) continue;
    try {
      const summaries = await listAll(benefits, ListBenefitApplicationsCommand, "BenefitApplicationSummaries", { AssociatedResourceArns: [opportunity.detail.Arn] });
      linkedApplications.push({ summaries, opportunityId: opportunity.opportunityId });
    } catch (error) {
      hasLinkError = true;
      console.warn("APN monitor could not list applications for an opportunity", { opportunityId: opportunity.opportunityId, error: error.name });
    }
  }
  const { applications, benefitReadErrors } = await collectWatchedApplications(benefits, account.accountId, linkedApplications, benefitWatchlist);
  return { resources: [...opportunities, ...applications], benefitReadErrors, hasLinkError };
}

export async function collectWatchedApplications(benefits, accountId, linkedApplications, benefitWatchlist) {
  const applicationMap = new Map(benefitWatchlist.map((id) => [id, {}]));
  const watched = new Set(benefitWatchlist);
  for (const link of linkedApplications) {
    for (const summary of link.summaries) {
      if (summary.Id) applicationMap.set(summary.Id, { summary, opportunityId: link.opportunityId });
    }
  }
  const benefitReadErrors = {};
  const applications = await mapLimited([...applicationMap], 5, async ([id, { summary, opportunityId }]) => {
    let detail;
    try {
      detail = await benefits.send(new GetBenefitApplicationCommand({ Catalog: "AWS", Identifier: id }));
    } catch (error) {
      if (watched.has(id)) {
        const message = error.name === "ResourceNotFoundException" ? "未找到资金申请，请核对 ID"
          : error.name === "AccessDeniedException" ? "APN 账号无权读取此申请"
          : "AWS 暂未返回申请数据";
        benefitReadErrors[id] = message;
      }
      if (!summary) return null;
      detail = summary;
    }
    const associatedResources = detail.AssociatedResources || summary?.AssociatedResources || [];
    const linkedId = opportunityId || relatedOpportunity(associatedResources);
    const stage = detail.Stage || summary?.Stage || "";
    const status = detail.Status || summary?.Status || "";
    return resource({
      accountId, resourceType: "benefit_application", externalId: id,
      title: detail.Name || summary?.Name || id, businessType: businessType({ summary, detail }),
      projectId: linkedId ? `opportunity:${linkedId}` : `benefit_application:${id}`, status, stage,
      sourceUrl: `https://console.aws.amazon.com/partnercentral/funding?region=${PARTNER_REGION}`,
      fields: {
        status, stage,
        statusReason: detail.StatusReason || "", statusReasonCodes: detail.StatusReasonCodes || [],
        opportunityId: linkedId, updatedAt: iso(detail.UpdatedAt || summary?.UpdatedAt),
      },
      relations: associatedResources, raw: { summary, detail },
    });
  });
  return { applications: applications.filter(Boolean), benefitReadErrors };
}

async function queryPartition(pk) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const result = await db.send(new QueryCommand({ TableName: MONITOR_TABLE, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": { S: pk } }, ConsistentRead: pk === "CONFIG", ExclusiveStartKey }));
    items.push(...(result.Items || []));
    ExclusiveStartKey = result.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items.map(simpleItem);
}

async function loadRules() {
  return DEFAULT_MONITOR_RULES.map((rule) => ({ ...rule, enabled: true }));
}

function readWatchlist(configItems) {
  const config = configItems.find((item) => item.sk === "WATCHLIST");
  return parseJson(config?.watchlistJson, []).filter((value) => /^O\d{1,19}$/i.test(String(value))).map((value) => String(value).toUpperCase());
}

function readBenefitWatchlist(configItems) {
  return configItems.filter((item) => item.sk.startsWith(BENEFIT_WATCH_PREFIX) && item.enabled === "yes")
    .map((item) => item.sk.slice(BENEFIT_WATCH_PREFIX.length))
    .filter((id) => BENEFIT_ID.test(id));
}

async function saveBenefitWatches(values, enabled) {
  const ids = [...new Set((Array.isArray(values) ? values : []).map((value) => String(value).trim().toLowerCase()))];
  if (!ids.length || ids.length > 100 || ids.some((id) => !BENEFIT_ID.test(id))) {
    throw new Error("请输入正确的资金申请 ID（benappl- 开头），每次最多 100 个");
  }
  // Store each ID independently so edits for different applications cannot overwrite each other.
  await mapLimited(ids, 5, (id) => db.send(new PutItemCommand({
    TableName: MONITOR_TABLE,
    Item: { pk: { S: "CONFIG" }, sk: { S: `${BENEFIT_WATCH_PREFIX}${id}` }, enabled: { S: enabled ? "yes" : "no" } },
  })));
  return readBenefitWatchlist(await queryPartition("CONFIG"));
}

async function saveWatchlist(values) {
  const watchlist = [...new Set((Array.isArray(values) ? values : []).map((value) => String(value).trim().toUpperCase()).filter((value) => /^O\d{1,19}$/.test(value)))].slice(0, 100);
  await db.send(new PutItemCommand({ TableName: MONITOR_TABLE, Item: { pk: { S: "CONFIG" }, sk: { S: "WATCHLIST" }, watchlistJson: { S: JSON.stringify(watchlist) }, updatedAt: { S: new Date().toISOString() } } }));
  return watchlist;
}

function normalizeQuickLinks(values) {
  if (!Array.isArray(values)) return [];
  return values.slice(0, 30).map((value, index) => {
    const name = String(value?.name || "").trim().slice(0, 60);
    const url = String(value?.url || "").trim().slice(0, 2000);
    if (!name || !/^https:\/\//i.test(url)) return null;
    return { id: String(value?.id || `apn-link-${Date.now()}-${index}`).slice(0, 100), name, url };
  }).filter(Boolean);
}

function readQuickLinks(configItems) {
  const config = configItems.find((item) => item.sk === "QUICK_LINKS");
  if (!config?.linksJson) return DEFAULT_APN_QUICK_LINKS;
  const links = normalizeQuickLinks(parseJson(config.linksJson, []));
  return links;
}

async function saveQuickLinks(values) {
  const links = normalizeQuickLinks(values);
  await db.send(new PutItemCommand({ TableName: MONITOR_TABLE, Item: { pk: { S: "CONFIG" }, sk: { S: "QUICK_LINKS" }, linksJson: { S: JSON.stringify(links) }, updatedAt: { S: new Date().toISOString() } } }));
  return links;
}

async function saveRules(rules) {
  const allowed = new Set(DEFAULT_MONITOR_RULES.map((rule) => rule.id));
  const normalized = (Array.isArray(rules) ? rules : []).filter((rule) => allowed.has(rule?.id)).map((rule) => ({ id: rule.id, enabled: rule.enabled !== false }));
  await db.send(new PutItemCommand({ TableName: MONITOR_TABLE, Item: { pk: { S: "CONFIG" }, sk: { S: "RULES" }, rulesJson: { S: JSON.stringify(normalized) }, updatedAt: { S: new Date().toISOString() } } }));
  return loadRules();
}

function tracked(resourceItem) {
  if (resourceItem.resourceType === "opportunity") return { awsStage: resourceItem.fields.awsStage || "" };
  if (resourceItem.resourceType === "benefit_application") return { stage: resourceItem.fields.stage || "", status: resourceItem.fields.status || "" };
  return {};
}

function emptyTrackedValue(value) {
  return value == null || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && value.length === 0);
}

export function stabilizeTrackedResource(item, previousTracked = {}) {
  const fields = { ...item.fields };
  let status = item.status;
  let stage = item.stage;
  for (const [field, value] of Object.entries(tracked(item))) {
    const previousValue = previousTracked[field];
    if (!emptyTrackedValue(value) || emptyTrackedValue(previousValue)) continue;
    fields[field] = previousValue;
    if (field === "status") status = previousValue;
    if (field === "stage" || field === "awsStage") stage = previousValue;
  }
  return { ...item, status, stage, fields };
}

function differences(before, after) {
  return [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])].flatMap((field) => JSON.stringify(before?.[field] ?? "") === JSON.stringify(after?.[field] ?? "") ? [] : [{ field, before: before?.[field] ?? "", after: after?.[field] ?? "" }]);
}

function dbResource(item, observedAt) {
  return {
    pk: { S: `ACCOUNT#${item.accountId}` }, sk: { S: `RESOURCE#${item.resourceType}#${item.externalId}` },
    accountId: { S: item.accountId }, resourceType: { S: item.resourceType }, externalId: { S: item.externalId },
    title: { S: item.title }, businessType: { S: item.businessType }, projectId: { S: item.projectId },
    status: { S: item.status }, stage: { S: item.stage }, sourceUrl: { S: item.sourceUrl },
    fieldsJson: { S: safeJson(item.fields) }, relationsJson: { S: safeJson(item.relations) }, rawJson: { S: safeJson(item.raw) },
    trackedJson: { S: safeJson(tracked(item)) }, observedAt: { S: observedAt },
  };
}

async function batchPut(items) {
  for (let offset = 0; offset < items.length; offset += 25) {
    await db.send(new BatchWriteItemCommand({ RequestItems: { [MONITOR_TABLE]: items.slice(offset, offset + 25).map((Item) => ({ PutRequest: { Item } })) } }));
  }
}

function display(value) {
  if (Array.isArray(value)) return value.join("、") || "-";
  if (value && typeof value === "object") return safeJson(value, 500);
  return String(value || "-");
}

function notifyEnabled(item, changes, rules) {
  return rules.some((rule) => rule.enabled && rule.resourceType === item.resourceType && changes.some((change) => change.field === rule.field));
}

const MONITORED_FIELDS = {
  opportunity: new Set(["awsStage"]),
  benefit_application: new Set(["stage", "status"]),
};
const FIELD_NAMES = { awsStage: "AWS 阶段", stage: "审批进度", status: "审批结果" };
const AWS_STAGE_NAMES = {
  PROSPECT: "第 1 阶段「初步商机」",
  QUALIFIED: "第 2 阶段「确认有效」",
  TECHNICAL_VALIDATION: "第 3 阶段「技术验证」",
  BUSINESS_VALIDATION: "第 4 阶段「商务验证」",
  COMMITTED: "第 5 阶段「确认推进」",
  LAUNCHED: "第 6 阶段「已上线」",
  CLOSED_LOST: "已关闭",
  AWS_CLOSED_LOST: "AWS 已关闭",
};
const BENEFIT_STAGE_NAMES = {
  CREATED: "第 1 环节「草稿待提交」",
  DRAFT: "第 1 环节「草稿待提交」",
  VALIDATION: "第 2 环节「资料校验」",
  AWS_REVIEW: "第 3 环节「AWS 初审」",
  TECH_REVIEW: "第 4 环节「技术审批」",
  TECH_APPROVAL: "第 4 环节「技术审批」",
  BUSINESS_REVIEW: "第 5 环节「业务审批」",
  BUSINESS_APPROVAL: "第 5 环节「业务审批」",
  FINANCE_REVIEW: "第 6 环节「财务审批」",
  FINANCIAL_REVIEW: "第 6 环节「财务审批」",
  FINANCE_APPROVAL: "第 6 环节「财务审批」",
  PRE_APPROVAL: "第 7 环节「审批完成」",
  COMPLETED: "第 7 环节「审批完成」",
};
const BENEFIT_STATUS_NAMES = {
  PENDING_SUBMISSION: "等待提交",
  PENDING: "等待处理",
  SUBMITTED: "已提交",
  IN_REVIEW: "审核中",
  ACTION_REQUIRED: "需要补充资料",
  APPROVED: "已通过",
  REJECTED: "未通过",
  CANCELED: "已取消",
  CANCELLED: "已取消",
  COMPLETED: "已完成",
  FULFILLED: "已发放",
  ACTIVE: "活跃",
};

function statusKey(value) { return String(value || "").trim().replace(/[\s-]+/g, "_").toUpperCase(); }
function friendly(item, field, value) {
  const key = statusKey(value);
  if (!key) return "暂无记录";
  if (item.resourceType === "opportunity" && field === "awsStage") return AWS_STAGE_NAMES[key] || "其他商机阶段";
  if (item.resourceType === "benefit_application" && field === "stage") return BENEFIT_STAGE_NAMES[key] || "其他审批环节";
  if (item.resourceType === "benefit_application" && field === "status") return BENEFIT_STATUS_NAMES[key] || "其他审批状态";
  return "状态已更新";
}

function resultText(item) {
  const key = statusKey(item.resourceType === "opportunity" ? item.fields.awsStage : item.fields.status);
  if (item.resourceType === "opportunity" && key === "LAUNCHED") return "商机已经上线，可以提交券申请。";
  if (item.resourceType === "benefit_application" && key === "ACTION_REQUIRED") return "申请需要补充资料，请登录 Partner Central 查看要求。";
  if (item.resourceType === "benefit_application" && key === "APPROVED") return "券申请已经审批通过。";
  if (item.resourceType === "benefit_application" && key === "REJECTED") return "券申请未通过，请登录 Partner Central 查看原因。";
  if (item.resourceType === "benefit_application" && key === "IN_REVIEW") return "券申请正在审核中。";
  return "";
}

async function loadWebhookUrl() {
  if (WEBHOOK_URL) return WEBHOOK_URL;
  if (!WEBHOOK_SECRET_ID) throw new Error("企业微信机器人未配置");
  if (!webhookUrlPromise) {
    webhookUrlPromise = secrets.send(new GetSecretValueCommand({ SecretId: WEBHOOK_SECRET_ID })).then((result) => {
      if (!result.SecretString) throw new Error("企业微信机器人密钥为空");
      let value = result.SecretString.trim();
      try {
        const parsed = JSON.parse(value);
        value = String(parsed.webhookUrl || parsed.url || "").trim();
      } catch {}
      return value;
    }).catch((error) => {
      webhookUrlPromise = undefined;
      throw error;
    });
  }
  return webhookUrlPromise;
}

async function notify(changes, benefitWatchlist) {
  if (!changes.length) return;
  const webhookUrl = await loadWebhookUrl();
  const webhook = new URL(webhookUrl);
  if (webhook.protocol !== "https:" || webhook.hostname !== "qyapi.weixin.qq.com" || webhook.pathname !== "/cgi-bin/webhook/send" || !webhook.searchParams.get("key")) {
    throw new Error("企业微信机器人地址不正确");
  }
  const lines = changes.map(({ item, changes: changed }) => {
    const allowed = MONITORED_FIELDS[item.resourceType] || new Set();
    const detail = changed
      .filter((change) => allowed.has(change.field))
      .map((change) => `> ${FIELD_NAMES[change.field]}：${friendly(item, change.field, change.before)} → ${friendly(item, change.field, change.after)}`);
    const heading = item.resourceType === "opportunity" ? "商机阶段已更新" : "券申请进度已更新";
    const labels = item.resourceType === "opportunity"
      ? [`> 商机名称：${item.title}`, `> 商机 ID：${item.externalId}`]
      : [`> 券申请：${item.title}`, `> 券申请 ID：${item.externalId}`, ...(item.fields.opportunityId ? [`> 关联商机：${item.fields.opportunityId}`] : [])];
    const result = resultText(item);
    return [`> **${heading}**`, ...labels, ...detail, ...(result ? [`> 当前结果：${result}`] : [])].join("\n");
  }).filter(Boolean);
  const checkedAt = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const title = changes.some(({ item }) => item.resourceType === "benefit_application" && benefitWatchlist.includes(item.externalId)) ? "APN 审批监控" : "WA 审批监控";
  const content = [`**【${title}】发现 ${lines.length} 项状态更新**`, ...lines, `检查时间：${checkedAt}`].join("\n\n");
  const response = await fetch(webhook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msgtype: "markdown", markdown: { content } }) });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || Number(payload?.errcode) !== 0) throw new Error(payload?.errmsg || `微信群通知失败 (${response.status})`);
}

async function refreshAccount(account, rules, watchlist, benefitWatchlist) {
  const observedAt = new Date().toISOString();
  const previousItems = await queryPartition(`ACCOUNT#${account.accountId}`);
  const previous = new Map(previousItems.filter((item) => item.sk.startsWith("RESOURCE#")).map((item) => [`${item.resourceType}#${item.externalId}`, item]));
  const { resources, benefitReadErrors, hasLinkError } = await collectWatchedResources(account, watchlist, benefitWatchlist);
  const stableResources = [];
  const history = [];
  const alertChanges = [];
  for (const candidate of resources) {
    const old = previous.get(`${candidate.resourceType}#${candidate.externalId}`);
    if (candidate.fields.error) {
      console.warn("APN monitor retained the last valid resource after a read failure", { resourceType: candidate.resourceType, externalId: candidate.externalId, error: candidate.fields.error });
      continue;
    }
    const previousTracked = old ? parseJson(old.trackedJson) : {};
    const currentTracked = tracked(candidate);
    const item = stabilizeTrackedResource(candidate, previousTracked);
    const retainedFields = Object.keys(currentTracked).filter((field) => emptyTrackedValue(currentTracked[field]) && !emptyTrackedValue(previousTracked[field]));
    if (retainedFields.length) console.warn("APN monitor retained previous non-empty fields", { resourceType: item.resourceType, externalId: item.externalId, fields: retainedFields });
    stableResources.push(item);
    const changed = old ? differences(previousTracked, tracked(item)) : [];
    if (old && changed.length) {
      history.push({ item, changes: changed });
      if (notifyEnabled(item, changed, rules)) alertChanges.push({ item, changes: changed });
    }
  }
  await batchPut([
    ...stableResources.map((item) => dbResource(item, observedAt)),
    ...history.map(({ item, changes }) => ({
      pk: { S: `ACCOUNT#${account.accountId}` }, sk: { S: `HISTORY#${observedAt}#${item.resourceType}#${item.externalId}` },
      accountId: { S: account.accountId }, resourceType: { S: item.resourceType }, externalId: { S: item.externalId },
      title: { S: item.title }, businessType: { S: item.businessType }, projectId: { S: item.projectId }, changesJson: { S: safeJson(changes) }, observedAt: { S: observedAt },
    })),
    { pk: { S: `ACCOUNT#${account.accountId}` }, sk: { S: "META" }, accountId: { S: account.accountId }, accountName: { S: account.name }, lastRunAt: { S: observedAt }, resourceCount: { N: String(stableResources.length) }, status: { S: "ok" }, benefitReadErrorsJson: { S: JSON.stringify(benefitReadErrors) } },
  ]);
  return { account, resourceCount: stableResources.length, changes: alertChanges, hasLinkError };
}

export async function refreshApnMonitor() {
  const accounts = await findApnAccounts();
  if (!accounts.length) throw new Error("没有找到 APN 分组中的账号，请先把 APN 账号放入 APN 分组");
  const rules = await loadRules();
  const config = await queryPartition("CONFIG");
  const watchlist = readWatchlist(config);
  const benefitWatchlist = readBenefitWatchlist(config);
  if (!watchlist.length && !benefitWatchlist.length) return { ok: true, accounts: accounts.length, resources: 0, changes: 0, errors: [] };
  const results = [];
  const errors = [];
  for (const account of accounts) {
    try {
      const result = await refreshAccount(account, rules, watchlist, benefitWatchlist);
      results.push(result);
      if (result.hasLinkError) errors.push({ accountId: account.accountId, name: account.name, error: "部分商机关联券申请读取失败" });
    }
    catch (error) { errors.push({ accountId: account.accountId, name: account.name, error: error instanceof Error ? error.message : String(error) }); }
  }
  const changes = results.flatMap((result) => result.changes);
  await notify(changes, benefitWatchlist);
  return { ok: errors.length === 0, accounts: results.length, resources: results.reduce((sum, result) => sum + result.resourceCount, 0), changes: changes.length, errors };
}

function publicResource(item) {
  return { accountId: item.accountId, resourceType: item.resourceType, externalId: item.externalId, title: item.title, businessType: item.businessType, projectId: item.projectId, status: item.status, stage: item.stage, sourceUrl: item.sourceUrl, fields: parseJson(item.fieldsJson), relations: parseJson(item.relationsJson, []), observedAt: item.observedAt };
}

export async function getApnMonitorData() {
  const accounts = await findApnAccounts();
  const config = await queryPartition("CONFIG");
  const watchlist = readWatchlist(config);
  const benefitWatchlist = readBenefitWatchlist(config);
  const links = readQuickLinks(config);
  const watched = new Set(watchlist);
  const watchedBenefits = new Set(benefitWatchlist);
  const isWatched = (item) => watched.has(item.externalId) || watched.has(String(item.projectId || "").replace(/^opportunity:/, ""))
    || (item.resourceType === "benefit_application" && watchedBenefits.has(item.externalId));
  const resources = [];
  const history = [];
  const accountStates = [];
  const benefitReadErrors = {};
  const availableBenefits = new Set();
  for (const account of accounts) {
    const items = await queryPartition(`ACCOUNT#${account.accountId}`);
    const accountResources = items.filter((item) => item.sk.startsWith("RESOURCE#")).map(publicResource)
      .filter((item) => isWatched(item) || watched.has(item.fields.opportunityId));
    resources.push(...accountResources);
    history.push(...items.filter((item) => item.sk.startsWith("HISTORY#") && isWatched(item)).map((item) => ({ accountId: item.accountId, resourceType: item.resourceType, externalId: item.externalId, title: item.title, businessType: item.businessType, projectId: item.projectId, changes: parseJson(item.changesJson, []), observedAt: item.observedAt })));
    const meta = items.find((item) => item.sk === "META");
    const readErrors = parseJson(meta?.benefitReadErrorsJson);
    for (const id of benefitWatchlist) {
      if (readErrors[id]) benefitReadErrors[id] = readErrors[id];
    }
    for (const item of accountResources) {
      if (item.resourceType === "benefit_application" && !readErrors[item.externalId]) availableBenefits.add(item.externalId);
    }
    accountStates.push({ ...account, lastRunAt: meta?.lastRunAt || "", status: meta?.status || "not_scanned", resourceCount: Number(meta?.resourceCount || 0) });
  }
  for (const id of availableBenefits) delete benefitReadErrors[id];
  history.sort((a, b) => String(b.observedAt).localeCompare(String(a.observedAt)));
  const visibleFields = new Set(["awsStage", "stage", "status"]);
  const visibleHistory = history.map((item) => ({ ...item, changes: item.changes.filter((change) => visibleFields.has(change.field) && display(change.before) !== display(change.after)) })).filter((item) => item.changes.length > 0);
  return { accounts: accountStates, resources, history: visibleHistory.slice(0, 200), rules: await loadRules(), templates: APN_MONITOR_TEMPLATES, watchlist, benefitWatchlist, benefitReadErrors, links };
}

export function isApnMonitorScheduledEvent(event) {
  return event?.source === "nexus.apn-monitor" || event?.["detail-type"] === "APN Status Monitor";
}

export async function preflightApnMonitorAccess() {
  return verifyManagedRoleAccess({ accounts: await findApnAccounts(), roleName: "TontianOperationsRole", sessionPrefix: "nexus-apn-check", region: REGION });
}

export async function runScheduledApnMonitor() { return refreshApnMonitor(); }

export async function handleApnMonitorRequest({ method, body }) {
  if (method === "GET") return getApnMonitorData();
  if (method === "POST" && body?.action === "saveWatchlist") return { ok: true, watchlist: await saveWatchlist(body.watchlist) };
  if (method === "POST" && body?.action === "addBenefitWatches") return { ok: true, benefitWatchlist: await saveBenefitWatches(body.ids, true) };
  if (method === "POST" && body?.action === "removeBenefitWatch") return { ok: true, benefitWatchlist: await saveBenefitWatches([body.id], false) };
  if (method === "POST" && body?.action === "saveRules") return { ok: true, rules: await saveRules(body.rules) };
  if (method === "POST" && body?.action === "saveQuickLinks") return { ok: true, links: await saveQuickLinks(body.links) };
  if (method === "POST") return refreshApnMonitor();
  throw new Error("不支持的请求方法");
}
