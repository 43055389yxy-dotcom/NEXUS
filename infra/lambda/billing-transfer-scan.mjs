import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import {
  OrganizationsClient,
  ListInboundResponsibilityTransfersCommand,
  ListOutboundResponsibilityTransfersCommand,
} from "@aws-sdk/client-organizations";
import { assumeManagedRole } from "./cross-account.mjs";
import { scanAllItems } from "./dynamodb-scan.mjs";

const region = process.env.AWS_REGION || "us-east-1";
const db = new DynamoDBClient({ region });
const accountsTable = process.env.ACCOUNTS_TABLE || "TontianAwsAccessAccounts";
const monitorTable = process.env.APN_MONITOR_TABLE || "TontianApnMonitor";

async function listTransfers(account) {
  const credentials = await assumeManagedRole({
    roleArn: `arn:aws:iam::${account.id}:role/TontianOperationsRole`,
    sessionName: "nexus-billing-transfer-read",
    durationSeconds: 900,
    region,
  });
  const client = new OrganizationsClient({ region: "us-east-1", credentials });
  const Command = account.type === "pma"
    ? ListInboundResponsibilityTransfersCommand
    : ListOutboundResponsibilityTransfersCommand;
  const transfers = [];
  let NextToken;
  do {
    const page = await client.send(new Command({ Type: "BILLING", NextToken }));
    transfers.push(...(page.ResponsibilityTransfers || []).map(transfer => ({
      transferId: transfer.Id,
      name: transfer.Name,
      cmaId: transfer.Source?.ManagementAccountId,
      pmaId: transfer.Target?.ManagementAccountId,
      start: transfer.StartTimestamp?.toISOString() || null,
      end: transfer.EndTimestamp?.toISOString() || null,
      status: transfer.Status,
    })));
    NextToken = page.NextToken;
  } while (NextToken);
  return transfers;
}

// A scan is append-only so a permission error or an empty result on a later
// scan cannot erase previously verified billing-transfer history.
export async function scanBillingTransfers() {
  const checkedAt = new Date().toISOString();
  const items = await scanAllItems(db, {
    TableName: accountsTable,
    ProjectionExpression: "accountId, accountType, remark, #name",
    ExpressionAttributeNames: { "#name": "name" },
  });
  const accounts = items.map(item => ({
    id: item.accountId?.S,
    type: item.accountType?.S,
    name: item.remark?.S || item.name?.S || item.accountId?.S,
  })).filter(account => /^\d{12}$/.test(account.id || "") && ["pma", "cma"].includes(account.type));

  const results = [];
  for (const account of accounts) {
    let result;
    try {
      result = { ...account, transfers: await listTransfers(account) };
    } catch (error) {
      result = { ...account, error: error.name || "Error", message: error.message };
    }
    await db.send(new PutItemCommand({
      TableName: monitorTable,
      Item: {
        pk: { S: `BILLING_TRANSFER#${account.id}` },
        sk: { S: `SCAN#${checkedAt}` },
        checkedAt: { S: checkedAt },
        resultJson: { S: JSON.stringify(result) },
      },
    }));
    results.push(result);
  }
  return { checkedAt, results };
}
