import assert from "node:assert/strict";
import { test } from "node:test";
import { createPmaDiscovery, dailySupportSyncNotificationContent, scanCma, supportSyncNotificationContents, syncScheduledPeriodsAction, writeSync } from "../lambda/support-billing.mjs";
import { secondaryMembershipIndex, verifiedSecondaryMembers } from "../lambda/support-secondary-status.mjs";

const pmaId = "111111111111";
const cmaId = "222222222222";
const member = "333333333333";
const otherMember = "444444444444";
const groupArn = `arn:aws:billingconductor::${cmaId}:billinggroup/AAAABBBBCC`;
const itemArn = `arn:aws:billingconductor::${cmaId}:customlineitem/AAAABBBBZZ`;
const payer = { accountId: cmaId, architecture: "cma", remark: "C6" };
const parent = { accountId: pmaId, architecture: "pma", remark: "PMA1" };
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
const accessDenied = () => Object.assign(new Error("Denied"), { name: "AccessDeniedException" });
const outage = () => Object.assign(new Error("Unavailable"), { name: "InternalServerException" });

function fixtures({ groups = [group], items = [], usageGroups = [row(member, 300, "Amazon Simple Storage Service")], upstream = [], versions = [], upstreamViews, blockedGroupRead, viewError, writeError } = {}) {
  const calls = [];
  const aws = (name, responses) => ({ send: async (command) => {
    const operation = command.constructor.name;
    calls.push({ name, operation, input: command.input });
    assert.ok(Object.hasOwn(responses, operation), `Unexpected ${name}: ${operation}`);
    if (responses[operation] instanceof Error) throw responses[operation];
    return responses[operation];
  } });
  const clients = {
    conductor: aws("cma", {
      ListBillingGroupsCommand: blockedGroupRead ? accessDenied() : { BillingGroups: groups },
      ListAccountAssociationsCommand: { LinkedAccounts: [association, { AccountId: otherMember, BillingGroupArn: "other-group" }] },
      ListCustomLineItemsCommand: { CustomLineItems: items },
      ListCustomLineItemVersionsCommand: { CustomLineItemVersions: versions },
      CreateCustomLineItemCommand: writeError || { Arn: itemArn },
      UpdateCustomLineItemCommand: {},
    }),
    billing: aws("cma", { ListBillingViewsCommand: { billingViews: [{ arn: `arn:aws:billing::${cmaId}:billingview/test`, name: "yuanjia", healthStatus }] } }),
    cost: aws("customer", { GetCostAndUsageCommand: viewError || usage(...usageGroups) }),
  };
  const view = { arn: `arn:aws:billing::${pmaId}:billingview/transfer`, sourceAccountId: cmaId, healthStatus };
  const parentClients = {
    billing: aws("pma", { ListBillingViewsCommand: { billingViews: upstreamViews ? upstreamViews(view) : [view] } }),
    cost: aws("pma cost", {
      GetDimensionValuesCommand: { DimensionValues: [{ Value: member, Attributes: { description: "Test customer" } }] },
      GetCostAndUsageCommand: usage(...upstream),
    }),
  };
  return { calls, clients, discovery: createPmaDiscovery([parent], async () => parentClients) };
}

const scan = (fixture) => scanCma(payer, fixture.clients, [period], fixture.discovery);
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
  const fixture = fixtures({ upstream: [row(member, 29)] });
  const [view] = await fixture.discovery.viewsFor(parent, period);
  await fixture.discovery.costFor(parent, period, view);
  const before = fixture.calls.filter((call) => call.name.startsWith("pma")).length;
  const result = await scan(fixture);
  assert.equal(result.accounts[0].current.aws, 29);
  assert.equal(fixture.calls.filter((call) => call.name.startsWith("pma")).length, before);
});

test("denied CMA billing permissions don't reach upstream scans or writes", async () => {
  const fixture = fixtures({ blockedGroupRead: true });
  const scanned = await scan(fixture);
  assert.deepEqual(scanned.accounts, []);
  assert.match(scanned.diagnostics.groupStatus.current, /仅一级/);
  assert.equal(scanned.diagnostics.secondaryAccessSkipped.current, true);
  assert.equal(scanned.diagnostics.viewWarnings.length, 0);
  assert.deepEqual(fixture.calls.map((call) => call.operation), ["ListBillingGroupsCommand"]);
});

