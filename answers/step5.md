# Step 5: infrastructure fix

List every change you made to `infra/main.tf`. For each one, say what you changed, why, and
what could go wrong.

## Change 1

- **What changed:** Worker sizing. `WORKER_PROCESSES=2` (var `worker_processes`), memory 4Gi request = limit (was 1Gi/2Gi), CPU request 2. Replicas 4.
- **Why:** 8 processes per pod ran OCR in 2Gi and were OOM-killed 92 times. That caused both the duplicates (step 2) and the DLQ (step 3). 2 processes in 4Gi gives each about 2Gi. Request = limit means the node can't overcommit. 4 × 2 = 8 concurrent receipts against a peak of about 10 messages a minute.
- **Risk:** Lower throughput if OCR is still slow; the oldest-message-age alarm shows it, and the fix is more replicas. A single receipt over 2Gi can still OOM; the DLQ alarm catches it.

## Change 2

- **What changed:** Queue `visibility_timeout_seconds` 300 → 900. The same value is passed to the pod as `VISIBILITY_TIMEOUT_SECONDS`, so the step 4 heartbeat extends it every 300 s.
- **Why:** p99 was 329 s and 217 saves took over 300 s, so SQS redelivered while attempt 1 was still running. 900 s also protects a rollback to an image without the heartbeat.
- **Risk:** A truly dead worker's message waits 15 min, not 5, and a poison message reaches the DLQ in about 45 min. Both values come from one `local`, so they can't drift apart.

## Change 3

- **What changed:** A new `receipt-alerts-page` SNS topic → PagerDuty (`var.pagerduty_endpoint`), plus:
  - DLQ visible > 0 for 5 min: page.
  - Main queue oldest message age > 600 s for 10 min: page.
  - Backlog alarm threshold 500 → 100 (Slack).
- **Why:** The DLQ filled to 28 from 1 Dec 23:05Z and nobody knew for 3 days. The backlog alarm could never fire: at most 13 messages were ever visible. Message age reached 1000 s on day 1.
- **Risk:** One bad upload pages someone, but it is a real stuck customer receipt. The PagerDuty URL is required, so plan fails without it, on purpose.

## Change 4

- **What changed:** Terraform now matches the live `k8s/deployment.yaml`:
  - namespace `expenses` → `receipts`;
  - ECR account → `384920176451`;
  - `SQS_QUEUE_URL` and `DATABASE_URL` (secret) added;
  - port 9102, Prometheus annotations, `/healthz` liveness probe, `deployment_environment` label, node selector, rolling strategy;
  - `image_tag` has no default;
  - `args` → `command`;
  - grace period 30 → 120 s, because the worker now finishes or releases its receipt on SIGTERM.
- **Why:** Applying the old file would have created a second deployment in the wrong namespace, with no database URL, and dropped the label the alerts filter on.
- **Risk:** The first apply needs `terraform import kubernetes_deployment.receipt_worker receipts/receipt-worker` and a reviewed plan. Replicas go from 3 to 4. `terraform validate` passes and runs in CI.

## Anything you chose not to change, and why

- **`maxReceiveCount = 3`:** raising it lets a poison receipt kill more pods before it reaches the (now alarmed) DLQ.
- **`redrive_allow_policy = byQueue`:** already correct. Live `allowAll` is drift, fixed on apply.
- **Container path (`worker/main.js` vs live `src/main.js`):** depends on the image. Confirm it before applying.
- **Retention:** the DLQ is already at the 14-day maximum.
- **Moving OCR to its own service:** the real long-term fix, but it is a code change. See the step 7 action items.
- **Autoscaling (KEDA/HPA):** later. 4 fixed replicas plus the age alarm are enough for about 10 messages a minute.
