import crypto from "node:crypto";
import { DeleteItemCommand, DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { handleOuAutomationRequest, isOuAutomationScheduledEvent, runScheduledOuAutomation } from "./ou-automation.mjs";
import { handleMfaRecoveryRequest } from "./mfa-recovery.mjs";
import { handleSupportBillingRequest, isSupportBillingScheduledEvent, runScheduledSupportBilling } from "./support-billing.mjs";
import { handleApnMonitorRequest, isApnMonitorScheduledEvent, runScheduledApnMonitor } from "./apn-monitor.mjs";
import { handleCreditMonitorRequest, isCreditMonitorScheduledEvent, runScheduledCreditMonitor } from "./credit-monitor.mjs";
import { scanAllItems } from "./dynamodb-scan.mjs";
import { attachBillingTransferSummaries } from "./billing-transfer-summary.mjs";

const dynamodb = new DynamoDBClient({});
const secrets = new SecretsManagerClient({});
const sts = new STSClient({});
const accountsTable = process.env.ACCOUNTS_TABLE;
const groupsTable = process.env.GROUPS_TABLE;
const operationsAccountId = process.env.OPS_ACCOUNT_ID;
const ADMIN_ROLES = new Set(["super_admin", "admin"]);
const UNGROUPED = "__ungrouped";
let internalApiKeyPromise;

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "authorization,content-type,x-api-key",
    },
    body: JSON.stringify(body),
  };
}

async function internalApiKey() {
  const secretId = String(process.env.INTERNAL_API_KEY_SECRET_ID || "").trim();
  if (!secretId) return process.env.INTERNAL_API_KEY || "";
  if (!internalApiKeyPromise) {
    internalApiKeyPromise = secrets.send(new GetSecretValueCommand({ SecretId: secretId })).then((value) => {
      if (typeof value.SecretString === "string") return value.SecretString;
      if (value.SecretBinary) return Buffer.from(value.SecretBinary).toString("utf8");
      throw new Error("NEXUS internal API key secret is empty");
    }).catch((error) => {
      internalApiKeyPromise = undefined;
      throw error;
    });
  }
  return internalApiKeyPromise;
}

async function authorized(event) {
  const expected = await internalApiKey();
  const received = event.headers?.["x-internal-key"] || "";
  if (!expected || expected.length !== received.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  return JSON.parse(raw);
}

function requestIdentity(event) {
  const headers = event.headers || {};
  const userId = String(headers["x-auth-user-id"] || "").trim();
  const userName = String(headers["x-auth-user"] || "").trim();
  const rawRole = String(headers["x-auth-role"] || "user").trim();
  if (!userId || !userName) { const error = new Error("ITSM identity is missing"); error.statusCode = 401; throw error; }
  return { userId, userName, role: ADMIN_ROLES.has(rawRole) ? rawRole : "user", permissionId: String(headers["x-auth-permission"] || "") };
}

function requireAdmin(identity) {
  if (!ADMIN_ROLES.has(identity.role)) { const error = new Error("Administrator permission required"); error.statusCode = 403; throw error; }
}

async function rememberIdentity(identity) {
  await dynamodb.send(new PutItemCommand({
    TableName: groupsTable,
    Item: {
      groupId: { S: `user#${identity.userId}` }, itemType: { S: "user" }, userId: { S: identity.userId },
      userName: { S: identity.userName }, role: { S: identity.role }, lastSeenAt: { S: new Date().toISOString() },
    },
  }));
}

async function allowedGroupIds(identity) {
  if (identity.role === "super_admin") return null;
  const items = await scanAllItems(dynamodb, {
    TableName: groupsTable,
    FilterExpression: "userId = :userId AND (itemType = :permission OR itemType = :configured)",
    ExpressionAttributeValues: { ":permission": { S: "permission" }, ":configured": { S: "permission-config" }, ":userId": { S: identity.userId } },
  });
  const configured = items.some((item) => item.itemType?.S === "permission-config");
  if (identity.role === "admin" && !configured) return null;
  return new Set(items.map((item) => item.grantedGroupId?.S).filter(Boolean));
}

function normalizeAccount(body) {
  const accountId = String(body.accountId || "").trim();
  const remark = String(body.remark || body.name || "").trim();
  const region = String(body.region || "us-east-1").trim();
  const groupId = String(body.groupId || "").trim();
  const accountType = ["pma", "cma"].includes(String(body.accountType || "").trim()) ? String(body.accountType).trim() : "";
  if (!/^\d{12}$/.test(accountId)) throw new Error("AWS account ID must be 12 digits");
  if (!remark || remark.length > 100) throw new Error("Account remark is required");
  if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region)) throw new Error("Invalid AWS region");
  if (operationsAccountId === accountId) throw new Error("Operations account cannot be added");
  const supportBillingParentPmaId = String(body.supportBillingParentPmaId || "").trim();
  return { accountId, remark, region, groupId, accountType, supportBillingParentPmaId };
}

