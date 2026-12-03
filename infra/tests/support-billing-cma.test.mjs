import assert from "node:assert/strict";
import { test } from "node:test";
import { scanCma, writeSync } from "../lambda/support-billing.mjs";

const pmaId = "111111111111";
const cmaId = "222222222222";
const member = "333333333333";
const otherMember = "444444444444";
const groupArn = `arn:aws:billingconductor::${cmaId}:billinggroup/AAAABBBBCC`;
const itemArn = `arn:aws:billingconductor::${cmaId}:customlineitem/AAAABBBBZZ`;
const payer = { accountId: cmaId, parentPmaId: pmaId, architecture: "cma", remark: "Test CMA" };
const period = { key: "current", billingPeriod: "2026-12", start: "2026-12-01", end: "2026-12-03" };
const group = { Name: "yuanjia", Arn: groupArn, Status: "ACTIVE", BillingGroupType: "STANDARD" };
const managed = {
  AccountId: member, BillingGroupArn: groupArn, Arn: itemArn, Name: `AWSBusinessSupportPlus_${member}_202612`,
  Description: "AWS Business Support+ fee (2026-12)", ChargeDetails: { Type: "FEE", Flat: { ChargeValue: 25 } },
};
const association = { AccountId: member, BillingGroupArn: groupArn };
const healthStatus = { statusCode: "HEALTHY" };
const row = (accountId, amount, service) => ({ Keys: [accountId, ...(service ? [service] : [])], Metrics: { UnblendedCost: { Amount: String(amount), Unit: "USD" } } });
const usage = (...groups) => ({ ResultsByTime: [{ Groups: groups }] });

function fixtures({ groups = [group], items = [], usageGroups = [row(member, 300, "Amazon Simple Storage Service")], upstream = [], versions = [], upstreamViews } = {}) {
  const calls = [];
  const aws = (name, responses) => ({ send: async (command) => {
    const operation = command.constructor.name;
    calls.push({ name, operation, input: command.input });
    assert.ok(Object.hasOwn(responses, operation), `Unexpected ${name}: ${operation}`);
    return responses[operation];
  } });
  const clients = {
    conductor: aws("cma", {
      ListBillingGroupsCommand: { BillingGroups: groups },
      ListAccountAssociationsCommand: { LinkedAccounts: [association, { AccountId: otherMember, BillingGroupArn: "other-group" }] },
      ListCustomLineItemsCommand: { CustomLineItems: items },
      ListCustomLineItemVersionsCommand: { CustomLineItemVersions: versions },
      CreateCustomLineItemCommand: { Arn: itemArn },
      UpdateCustomLineItemCommand: {},
    }),
    billing: aws("cma", { ListBillingViewsCommand: { billingViews: [{ arn: `arn:aws:billing::${cmaId}:billingview/test`, name: "yuanjia", healthStatus }] } }),
    cost: aws("customer", { GetCostAndUsageCommand: usage(...usageGroups) }),
  };
  const view = { arn: `arn:aws:billing::${pmaId}:billingview/transfer`, sourceAccountId: cmaId, healthStatus };
  const loadParent = async () => ({
    parent: { accountId: pmaId },
    clients: {
      billing: aws("pma", { ListBillingViewsCommand: { billingViews: upstreamViews ? upstreamViews(view) : [view] } }),
      cost: aws("pma cost", {
        GetDimensionValuesCommand: { DimensionValues: [{ Value: member, Attributes: { description: "Test customer" } }] },
        GetCostAndUsageCommand: usage(...upstream),
      }),
    },
  });
  return { calls, clients, loadParent };
}

const scan = (fixture, shared) => scanCma(payer, fixture.clients, [period], shared, fixture.loadParent);
const write = (fixture, scanned) => writeSync(payer, fixture.clients, { ...scanned, months: { current: period.billingPeriod } }, "current", null, true, 0, 0, async () => {});

