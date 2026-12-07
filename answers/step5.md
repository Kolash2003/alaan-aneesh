# Step 5: infrastructure fix

List every change you made to `infra/main.tf`. For each one, say what you changed, why, and
what could go wrong.

## Change 1

- **What changed:** Worker sizing. A new `worker_processes` variable (default 2) is passed to the pod as `WORKER_PROCESSES`. Memory goes from request 1Gi / limit 2Gi to request = limit = 4Gi, and CPU request from 1 to 2 (= limit). Replicas stay at 4.
- **Why:** This is the root of both failures. Each pod forked 8 processes (`processes=8 cpus=8` in Loki) because the node has 8 vCPUs. Each process ran OCR in memory, inside a 2Gi limit. The container was OOM-killed 92 times (`k8s/kubectl_events.json`). That caused the duplicate processing in step 2 and dead-lettered every large receipt in step 3. 2 processes in 4Gi gives each one about 2Gi, the whole old pod's budget, enough for the 24-page receipts that died. Request = limit makes the pod Guaranteed QoS, so the node can't overcommit memory under it. The step 4 code also caps processes at the CPU limit, so the env var and the code agree. Capacity: 4 pods × 2 processes = 8 concurrent receipts, against a peak of 51 messages per 5 minutes (`NumberOfMessagesSent`, about 10 a minute). Before the deploy, the median was 13 s per receipt.
- **Risk:** Throughput is lower than 24 processes, if in-process OCR is still slow without contention. The new oldest-message-age alarm (Change 3) would show it, and the fix is more replicas, not more processes per pod. 4 × 2 vCPU / 4Gi requests must fit on the `workers-arm-2xl` node group; one node has about 5.8 vCPU free today. A single receipt over about 2Gi can still OOM. The DLQ alarm catches that.

## Change 2

- **What changed:** The queue `visibility_timeout_seconds` goes from 300 to 900. The same value is passed to the worker as `VISIBILITY_TIMEOUT_SECONDS`, so the step 4 heartbeat extends visibility every 300 s.
- **Why:** p99 processing time after the deploy was 329 s, and 217 saves took over 300 s. SQS redelivered the message to a second worker while the first was still working, which produced the 227 duplicate and 233 cascaded wrong matches. 900 s is about 3× the worst p99 we've seen. It also protects a rollback to an image without the heartbeat. The heartbeat in the new code keeps longer receipts invisible.
- **Risk:** A message whose worker really died (OOM, node loss) now waits up to 15 minutes, not 5, before retry. A poison receipt reaches the DLQ after about 45 minutes, not 15. That's acceptable: before, the same failure mode created wrong matches. The env var and the queue setting come from one `local`, so they can't drift apart.

## Change 3

- **What changed:** New alerting, all paging through a new `receipt-alerts-page` SNS topic subscribed to the expenses on-call PagerDuty service (`var.pagerduty_endpoint`), and also posting to the existing Slack topic.
  - `receipt-processing-dlq-not-empty`: `ApproximateNumberOfMessagesVisible` on the DLQ > 0 for one 5-minute period.
  - `receipt-processing-oldest-message-age`: `ApproximateAgeOfOldestMessage` on the main queue > 600 s for 2 periods.
  - The existing backlog alarm threshold goes from 500 to 100 (still Slack only).
- **Why:** The DLQ went from 0 to 28 starting 2026-12-01 23:05Z, and nobody knew for three days. Support found out from customers. The only alarm was backlog > 500, which could not fire: the main queue never had more than 13 visible messages, because it was being drained into the DLQ. Message age reached 1000 s during the incident, and the new alarm would have fired on the first day. The DLQ alarm description includes the runbook and the 14-day expiry, which matters because dead-lettered messages expire around 15 Dec.
- **Risk:** Paging on any DLQ message can be noisy if one bad upload lands there. That is still a real customer-facing stuck receipt, so it should be looked at. A noisy page should lead to fixing the poison message, not to raising the threshold. The PagerDuty URL is a required input; plan fails without it, which is deliberate.

## Change 4

- **What changed:** The deployment now matches what is actually running (`k8s/deployment.yaml`):
  - namespace `expenses` → `receipts`;
  - the ECR account `123456789012` → `384920176451`;
  - `SQS_QUEUE_URL` and `DATABASE_URL` (secret `receipt-worker-db`) added;
  - the metrics port 9102, the Prometheus scrape annotations, the `/healthz` liveness probe, the `deployment_environment` pod label, the `m7g.2xlarge` node selector, and the `maxSurge 1 / maxUnavailable 0` rolling strategy added;
  - `image_tag` no longer has a default (it pointed at `2026.12.01-4f2c9e1`, which is not what runs).
- **Why:** Terraform had drifted so far that applying it would create a *second* deployment in the wrong namespace, from an image in a non-existent account. That deployment would have no `DATABASE_URL` and no queue URL under the name the prod image reads. It would also drop the `deployment_environment` label that Loki and Grafana filter on, and the alert queries in step 6 depend on it. The fixes above can only be rolled out safely once Terraform describes the real deployment. With no default, `image_tag` has to be set explicitly to the build with the step 4 fix.
- **Risk:** The first apply against the real cluster must import the existing deployment (`terraform import kubernetes_deployment.receipt_worker receipts/receipt-worker`) and be reviewed with `plan`. Otherwise Terraform tries to create a duplicate. Replicas go from 3 (live) to 4. Terraform is not installed here, so I checked the file by review and brace balance, not `terraform validate`. Run `terraform fmt` and `terraform validate` before merging.

## Anything you chose not to change, and why

- **`maxReceiveCount = 3`:** with the visibility fix, a message is only redelivered when a worker actually died. Raising it would make each poison receipt OOM-kill more pods, taking other in-flight receipts with it, before it reaches the DLQ, where the new alarm now catches it.
- **DLQ `redrive_allow_policy = byQueue`:** already correct in Terraform. The live queue says `allowAll` (`aws/sqs_queue_attributes.json`), which is drift that the next apply fixes. `byQueue` still allows redriving back to `receipt-processing`, which is how the 28 stuck messages should be replayed once the fixed image is live.
- **Container command (`node worker/main.js` in Terraform, `node src/main.js` live):** this depends on the image layout, which I can't see. It must be confirmed against the fixed image before apply. If the image only has `src/`, the args must follow it.
- **Retention:** 14 days on the DLQ is already the SQS maximum, and 4 days on the main queue is fine once messages are processed in minutes.
- **`termination_grace_period_seconds = 30`:** a rollout can still kill a receipt mid-OCR. With idempotent saves and the 900 s timeout, it is retried once, safely. Graceful SIGTERM draining is a follow-up in the worker, not in infra.
- **Moving OCR out of the worker:** this is the real long-term fix, but it changes the code and architecture, not just infra settings. With OCR in its own service, the matching pods could go back to small memory and a short timeout, and only the OCR pods would need 2Gi per process. The plan is in the postmortem (step 7, "Long-term fix").
- **Autoscaling on queue depth (KEDA or HPA):** worth adding later. A fixed 4 replicas with the age alarm is simpler and enough for the current about 10 messages a minute peak.