async function validateSupportBillingParent(account, identity) {
  const parentId = account.supportBillingParentPmaId;
  if (!parentId) return;
  if (account.accountType !== "cma" || !/^\d{12}$/.test(parentId) || parentId === account.accountId) {
    throw new Error("请选择有效的上级 PMA");
  }
  const parent = await dynamodb.send(new GetItemCommand({
    TableName: accountsTable, Key: { accountId: { S: parentId } }, ConsistentRead: true,
  }));
  if (parent.Item?.accountType?.S !== "pma" || parent.Item.groupId?.S !== account.groupId) {
    throw new Error("所选上级 PMA 不存在或不在同一门户分组");
  }
  const group = await dynamodb.send(new GetItemCommand({ TableName: groupsTable, Key: { groupId: { S: account.groupId } }, ConsistentRead: true }));
  if (!["PMA", "CMA组"].includes(group.Item?.name?.S)) throw new Error("请在 PMA 分组内关联 CMA");
  const access = await allowedGroupIds(identity);
  if (access && !access.has(account.groupId)) {
    const error = new Error("无权管理所选 PMA 分组");
    error.statusCode = 403;
    throw error;
  }
}

async function ensureGroup(groupId) {
  if (!groupId) return;
  const result = await dynamodb.send(new GetItemCommand({ TableName: groupsTable, Key: { groupId: { S: groupId } }, ConsistentRead: true }));
  if (!result.Item) throw new Error("Group does not exist");
}

async function listAccounts(identity) {
  const items = await scanAllItems(dynamodb, {
    TableName: accountsTable,
    ProjectionExpression: "accountId, #name, remark, #region, groupId, accountType, supportBillingParentPmaId, billingAccessConfirmedAt, billingAccessReminderRequired, createdAt, updatedAt",
    ExpressionAttributeNames: { "#name": "name", "#region": "region" },
  });
  const access = await allowedGroupIds(identity);
  const accounts = items.map((item) => ({
    accountId: item.accountId.S,
    remark: item.remark?.S || item.name?.S || item.accountId.S,
    region: item.region.S,
    groupId: item.groupId?.S || "",
    accountType: item.accountType?.S || "",
    supportBillingParentPmaId: item.supportBillingParentPmaId?.S || "",
    billingAccessConfirmedAt: item.billingAccessConfirmedAt?.S || "",
    billingAccessReminderRequired: item.billingAccessReminderRequired?.BOOL === true,
    createdAt: item.createdAt?.S,
    updatedAt: item.updatedAt?.S,
  })).filter((account) => !access || access.has(account.groupId || UNGROUPED))
    .sort((a, b) => String(a.name || a.remark || a.accountId || "").localeCompare(String(b.name || b.remark || b.accountId || ""), "zh-CN"));
  return attachBillingTransferSummaries(dynamodb, accounts);
}

async function saveAccount(body, identity) {
  const account = normalizeAccount(body);
  await ensureGroup(account.groupId);
  await validateSupportBillingParent(account, identity);
  const now = new Date().toISOString();
  await dynamodb.send(new PutItemCommand({
    TableName: accountsTable,
    Item: {
      accountId: { S: account.accountId }, name: { S: account.remark }, remark: { S: account.remark }, region: { S: account.region },
      groupId: { S: account.groupId }, ...(account.accountType ? { accountType: { S: account.accountType } } : {}), ...(account.supportBillingParentPmaId ? { supportBillingParentPmaId: { S: account.supportBillingParentPmaId } } : {}), billingAccessReminderRequired: { BOOL: true }, createdAt: { S: now }, updatedAt: { S: now },
    },
    ConditionExpression: "attribute_not_exists(accountId)",
  }));
  return { ...account, billingAccessConfirmedAt: "", billingAccessReminderRequired: true };
}

