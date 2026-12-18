#!/usr/bin/env bash
set -euo pipefail

REGION="${AWS_REGION:-us-east-1}"
FUNCTION_NAME="NexusApnMonitorScheduled"
RULE_NAME="nexus-cma-billing-transfer-daily"
STATEMENT_ID="NexusCmaBillingTransferSchedule"

FUNCTION_ARN="$(aws lambda get-function-configuration --region "$REGION" --function-name "$FUNCTION_NAME" --query FunctionArn --output text)"
RULE_ARN="$(aws events put-rule --region "$REGION" --name "$RULE_NAME" --schedule-expression 'cron(0 6 * * ? *)' --state ENABLED --description 'Refresh CMA billing transfer history daily at 14:00 Asia/Shanghai' --query RuleArn --output text)"
if ! aws lambda get-policy --region "$REGION" --function-name "$FUNCTION_NAME" --query Policy --output text | jq -e --arg sid "$STATEMENT_ID" --arg arn "$RULE_ARN" '.Statement[] | select(.Sid == $sid and .Condition.ArnLike["AWS:SourceArn"] == $arn)' >/dev/null; then
  aws lambda add-permission --region "$REGION" --function-name "$FUNCTION_NAME" --statement-id "$STATEMENT_ID" --action lambda:InvokeFunction --principal events.amazonaws.com --source-arn "$RULE_ARN" >/dev/null
fi
aws events put-targets --region "$REGION" --rule "$RULE_NAME" --targets "$(jq -cn --arg arn "$FUNCTION_ARN" '[{Id:"NexusCmaBillingTransfer",Arn:$arn,Input:"{\"billingTransferScan\":true}"}]')" | jq -e '.FailedEntryCount == 0'
