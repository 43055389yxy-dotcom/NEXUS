import assert from "node:assert/strict";
import test from "node:test";
import { summarizeBillingTransfers } from "../lambda/billing-transfer-summary.mjs";

const accountId = "111111111111";
const pmaId = "222222222222";
const now = Date.parse("2026-12-18T06:00:00Z");
const checkedAt = new Date(now).toISOString();
const record = (start, end, status = "ACCEPTED") => ({ cmaId: accountId, pmaId, start, end, status });

test("actual billing history excludes failed and zero-duration invitations", () => {
  const summary = summarizeBillingTransfers([
    record("2026-03-01T00:00:00Z", null, "CANCELED"),
    record("2026-04-01T00:00:00Z", "2026-04-30T23:59:59.999Z", "WITHDRAWN"),
    record("2026-05-01T00:00:00Z", "2026-05-01T00:00:00Z", "WITHDRAWN"),
    record("2026-05-01T00:00:00Z", null),
  ], accountId, checkedAt, { now });
  assert.equal(summary.firstStart, "2026-04-01T00:00:00Z");
  assert.equal(summary.currentStart, "2026-05-01T00:00:00Z");
  assert.equal(summary.status, "active");
  assert.equal(summary.durationDays, 261);
});

test("duration excludes gaps and overlapping transfers are counted once", () => {
  const summary = summarizeBillingTransfers([
    record("2026-09-01T00:00:00Z", "2026-09-30T23:59:59.999Z", "WITHDRAWN"),
    record("2026-09-10T00:00:00Z", "2026-09-20T23:59:59.999Z", "WITHDRAWN"),
    record("2026-11-01T00:00:00Z", null),
  ], accountId, checkedAt, { now });
  assert.equal(summary.durationDays, 77);
});

test("future invitations and expired cached statuses cannot appear active", () => {
  const future = record("2027-01-01T00:00:00Z", null);
  assert.equal(summarizeBillingTransfers([future], accountId, checkedAt, { now }).status, "scheduled");
  assert.equal(summarizeBillingTransfers([future], accountId, checkedAt, { now }).durationDays, null);
  assert.equal(summarizeBillingTransfers([record("2026-05-01T00:00:00Z", null)], accountId, "2026-12-14T00:00:00Z", { now }).status, "stale");
});

test("actual elapsed billing months respect calendar months and the strict seven-month boundary", () => {
  const start = "2026-05-01T00:00:00Z";
  const boundary = Date.parse("2026-12-01T00:00:00Z");
  const exact = summarizeBillingTransfers([record(start, null)], accountId, new Date(boundary).toISOString(), { now: boundary });
  assert.equal(exact.durationMonths, 7);
  const over = summarizeBillingTransfers([record(start, null)], accountId, checkedAt, { now });
  assert.ok(over.durationMonths > 7);
  assert.equal(Number(over.durationMonths.toFixed(1)), 7.6);
  const gap = summarizeBillingTransfers([
    record("2026-01-01T00:00:00Z", "2026-01-31T23:59:59.999Z", "WITHDRAWN"),
    record("2026-03-01T00:00:00Z", "2026-03-31T23:59:59.999Z", "WITHDRAWN"),
  ], accountId, checkedAt, { now });
  assert.equal(gap.durationMonths, 2);
});