async function updateAccount(body, identity) {
  const accountId = String(body.accountId || "").trim();
  if (!/^\d{12}$/.test(accountId)) throw new Error("Invalid AWS account ID");
  const current = await dynamodb.send(new GetItemCommand({ TableName: accountsTable, Key: { accountId: { S: accountId } }, ConsistentRead: true }));
  if (!current.Item) throw new Error("Account does not exist");
  if (body.billingAccessConfirmed === true) {
    const confirmedAt = new Date().toISOString();
    const result = await dynamodb.send(new UpdateItemCommand({
      TableName: accountsTable,
      Key: { accountId: { S: accountId } },
      UpdateExpression: "SET billingAccessConfirmedAt = :confirmedAt, billingAccessReminderRequired = :reminder, updatedAt = :updatedAt",
      ConditionExpression: "attribute_exists(accountId)",
      ExpressionAttributeValues: { ":confirmedAt": { S: confirmedAt }, ":reminder": { BOOL: false }, ":updatedAt": { S: confirmedAt } },
      ReturnValues: "ALL_NEW",
    }));
    return {
      accountId: result.Attributes.accountId.S, remark: result.Attributes.remark?.S || result.Attributes.name?.S || accountId,
      region: result.Attributes.region?.S || "us-east-1", groupId: result.Attributes.groupId?.S || "", accountType: result.Attributes.accountType?.S || "",
      billingAccessConfirmedAt: result.Attributes.billingAccessConfirmedAt?.S || confirmedAt, billingAccessReminderRequired: false,
    };
  }
  const remark = String(body.remark ?? current.Item.remark?.S ?? current.Item.name?.S ?? "").trim();
  const region = String(body.region ?? current.Item.region?.S ?? "us-east-1").trim();
  const groupId = String(body.groupId ?? current.Item.groupId?.S ?? "").trim();
  const accountType = ["pma", "cma"].includes(String(body.accountType ?? current.Item.accountType?.S ?? "").trim()) ? String(body.accountType ?? current.Item.accountType?.S).trim() : "";
  const supportBillingParentPmaId = accountType === "cma" && groupId === current.Item.groupId?.S
    ? String(body.supportBillingParentPmaId ?? current.Item.supportBillingParentPmaId?.S ?? "").trim()
    : String(body.supportBillingParentPmaId || "").trim();
  if (!remark || remark.length > 100) throw new Error("Account remark is required");
  if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region)) throw new Error("Invalid AWS region");
  await ensureGroup(groupId);
  if (body.supportBillingParentPmaId !== undefined) await validateSupportBillingParent({ accountId, accountType, groupId, supportBillingParentPmaId }, identity);
  const parentChanged = supportBillingParentPmaId !== (current.Item.supportBillingParentPmaId?.S || "");
  const resetBillingFields = ["supportBillingSnapshot", "supportBillingLastScanAt", "supportBillingLastAutoSyncAt", "supportBillingLastStatus", "supportBillingLastMessage",
    ...Object.keys(current.Item).filter((key) => /^supportBillingHistory_\d{6}$/.test(key))];
  const result = await dynamodb.send(new UpdateItemCommand({
    TableName: accountsTable,
    Key: { accountId: { S: accountId } },
    UpdateExpression: `SET remark = :remark, #name = :remark, #region = :region, groupId = :groupId, accountType = :accountType, supportBillingParentPmaId = :parent, updatedAt = :updatedAt${parentChanged ? ` REMOVE ${resetBillingFields.join(", ")}` : ""}`,
    ConditionExpression: "attribute_exists(accountId)",
    ExpressionAttributeNames: { "#name": "name", "#region": "region" },
    ExpressionAttributeValues: { ":remark": { S: remark }, ":region": { S: region }, ":groupId": { S: groupId }, ":accountType": { S: accountType }, ":parent": { S: supportBillingParentPmaId }, ":updatedAt": { S: new Date().toISOString() } },
    ReturnValues: "ALL_NEW",
  }));
  return {
    accountId: result.Attributes.accountId.S, remark: result.Attributes.remark.S,
    region: result.Attributes.region.S, groupId: result.Attributes.groupId?.S || "", accountType: result.Attributes.accountType?.S || "",
    supportBillingParentPmaId: result.Attributes.supportBillingParentPmaId?.S || "",
    billingAccessConfirmedAt: result.Attributes.billingAccessConfirmedAt?.S || "", billingAccessReminderRequired: result.Attributes.billingAccessReminderRequired?.BOOL === true,
  };
}

async function deleteAccount(body) {
  const accountId = String(body.accountId || "").trim();
  if (!/^\d{12}$/.test(accountId)) throw new Error("Invalid AWS account ID");
  await dynamodb.send(new DeleteItemCommand({
    TableName: accountsTable,
    Key: { accountId: { S: accountId } },
    ConditionExpression: "attribute_exists(accountId)",
  }));
  return { accountId };
}