test("scheduled CMA role denial is saved as a normal skip; bridge failures still throw", async () => {
  const status = [];
  const result = await syncScheduledPeriodsAction(payer, ["current", "previous"], undefined,
    async (_payer, snapshot, outcome) => status.push({ snapshot, outcome }),
    async () => { throw Object.assign(accessDenied(), { targetRoleArn: `arn:aws:iam::${cmaId}:role/TontianOrganizationAutomationRole` }); });
  assert.equal(result.skipped, true);
  assert.equal(result.summary.failed, 0);
  assert.deepEqual(result.changes, []);
  assert.equal(status[0].outcome, "secondary_skipped");
  assert.deepEqual(status[0].snapshot.diagnostics.secondaryAccessSkipped, { current: true, previous: true });
  await assert.rejects(syncScheduledPeriodsAction(payer, ["current"], undefined,
    async () => assert.fail("Should not persist a role failure as a skip"), async () => { throw accessDenied(); }), /Denied/);
});

test("a denied CMA customer view skips quietly, but a real cost query outage is reported", async () => {
  for (const denied of [true, false]) {
    const fixture = fixtures({ upstream: [row(member, 29)], viewError: denied ? accessDenied() : outage() });
    const scanned = await scan(fixture);
    assert.equal(scanned.accounts[0].current.status, denied ? "secondary_skipped" : "data_pending");
    assert.equal(scanned.diagnostics.viewWarnings.length, denied ? 0 : 1);
    assert.equal((await write(fixture, scanned)).summary.created, 0);
  }
});

test("CMA write access denial never generates a fee change or a failure; a real write error still fails", async () => {
  for (const denied of [true, false]) {
    const fixture = fixtures({ upstream: [row(member, 29)], writeError: denied ? accessDenied() : outage() });
    const scanned = await scan(fixture);
    const { summary, snapshot } = await write(fixture, scanned);
    assert.equal(summary.created, 0);
    assert.equal(summary.failed, denied ? 0 : 1);
    assert.equal(summary.skipped, denied ? 1 : 0);
    assert.equal(snapshot.accounts[0].current.status, denied ? "secondary_skipped" : "query_error");
    assert.equal(snapshot.accounts[0].current.synced, null);
    assert.deepEqual(verifiedSecondaryMembers(cmaId, snapshot), []);
    const [notification] = supportSyncNotificationContents(payer, snapshot, "current", null, true, summary, new Map([[member, { status: "create", synced: null }]]));
    assert.equal(notification.includes("对账失败"), !denied);
    if (denied) assert.doesNotMatch(notification, /Test customer/);
  }
});

test("secondary markers use the matching PMA, customer, CMA and month, not amounts alone", async () => {
  const fixture = fixtures({ upstream: [row(member, 29)] });
  const scanned = await scan(fixture);
  const snapshot = { ...scanned, months: { current: "2026-12", previous: "2026-11" } };
  const markers = verifiedSecondaryMembers(cmaId, snapshot);
  assert.deepEqual(markers, [{ cmaId, parentPmaId: pmaId, memberId: member, month: "2026-12" }]);
  const lookup = secondaryMembershipIndex(markers);
  assert.equal(lookup.get(`${pmaId}:${member}:2026-12`)?.cmaId, cmaId);
  assert.equal(lookup.get(`${pmaId}:${member}:2026-11`), undefined);
  assert.equal(lookup.get(`${pmaId}:${otherMember}:2026-12`), undefined);
  assert.equal(secondaryMembershipIndex([...markers, { ...markers[0], cmaId: "888888888888" }]).get(`${pmaId}:${member}:2026-12`), null);
});

