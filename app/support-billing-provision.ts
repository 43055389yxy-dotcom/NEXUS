export function supportBillingProvisionFragment(accountType: string) {
  const read = [
    "billing:ListBillingViews", "billing:GetBillingView", "ce:GetDimensionValues", "ce:GetCostAndUsage", "organizations:ListAccounts",
    "billingconductor:ListBillingGroups", "billingconductor:ListAccountAssociations",
    "billingconductor:ListCustomLineItems", "billingconductor:ListCustomLineItemVersions",
  ];
  const write = ["billingconductor:CreateCustomLineItem", "billingconductor:UpdateCustomLineItem"];
  const policy = {
    Version: "2012-10-17",
    Statement: accountType === "cma" ? [
      { Effect: "Allow", Action: read, Resource: "*" },
      { Effect: "Allow", Action: [write[0]], Resource: "arn:aws:billingconductor::${CURRENT_ACCOUNT_ID}:billinggroup/*" },
      { Effect: "Allow", Action: [write[1]], Resource: "arn:aws:billingconductor::${CURRENT_ACCOUNT_ID}:customlineitem/*" },
    ] : [{ Effect: "Allow", Action: [...read, ...write, "billingconductor:DeleteCustomLineItem"], Resource: "*" }],
  };
  return `
cat >/tmp/tontian-support-billing-policy.json <<EOF_SUPPORT_BILLING
${JSON.stringify(policy)}
EOF_SUPPORT_BILLING
aws iam put-role-policy --role-name TontianOrganizationAutomationRole --policy-name TontianSupportBillingPolicy --policy-document file:///tmp/tontian-support-billing-policy.json
aws iam attach-role-policy --role-name TontianOperationsRole --policy-arn arn:aws:iam::aws:policy/AWSSupportAccess
`;
}