async function listGroups(identity) {
  const items = await scanAllItems(dynamodb, { TableName: groupsTable });
  const access = await allowedGroupIds(identity);
  return items.filter((item) => item.name?.S && !item.itemType?.S && item.groupId?.S !== "builtin-pma").map((item) => ({
    groupId: item.groupId.S, name: item.name.S === "CMA组" ? "PMA" : item.name.S, createdAt: item.createdAt?.S,
  })).filter((group) => !access || access.has(group.groupId))
    .sort((a, b) => String(a.name || a.groupId || "").localeCompare(String(b.name || b.groupId || ""), "zh-CN"));
}

async function createGroup(body) {
  const name = String(body.name || "").trim();
  if (!name || name.length > 50) throw new Error("Group name is required");
  const group = { groupId: crypto.randomUUID(), name, createdAt: new Date().toISOString() };
  await dynamodb.send(new PutItemCommand({
    TableName: groupsTable,
    Item: { groupId: { S: group.groupId }, name: { S: group.name }, createdAt: { S: group.createdAt } },
    ConditionExpression: "attribute_not_exists(groupId)",
  }));
  return group;
}

async function updateGroup(body) {
  const groupId = String(body.groupId || "").trim();
  const name = String(body.name || "").trim();
  if (!groupId || groupId === "builtin-pma") throw new Error("Invalid group ID");
  if (!name || name.length > 50) throw new Error("Group name is required");
  const result = await dynamodb.send(new UpdateItemCommand({
    TableName: groupsTable,
    Key: { groupId: { S: groupId } },
    UpdateExpression: "SET #name = :name, updatedAt = :updatedAt",
    ConditionExpression: "attribute_exists(groupId) AND attribute_exists(#name)",
    ExpressionAttributeNames: { "#name": "name" },
    ExpressionAttributeValues: { ":name": { S: name }, ":updatedAt": { S: new Date().toISOString() } },
    ReturnValues: "ALL_NEW",
  }));
  return { groupId, name: result.Attributes.name.S, createdAt: result.Attributes.createdAt?.S };
}

async function getAccount(accountId) {
  const result = await dynamodb.send(new GetItemCommand({ TableName: accountsTable, Key: { accountId: { S: accountId } }, ConsistentRead: true }));
  if (!result.Item) return null;
  return { accountId: result.Item.accountId.S, name: result.Item.name.S, region: result.Item.region.S };
}

async function createConsoleLogin(identity, body) {
  const accountId = String(body.accountId || "").trim();
  const access = body.access === "admin" ? "admin" : "operations";
  if (!/^\d{12}$/.test(accountId)) throw new Error("Invalid AWS account ID");
  if (access === "admin" && process.env.ALLOW_ADMIN !== "true") {
    const error = new Error("Administrator console access is disabled"); error.statusCode = 403; throw error;
  }
  const account = await getAccount(accountId);
  if (!account) { const error = new Error("Account is not registered"); error.statusCode = 404; throw error; }
  const accessGroups = await allowedGroupIds(identity);
  const accountRecord = await dynamodb.send(new GetItemCommand({ TableName: accountsTable, Key: { accountId: { S: accountId } }, ConsistentRead: true }));
  const accountGroupId = accountRecord.Item?.groupId?.S || UNGROUPED;
  if (accessGroups && !accessGroups.has(accountGroupId)) { const error = new Error("This account group is not assigned to you"); error.statusCode = 403; throw error; }
  const roleName = access === "admin" ? "TontianAdminRole" : "TontianOperationsRole";
  const assumed = await sts.send(new AssumeRoleCommand({ RoleArn: `arn:aws:iam::${accountId}:role/${roleName}`, RoleSessionName: `tontian-web-${Date.now()}`, DurationSeconds: 3600 }));
  const credentials = assumed.Credentials;
  const session = JSON.stringify({ sessionId: credentials.AccessKeyId, sessionKey: credentials.SecretAccessKey, sessionToken: credentials.SessionToken });
  const tokenResponse = await fetch(`https://signin.aws.amazon.com/federation?Action=getSigninToken&Session=${encodeURIComponent(session)}`);
  if (!tokenResponse.ok) throw new Error("AWS federation token request failed");
  const { SigninToken } = await tokenResponse.json();
  const defaultDestination = `https://${account.region}.console.aws.amazon.com/console/home?region=${account.region}`;
  const destination = allowedConsoleDestination(body.destination) || defaultDestination;
  const loginUrl = `https://signin.aws.amazon.com/federation?Action=login&Issuer=${encodeURIComponent("Tontian AWS Access")}&Destination=${encodeURIComponent(destination)}&SigninToken=${encodeURIComponent(SigninToken)}`;
  console.log(JSON.stringify({ action: "console-login", accountId, roleName, at: new Date().toISOString() }));
  return { loginUrl, expiresIn: 3600, accountId, roleName };
}

