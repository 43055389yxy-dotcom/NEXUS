import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../", import.meta.url));

function simulatedDeploy(worker) {
  const runner = String.raw`
aws() {
  local operation="$2" target="" query=""
  shift 2
  while (($#)); do
    case "$1" in
      --function-name) target="$2"; shift ;;
      --query) query="$2"; shift ;;
    esac
    shift
  done
  case "$operation:$target:$query" in
    'get-function-configuration:NexusSupportBillingScheduled:[Handler,RevisionId,State,LastUpdateStatus]')
      case "$NEXUS_TEST_WORKER" in
        missing) echo 'An error occurred (ResourceNotFoundException)' >&2; return 254 ;;
        denied) echo 'An error occurred (AccessDeniedException)' >&2; return 254 ;;
        wrong) printf 'index.handler\trevision\tActive\tSuccessful\n' ;;
        *) printf 'support-billing-handler.handler\trevision\tActive\tSuccessful\n' ;;
      esac ;;
    'get-function-configuration:TontianConsoleBroker:Timeout') printf '900\n' ;;
    'get-function-configuration:TontianConsoleBroker:[State,LastUpdateStatus]') printf 'Active\tSuccessful\n' ;;
    update-function-code:*) echo "UPLOAD:$target" >&2 ;;
    wait:*) ;;
    *) echo "Unexpected operation: $operation $target $query" >&2; return 1 ;;
  esac
}
export -f aws
unset NEXUS_BROKER_FUNCTION_NAME NEXUS_SUPPORT_SCHEDULE_FUNCTION_NAME NEXUS_BROKER_TIMEOUT
exec bash ./infra/deploy-lambda.sh
`;
  return spawnSync("bash", ["-c", runner], {
    cwd: root, encoding: "utf8", env: { ...process.env, NEXUS_TEST_WORKER: worker },
  });
}

test("Jenkins uploads the broker and the existing Support worker without changing the schedule", () => {
  const result = simulatedDeploy("healthy");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.trim(), "UPLOAD:TontianConsoleBroker\nUPLOAD:NexusSupportBillingScheduled");
  assert.match(result.stdout, /NexusSupportBillingScheduled \(schedule unchanged\)/);
});

test("environments without a separate worker still deploy the broker", () => {
  const result = simulatedDeploy("missing");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.trim(), "UPLOAD:TontianConsoleBroker");
});

test("a wrong handler or denied lookup is surfaced before uploading any functions", () => {
  for (const worker of ["wrong", "denied"]) {
    const result = simulatedDeploy(worker);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /UPLOAD:/);
  }
});
