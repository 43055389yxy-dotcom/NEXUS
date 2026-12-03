/**
 * Return verified CMA members, keyed by the actual payer, CMA and billing month.
 * A first-level match or a permission-denied snapshot is not proof of eligibility.
 * @param {string} cmaId
 * @param {{ months: {current: string, previous: string}, accounts: Array<{id: string, current: object, previous: object}> } | null | undefined} snapshot
 */
export function verifiedSecondaryMembers(cmaId, snapshot) {
  if (!snapshot?.accounts || !/^\d{12}$/.test(cmaId)) return [];
  return ["current", "previous"].flatMap((key) => {
    const month = key === "current" ? snapshot.months.current : snapshot.months.previous;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return [];
    return snapshot.accounts.flatMap((account) => {
      const item = /** @type {{ parentPmaAccountId?: string, billingGroupMember?: boolean, customerViewVerified?: boolean, status?: string }} */ (
        key === "current" ? account.current : account.previous
      );
      if (!item?.billingGroupMember || !item.customerViewVerified || !["normal", "create", "update"].includes(item.status ?? "")
        || !item.parentPmaAccountId || !/^\d{12}$/.test(item.parentPmaAccountId) || !/^\d{12}$/.test(account.id)) return [];
      return [{ cmaId, parentPmaId: item.parentPmaAccountId, memberId: account.id, month }];
    });
  });
}

/** @param {ReturnType<typeof verifiedSecondaryMembers>} records */
export function secondaryMembershipIndex(records) {
  const index = /** @type {Map<string, string | null>} */ (new Map());
  for (const record of records) {
    const key = `${record.parentPmaId}:${record.memberId}:${record.month}`;
    if (!index.has(key)) index.set(key, record.cmaId);
    else if (index.get(key) !== record.cmaId) index.set(key, null);
  }
  return index;
}