function allowedConsoleDestination(value) {
  if (!value) return "";
  try {
    const url = new URL(String(value));
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:") return "";
    if (host === "partnercentral.awspartner.com") {
      return "https://us-east-1.console.aws.amazon.com/partnercentral/support-cases?region=us-east-1";
    }
    if (host === "console.aws.amazon.com" || host.endsWith(".console.aws.amazon.com")) {
      const region = url.searchParams.get("region") || host.match(/([a-z]{2}(?:-gov)?-[a-z]+-\d)\.console\.aws\.amazon\.com$/)?.[1] || "us-east-1";
      url.hostname = `${region}.console.aws.amazon.com`;
      return url.toString();
    }
    return "";
  } catch {
    return "";
  }
}

async function listPermissions(identity) {
  requireAdmin(identity);
  const items = await scanAllItems(dynamodb, { TableName: groupsTable });
  const users = new Map();
  for (const item of items) {
    if (item.itemType?.S === "user") users.set(item.userId.S, { userId: item.userId.S, userName: item.userName?.S || item.userId.S, role: item.role?.S || "user", groupIds: [], configured: false });
  }
  for (const item of items) {
    if (item.itemType?.S !== "permission") continue;
    const userId = item.userId?.S;
    if (!userId) continue;
    if (!users.has(userId)) users.set(userId, { userId, userName: item.userName?.S || userId, role: "user", groupIds: [], configured: false });
    users.get(userId).groupIds.push(item.grantedGroupId.S);
  }
  for (const item of items) {
    if (item.itemType?.S !== "permission-config" || !item.userId?.S) continue;
    if (!users.has(item.userId.S)) users.set(item.userId.S, { userId: item.userId.S, userName: item.userId.S, role: "user", groupIds: [], configured: true });
    users.get(item.userId.S).configured = true;
  }
  return [...users.values()].sort((a, b) => a.userName.localeCompare(b.userName, "zh-CN"));
}

async function savePermissions(identity, body) {
  requireAdmin(identity);
  const targetUserId = String(body.userId || "").trim();
  const targetUserName = String(body.userName || targetUserId).trim();
  const targetRole = String(body.targetRole || "user");
  const requested = [...new Set(Array.isArray(body.groupIds) ? body.groupIds.map((value) => String(value).trim()).filter(Boolean) : [])];
  if (!targetUserId || targetUserId.length > 200) throw new Error("Invalid user ID");
  if (targetRole === "super_admin") { const error = new Error("Super administrator permission cannot be changed"); error.statusCode = 403; throw error; }
  if (targetRole === "admin" && identity.role !== "super_admin") { const error = new Error("Only super administrators can manage administrators"); error.statusCode = 403; throw error; }
  const existingGroups = await scanAllItems(dynamodb, { TableName: groupsTable });
  const validGroups = new Set(existingGroups.filter((item) => item.name?.S && !item.itemType?.S).map((item) => item.groupId.S));
  validGroups.add(UNGROUPED);
  if (requested.some((groupId) => !validGroups.has(groupId))) throw new Error("Invalid group permission");
  const callerGroups = await allowedGroupIds(identity);
  if (callerGroups && requested.some((groupId) => !callerGroups.has(groupId))) { const error = new Error("Cannot grant a group you cannot access"); error.statusCode = 403; throw error; }
  const previous = existingGroups.filter((item) => item.itemType?.S === "permission" && item.userId?.S === targetUserId);
  await Promise.all(previous.map((item) => dynamodb.send(new DeleteItemCommand({ TableName: groupsTable, Key: { groupId: { S: item.groupId.S } } }))));
  await Promise.all(requested.map((grantedGroupId) => {
    const key = crypto.createHash("sha256").update(`${targetUserId}\0${grantedGroupId}`).digest("hex");
    return dynamodb.send(new PutItemCommand({ TableName: groupsTable, Item: {
      groupId: { S: `permission#${key}` }, itemType: { S: "permission" }, userId: { S: targetUserId },
      userName: { S: targetUserName }, grantedGroupId: { S: grantedGroupId }, updatedAt: { S: new Date().toISOString() },
    } }));
  }));
  const configKey = crypto.createHash("sha256").update(targetUserId).digest("hex");
  await dynamodb.send(new PutItemCommand({ TableName: groupsTable, Item: {
    groupId: { S: `permission-config#${configKey}` }, itemType: { S: "permission-config" }, userId: { S: targetUserId },
    userName: { S: targetUserName }, updatedAt: { S: new Date().toISOString() },
  } }));
  return { userId: targetUserId, userName: targetUserName, groupIds: requested, configured: true };
}

