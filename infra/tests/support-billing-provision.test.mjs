import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { supportBillingProvisionFragment } from "../../app/support-billing-provision.ts";

const id = "111111111111";
const policy = (script) => JSON.parse(script.split("\n").find((line) => line.startsWith("{")).replaceAll("${CURRENT_ACCOUNT_ID}", id));

test("CMA authorization updates the existing billing role, with reads and account-scoped create/update only", () => {
  const script = supportBillingProvisionFragment("cma");
  const syntax = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(script, /put-role-policy --role-name TontianOrganizationAutomationRole --policy-name TontianSupportBillingPolicy/);
  assert.doesNotMatch(script, /DeleteCustomLineItem|create-access-key|create-user/);
  const statements = policy(script).Statement;
  assert.ok(statements[0].Action.includes("billingconductor:ListAccountAssociations"));
  assert.ok(statements[0].Action.includes("ce:GetCostAndUsage"));
  assert.deepEqual(statements.slice(1).map((statement) => [statement.Action[0], statement.Resource]), [
    ["billingconductor:CreateCustomLineItem", `arn:aws:billingconductor::${id}:billinggroup/*`],
    ["billingconductor:UpdateCustomLineItem", `arn:aws:billingconductor::${id}:customlineitem/*`],
  ]);
  assert.ok(policy(supportBillingProvisionFragment("pma")).Statement[0].Action.includes("billingconductor:DeleteCustomLineItem"));
});
