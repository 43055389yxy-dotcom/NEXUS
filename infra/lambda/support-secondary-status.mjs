/**
 * Return verified CMA members, keyed by the actual payer, CMA and billing month.
 * A first-level match or a permission-denied snapshot is not proof of eligibility.
 * @param {string} cmaId
 * @param {{ months: {current: string, previous: string}, accounts: Array<{id: string, current: object, previous: object}>, diagnostics?: { viewWarnings?: Array<{period?: string}>, secondaryAccessSkipped?: {current?: boolean, previous?: boolean} } } | null | undefined} snapshot
 */
export function verifiedSecondaryMembers(cmaId, snapshot) {
  if (!snapshot?.accounts || !/^\d{12}$/.test(cmaId)) return [];
  return ["current", "previous"].flatMap((key) => {
    const month = key === "current" ? snapshot.months.current : snapshot.months.previous;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return [];
    const viewFailed = snapshot.diagnostics?.viewWarnings?.some((warning) => !warning.period || warning.period === key);
    return snapshot.accounts.flatMap((account) => {
      const item = /** @type {{ parentPmaAccountId?: string, billingGroupMember?: boolean, billingGroupName?: string, customerViewVerified?: boolean, customerViewRead?: boolean, status?: string, suggestion?: string, synced?: number | null, customLineItemArn?: string }} */ (
        key === "current" ? account.current : account.previous
      );
      if (!item?.billingGroupMember || !["原价", "yuanjia"].includes((item.billingGroupName || "").trim().toLowerCase())
        || !item.parentPmaAccountId || !/^\d{12}$/.test(item.parentPmaAccountId) || !/^\d{12}$/.test(account.id)) return [];
      const verified = item.customerViewVerified && ["normal", "create", "update"].includes(item.status ?? "");
      // An existing fee in this CMA's original-price group may not have appeared
      // in Cost Explorer yet. Keep the two facts separate: enabled vs. visible.
      const legacyViewRead = item.customerViewRead === undefined
        && item.suggestion === "客户账单数据未更新，暂不写入" && !viewFailed && !snapshot.diagnostics?.secondaryAccessSkipped?.[key === "current" ? "current" : "previous"];
      const awaitingVisibility = item.status === "data_pending" && (item.customerViewRead === true || legacyViewRead)
        && !viewFailed && (item.synced ?? 0) > 0 && item.customLineItemArn?.startsWith(`arn:aws:billingconductor::${cmaId}:customlineitem/`);
      if (!verified && !awaitingVisibility) return [];
      return [{ cmaId, parentPmaId: item.parentPmaAccountId, memberId: account.id, month,
        ...(awaitingVisibility ? { awaitingVisibility: true } : {}),
      }];
    });
  });
}

/** @param {ReturnType<typeof verifiedSecondaryMembers>} records */
export function secondaryMembershipIndex(records) {
  const index = /** @type {Map<string, ReturnType<typeof verifiedSecondaryMembers>[number] | null>} */ (new Map());
  for (const record of records) {
    const key = `${record.parentPmaId}:${record.memberId}:${record.month}`;
    if (!index.has(key)) index.set(key, record);
    else if (index.get(key)?.cmaId !== record.cmaId) index.set(key, null);
  }
  return index;
}
