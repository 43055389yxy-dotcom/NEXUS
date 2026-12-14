import assert from "node:assert/strict";
import test from "node:test";
import { collectWatchedApplications } from "../lambda/apn-monitor.mjs";

const firstId = "benappl-0123456789abcd";
const secondId = "benappl-1123456789abcd";
const accountId = "123456789012";

test("an application ID can be monitored without an opportunity", async () => {
  const benefits = {
    async send(command) {
      assert.equal(command.constructor.name, "GetBenefitApplicationCommand");
      assert.deepEqual(command.input, { Catalog: "AWS", Identifier: firstId });
      return { Name: "MSP benefits", Stage: "FINANCE_APPROVAL", Status: "ACTIVE", AssociatedResources: [] };
    },
  };
  const { applications, benefitReadErrors } = await collectWatchedApplications(benefits, accountId, [], [firstId]);
  assert.equal(applications.length, 1);
  assert.equal(applications[0].projectId, `benefit_application:${firstId}`);
  assert.equal(applications[0].fields.opportunityId, "");
  assert.equal(applications[0].stage, "FINANCE_APPROVAL");
  assert.equal(applications[0].status, "ACTIVE");
  assert.deepEqual(benefitReadErrors, {});
});

test("a directly monitored application linked to a watched PO is fetched once", async () => {
  const requested = [];
  const benefits = { async send({ input }) { requested.push(input.Identifier); return { Status: "APPROVED" }; } };
  const linked = [{ opportunityId: "O123", summaries: [{ Id: firstId, Name: "WA", Stage: "BUSINESS_APPROVAL" }] }];
  const { applications } = await collectWatchedApplications(benefits, accountId, linked, [firstId]);
  assert.deepEqual(requested, [firstId]);
  assert.equal(applications[0].projectId, "opportunity:O123");
  assert.equal(applications[0].stage, "BUSINESS_APPROVAL");
  assert.equal(applications[0].status, "APPROVED");
});

test("an unreadable application does not overwrite its last known state or prevent other lookups", async () => {
  const benefits = {
    async send({ input }) {
      if (input.Identifier === firstId) throw Object.assign(new Error("missing"), { name: "ResourceNotFoundException" });
      return { Stage: "BUSINESS_APPROVAL", Status: "ACTIVE" };
    },
  };
  const { applications, benefitReadErrors } = await collectWatchedApplications(benefits, accountId, [], [firstId, secondId]);
  assert.deepEqual(applications.map(item => item.externalId), [secondId]);
  assert.deepEqual(benefitReadErrors, { [firstId]: "未找到资金申请，请核对 ID" });
});