test("missing and ambiguous original groups never call Cost Explorer", async () => {
  for (const groups of [[], [group, { ...group, Name: "YUANJIA" }]]) {
    const fixture = fixtures({ groups });
    const scanned = await scan(fixture);
    assert.deepEqual(scanned.accounts, []);
    assert.match(scanned.diagnostics.groupStatus.current, /原价/);
    assert.deepEqual(fixture.calls.map((call) => call.operation), ["ListBillingGroupsCommand"]);
  }
});

test("only the original group's members can get a fee, scoped to their CMA and billing month", async () => {
  const fixture = fixtures({ upstream: [row(member, 29), row(otherMember, 50)] });
  const scanned = await scan(fixture);
  assert.equal(scanned.accounts.length, 1);
  assert.equal(scanned.accounts[0].id, member);
  assert.equal(scanned.accounts[0].current.status, "create");
  assert.equal((await write(fixture, scanned)).summary.created, 1);
  const { input } = fixture.calls.find((call) => call.operation === "CreateCustomLineItemCommand");
  assert.deepEqual(input.BillingPeriodRange, { InclusiveStartBillingPeriod: "2026-12", ExclusiveEndBillingPeriod: "2027-01" });
  assert.equal(input.BillingGroupArn, groupArn);
  assert.equal(input.AccountId, member);
  assert.equal(input.ChargeDetails.Flat.ChargeValue, 29);
});

test("sync can reuse the parent scan for the same CMA and dates, saving upstream queries", async () => {
  const fixture = fixtures();
  const upstream = { sourceAccountId: cmaId, accounts: { [member]: "Test customer" }, support: { [member]: 29 } };
  const result = await scan(fixture, new Map([[`${pmaId}:${cmaId}:${period.start}:${period.end}`, upstream]]));
  assert.equal(result.accounts[0].current.aws, 29);
  assert.equal(fixture.calls.filter((call) => call.name.startsWith("pma")).length, 0);
});

test("native Support or unexpected Conductor charges prevent another fee", async () => {
  for (const service of ["Business Support+", "AWS Billing Conductor"]) {
    const fixture = fixtures({ upstream: [row(member, 29)], usageGroups: [row(member, 29, service)] });
    const scanned = await scan(fixture);
    assert.equal(scanned.accounts[0].current.status, "duplicate_cli");
    const { summary } = await write(fixture, scanned);
    assert.equal(summary.created, 0);
    assert.equal(summary.skipped, 1);
  }
});

test("a missing customer result or ambiguous parent view blocks writes", async () => {
  for (const options of [{ usageGroups: [] }, { upstreamViews: (view) => [view, { ...view, arn: view.arn + "2" }] }]) {
    const fixture = fixtures({ upstream: [row(member, 29)], ...options });
    const scanned = await scan(fixture);
    assert.equal(scanned.accounts[0].current.status, "data_pending");
    assert.equal((await write(fixture, scanned)).summary.created, 0);
  }
});

test("a previously created matching fee is updated only if the version is restricted to that month", async () => {
  for (const end of ["2027-01", undefined]) {
    const fixture = fixtures({
      items: [managed], upstream: [row(member, 29)], usageGroups: [row(member, 25, "AWS Billing Conductor")],
      versions: [{ ...managed, StartBillingPeriod: "2026-12", EndBillingPeriod: end }],
    });
    const scanned = await scan(fixture);
    assert.equal(scanned.accounts[0].current.status, "update");
    const { summary } = await write(fixture, scanned);
    assert.equal(summary.updated, end ? 1 : 0);
    assert.equal(summary.failed, end ? 0 : 1);
    assert.equal(fixture.calls.some((call) => call.operation === "DeleteCustomLineItemCommand"), false);
  }
});

test("unknown and cross-month custom items are not changed", async () => {
  const fixture = fixtures({ upstream: [row(member, 29)], items: [{ ...managed, Name: `AWSBusinessSupportPlus_${member}_202611` }] });
  const scanned = await scan(fixture);
  assert.equal(scanned.accounts[0].current.status, "duplicate_cli");
  assert.equal((await write(fixture, scanned)).summary.skipped, 1);
  assert.equal(fixture.calls.some((call) => call.name === "customer"), false);
});
