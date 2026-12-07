# Step 6: Observability

Which alerts would have caught this incident early, or stopped it from getting worse? Write one
block per alert, most important first. Three good alerts beat ten vague ones.

For each alert, give the query you'd run. Use LogQL for Loki, PromQL for Prometheus, or name the
CloudWatch metric for anything in `aws/`.

All three are backtested over 28 Nov – 5 Dec: silent before the deploy, firing within hours of it. Customers actually found the incident 3.5 days later.

## Alert 1

- **Name:** `receipt-worker-messages-redelivered`
- **What it catches:** a receipt handed to a second worker. This is the direct cause of the 460 wrong or duplicate matches. It never happens on a healthy worker, and it fires whatever made processing slow.
- **Query:** LogQL: `sum(count_over_time({service_name="receipt-worker", deployment_environment="prod"} |= "message received" | logfmt | attempt >= 2 [15m])) > 0`
- **Threshold and duration:** > 0 for 10 min. First fires 1 Dec 09:10Z, so it pages at about the first wrong match (09:19Z).
- **Who it notifies, and how:** PagerDuty page to the expenses on-call, plus `#eng-expenses-oncall`.
- **What the person does first:** `kubectl -n receipts rollout history deploy/receipt-worker`. If there was a recent deploy, `rollout undo` it first. Then compare `duration_ms` with the visibility timeout and check Alert 3.

## Alert 2

- **Name:** `receipt-processing-dlq-not-empty`
- **What it catches:** every receipt stuck on "Processing" (25 receipts, 9 customers). The old backlog alarm couldn't see this: the main queue was being drained into the DLQ.
- **Query:** CloudWatch `AWS/SQS ApproximateNumberOfMessagesVisible`, `QueueName=receipt-processing-dlq`, Maximum, 300 s. In `infra/main.tf`.
- **Threshold and duration:** > 0 for 1 period. First fires 1 Dec 23:05Z, 3 days before the customer email.
- **Who it notifies, and how:** PagerDuty page (`receipt-alerts-page`). On-call also tells support in `#support-escalations`.
- **What the person does first:** Read the DLQ messages to get the receipt IDs and page counts, and check Alert 3. Don't redrive until the cause is fixed. Then `aws sqs start-message-move-task`, before the 14-day expiry.

## Alert 3

- **Name:** `receipt-worker-container-restarting`
- **What it catches:** OOM kills (92 here). Each kill drops every in-flight receipt on the pod, which feeds Alerts 1 and 2.
- **Query:** PromQL: `sum by (pod) (increase(kube_pod_container_status_restarts_total{deployment_environment="prod", container="receipt-worker"}[15m])) > 0`. Early warning: `max by (pod) (container_memory_working_set_bytes{…}) / (4 * 1024^3) > 0.9`. The limit is hard-coded because the cluster doesn't export it.
- **Threshold and duration:** restarts > 0 for 10 min (page). Memory > 90% for 5 min (Slack). Restarts first fire 1 Dec 09:10Z.
- **Who it notifies, and how:** PagerDuty page for restarts, Slack for memory.
- **What the person does first:** `kubectl -n receipts describe pod <pod>` to confirm OOMKilled. Roll back, or lower `WORKER_PROCESSES` / raise memory in `infra/main.tf`.

## Also worth having (lower priority, not paging)

- **DB pool errors** (Slack): `{…} |= "pg-pool" | logfmt | level="error"`. First fires 10:05Z. It would have pointed at the 28 false NO_MATCHes.
- **Oldest message age > 600 s** (page, in `infra/main.tf`).
- **Rejected:** NO_MATCH rate (it fires on normal days), and processes > 2 (the old version also ran 8).

## Dashboards

`dashboards/receipt-worker-dashboard.json`, with deploy annotations on every panel:
1. Redeliveries per 15 min, next to p95 processing time against the visibility timeout.
2. Container restarts and memory as a % of the limit.

DLQ depth is covered by the CloudWatch alarm; I couldn't confirm a CloudWatch data source in Grafana. The rule files are in `observability/`.