test("an existing original-group charge waiting on the customer's bill has a separate secondary indicator", async () => {
  const fixture = fixtures({ items: [managed], upstream: [row(member, 25)] });
  const scanned = await scan(fixture);
  const snapshot = { ...scanned, months: { current: "2026-12", previous: "2026-11" } };
  const item = snapshot.accounts[0].current;
  assert.equal(item.status, "data_pending");
  assert.equal(item.customerViewRead, true);
  assert.equal(item.customerViewVerified, undefined);
  const expected = [{ cmaId, parentPmaId: pmaId, memberId: member, month: "2026-12", awaitingVisibility: true }];
  assert.deepEqual(verifiedSecondaryMembers(cmaId, snapshot), expected);
  assert.equal((await write(fixture, scanned)).summary.created, 0);
  delete item.customerViewRead; // On-disk snapshots from the earlier deployment.
  assert.deepEqual(verifiedSecondaryMembers(cmaId, snapshot), expected);
  snapshot.diagnostics.viewWarnings = [{ period: "current", error: "Customer view API failed" }];
  assert.deepEqual(verifiedSecondaryMembers(cmaId, snapshot), []);
});

test("multiple PMAs reporting the same CMA, or an unreadable inventory, block discovery", async () => {
  const other = { ...parent, accountId: "666666666666" };
  for (const denied of [false, true]) {
    const discovery = createPmaDiscovery([parent, other], async (pma) => ({
      billing: { send: async () => {
        if (pma === other && denied) throw new Error("Denied");
        return { billingViews: [{ arn: `arn:aws:billing::${pma.accountId}:billingview/transfer`, sourceAccountId: cmaId, healthStatus }] };
      } },
    }));
    await assert.rejects(discovery.resolve(payer, period), denied ? /Denied/ : /没有唯一可用的上级 PMA/);
  }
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

test("a customer with the same fee already in the original group is not charged again", async () => {
  const fixture = fixtures({ items: [managed], upstream: [row(member, 25)], usageGroups: [row(member, 25, "AWS Billing Conductor")] });
  const scanned = await scan(fixture);
  assert.equal(scanned.accounts[0].current.status, "normal");
  const { summary } = await write(fixture, scanned);
  assert.equal(summary.created + summary.updated, 0);
  assert.equal(fixture.calls.some((call) => /^(Create|Update)CustomLineItemCommand$/.test(call.operation)), false);
});

test("unknown and cross-month custom items are not changed", async () => {
  const fixture = fixtures({ upstream: [row(member, 29)], items: [{ ...managed, Name: `AWSBusinessSupportPlus_${member}_202611` }] });
  const scanned = await scan(fixture);
  assert.equal(scanned.accounts[0].current.status, "duplicate_cli");
  assert.equal((await write(fixture, scanned)).summary.skipped, 1);
  assert.equal(fixture.calls.some((call) => call.name === "customer"), false);
});

test("successful CMA changes include every customer on their own line and a real group heading", async () => {
  const now = new Date("2026-12-03T14:15:00+08:00");
  const fixture = fixtures({ upstream: [row(member, 29)] });
  const scanned = await scan(fixture);
  const before = { status: "create", synced: null };
  const { snapshot } = await write(fixture, scanned);
  const [content] = supportSyncNotificationContents(payer, snapshot, "current", null, true, {}, new Map([[member, before]]), now);
  assert.equal(content, [
    "**Support+ 费用更新｜12/03 14:15**",
    "",
    "**PMA1 → C6｜原价（yuanjia）**",
    `Test customer（${member}）：未创建 → $29.00`,
    "此用户已加二级账单组 已开启二级同步",
  ].join("\n"));
  const automatic = dailySupportSyncNotificationContent([{ payerName: "C6", synced: 2, changes: [
    { accountName: "zm", accountId: member, previousAmount: "$25.00", nextAmount: "$29.00", secondaryGroup: "yuanjia", parentPmaName: "PMA1" },
    { accountName: "客户 B", accountId: otherMember, previousAmount: "未创建", nextAmount: "$18.00", secondaryGroup: "yuanjia", parentPmaName: "PMA1" },
  ] }], now);
  assert.equal(automatic.split("PMA1 → C6").length, 2);
  assert.match(automatic, /zm（333333333333）：\$25\.00 → \$29\.00\n此用户已加二级账单组 已开启二级同步\n\n客户 B（444444444444）：未创建 → \$18\.00/);
  snapshot.accounts[0].current.status = "query_error";
  const [failure] = supportSyncNotificationContents(payer, snapshot, "current", null, true, { failed: 1 }, new Map([[member, before]]), now);
  assert.doesNotMatch(failure, /已开启二级同步|PMA1 → C6/);
});
