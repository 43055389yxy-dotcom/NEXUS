#!/usr/bin/env bash
set -Eeuo pipefail

AWS_REGION="${AWS_REGION:-us-east-1}"
FUNCTION_NAME="${NEXUS_BROKER_FUNCTION_NAME:-TontianConsoleBroker}"
FUNCTION_TIMEOUT="${NEXUS_BROKER_TIMEOUT:-900}"
SUPPORT_FUNCTION_NAME="${NEXUS_SUPPORT_SCHEDULE_FUNCTION_NAME-NexusSupportBillingScheduled}"

# The Support worker runs separately from the broker in production. Deploy its
# code alongside the broker, without changing the EventBridge rule or runtime settings.
support_revision=""
if [[ -n "$SUPPORT_FUNCTION_NAME" ]] && [[ "$FUNCTION_NAME" == "TontianConsoleBroker" || -n "${NEXUS_SUPPORT_SCHEDULE_FUNCTION_NAME+x}" ]]; then
  if support_config="$(aws lambda get-function-configuration \
    --region "$AWS_REGION" --function-name "$SUPPORT_FUNCTION_NAME" \
    --query '[Handler,RevisionId,State,LastUpdateStatus]' --output text 2>&1)"; then
    read -r support_handler support_revision support_state support_update <<< "$support_config"
    if [[ "$support_handler" != "support-billing-handler.handler" || -z "$support_revision" || "$support_revision" == "None" || "$support_state" != "Active" || "$support_update" != "Successful" ]]; then
      echo "Support worker is not an active, healthy support-billing Lambda: $SUPPORT_FUNCTION_NAME" >&2
      exit 1
    fi
  elif [[ "$support_config" == *"(ResourceNotFoundException)"* ]]; then
    echo "No separate Support billing worker in this environment"
  else
    printf '%s\n' "$support_config" >&2
    exit 1
  fi
fi

PACKAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nexus-broker.XXXXXX")"

cleanup() {
  rm -rf "$PACKAGE_DIR"
}
trap cleanup EXIT

cp infra/lambda/*.mjs "$PACKAGE_DIR/"
(
  cd "$PACKAGE_DIR"
  zip -q -X broker.zip ./*.mjs
)

aws lambda update-function-code \
  --region "$AWS_REGION" \
  --function-name "$FUNCTION_NAME" \
  --zip-file "fileb://$PACKAGE_DIR/broker.zip" \
  --no-cli-pager \
  >/dev/null

aws lambda wait function-updated \
  --region "$AWS_REGION" \
  --function-name "$FUNCTION_NAME"

current_timeout="$(aws lambda get-function-configuration \
  --region "$AWS_REGION" \
  --function-name "$FUNCTION_NAME" \
  --query 'Timeout' \
  --output text)"

if [[ "$current_timeout" != "$FUNCTION_TIMEOUT" ]]; then
  aws lambda update-function-configuration \
    --region "$AWS_REGION" \
    --function-name "$FUNCTION_NAME" \
    --timeout "$FUNCTION_TIMEOUT" \
    --no-cli-pager \
    >/dev/null

  aws lambda wait function-updated \
    --region "$AWS_REGION" \
    --function-name "$FUNCTION_NAME"
fi

read -r state update_status < <(
  aws lambda get-function-configuration \
    --region "$AWS_REGION" \
    --function-name "$FUNCTION_NAME" \
    --query '[State,LastUpdateStatus]' \
    --output text
)

if [[ "$state" != "Active" || "$update_status" != "Successful" ]]; then
  echo "Lambda deployment did not become healthy: state=$state update=$update_status" >&2
  exit 1
fi

echo "Lambda deployment succeeded: $FUNCTION_NAME"

if [[ -n "$support_revision" ]]; then
  aws lambda update-function-code \
    --region "$AWS_REGION" \
    --function-name "$SUPPORT_FUNCTION_NAME" \
    --revision-id "$support_revision" \
    --zip-file "fileb://$PACKAGE_DIR/broker.zip" \
    --no-cli-pager \
    >/dev/null
  aws lambda wait function-updated --region "$AWS_REGION" --function-name "$SUPPORT_FUNCTION_NAME"
  echo "Lambda deployment succeeded: $SUPPORT_FUNCTION_NAME (schedule unchanged)"
fi