export const handler = async (event) => {
  try {
    if (isSupportBillingScheduledEvent(event)) return { supportBilling: await runScheduledSupportBilling().catch((error) => ({ error: error?.message || "Support billing automation failed" })) };
    if (isApnMonitorScheduledEvent(event)) return { apnMonitor: await runScheduledApnMonitor().catch((error) => ({ error: error?.message || "APN monitor automation failed" })) };
    if (isCreditMonitorScheduledEvent(event)) return { creditMonitor: await runScheduledCreditMonitor().catch((error) => ({ error: error?.message || "Credit monitor automation failed" })) };
    if (isOuAutomationScheduledEvent(event)) return { ou: await runScheduledOuAutomation().catch((error) => ({ error: error?.message || "OU automation failed" })) };
    const method = event.requestContext?.http?.method || event.httpMethod;
    if (method === "OPTIONS") return response(200, { ok: true });
    if (!(await authorized(event))) return response(401, { error: "Unauthorized" });
    const path = event.rawPath || event.path || "/";
    if (method === "GET" && path === "/health") return response(200, { ok: true, accountId: operationsAccountId });
    const identity = requestIdentity(event);
    await rememberIdentity(identity);
    if (method === "GET" && path === "/accounts") return response(200, { accounts: await listAccounts(identity) });
    if (method === "POST" && path === "/accounts") { requireAdmin(identity); return response(201, { account: await saveAccount(parseBody(event), identity) }); }
    if (method === "PATCH" && path === "/accounts") { requireAdmin(identity); return response(200, { account: await updateAccount(parseBody(event), identity) }); }
    if (method === "DELETE" && path === "/accounts") { requireAdmin(identity); return response(200, { account: await deleteAccount(parseBody(event)) }); }
    if (method === "GET" && path === "/groups") return response(200, { groups: await listGroups(identity) });
    if (method === "POST" && path === "/groups") { requireAdmin(identity); return response(201, { group: await createGroup(parseBody(event)) }); }
    if (method === "PATCH" && path === "/groups") { requireAdmin(identity); return response(200, { group: await updateGroup(parseBody(event)) }); }
    if (method === "GET" && path === "/permissions") return response(200, { users: await listPermissions(identity) });
    if (method === "POST" && path === "/permissions") return response(200, { user: await savePermissions(identity, parseBody(event)) });
    if ((method === "GET" || method === "POST") && path === "/ou-automation") return response(200, await handleOuAutomationRequest({ method, body: method === "POST" ? parseBody(event) : {}, identity }));
    if (method === "POST" && path === "/mfa-recovery") return response(200, await handleMfaRecoveryRequest({ method, body: parseBody(event), identity }));
    if ((method === "GET" || method === "POST") && path === "/support-billing") return response(200, await handleSupportBillingRequest({ method, body: method === "POST" ? parseBody(event) : {}, identity }));
    if ((method === "GET" || method === "POST") && path === "/apn-monitor") { requireAdmin(identity); return response(200, await handleApnMonitorRequest({ method, body: method === "POST" ? parseBody(event) : {} })); }
    if (method === "GET" && path === "/credit-monitor") return response(200, await handleCreditMonitorRequest({ method, body: {} }));
    if (method === "POST" && path === "/credit-monitor") { requireAdmin(identity); return response(200, await handleCreditMonitorRequest({ method, body: parseBody(event) })); }
    if (method === "POST" && path === "/console-login") return response(200, await createConsoleLogin(identity, parseBody(event)));
    return response(404, { error: "Not found" });
  } catch (error) {
    console.error(error);
    const duplicate = error?.name === "ConditionalCheckFailedException";
    return response(error.statusCode || (duplicate ? 409 : 400), { error: duplicate ? "Already exists" : error.message || "Request failed" });
  }
};
