# Step 6: Observability

Which alerts would have caught this incident early, or stopped it from getting worse? Write one
block per alert, most important first. Three good alerts beat ten vague ones.

For each alert, give the query you'd run. Use LogQL for Loki, PromQL for Prometheus, or name the
CloudWatch metric for anything in `aws/`.

All three alerts were backtested against the incident data (Loki and Prometheus through Grafana, CloudWatch from `aws/cloudwatch_sqs_metrics.json`) over 28 Nov – 5 Dec. Each one is silent from 28 Nov until the deploy and fires within hours of it. The incident was actually detected by customers, 3.5 days later (support ticket, 4 Dec 18:20 GST).

## Alert 1

- **Name:** `receipt-worker-messages-redelivered` (receipts processed twice)
- **What it catches:** SQS handing a receipt to a second worker while the first is still processing it, or after the first died. This is the direct cause of the 227 duplicate matches and the 233 cascaded wrong matches (step 2). On a healthy worker it never happens: the log has zero `attempt>=2` lines from 28 Nov until the deploy. It is the earliest and most specific signal of this incident, and it fires regardless of *why* processing got slow (OCR, CPU starvation, OOM, a slow database).
- **Query:** LogQL (Grafana alert rule on Loki):
  `sum(count_over_time({service_name="receipt-worker", deployment_environment="prod"} |= "message received" | logfmt | attempt >= 2 [15m])) > 0`
  Companion PromQL for the cause (share of receipts slower than the visibility timeout; use `le="600.0"` now that the timeout is 900 s):
  `(sum(rate(receipt_processing_duration_seconds_count{deployment_environment="prod"}[15m])) - sum(rate(receipt_processing_duration_seconds_bucket{deployment_environment="prod",le="300.0"}[15m]))) / sum(rate(receipt_processing_duration_seconds_count{deployment_environment="prod"}[15m])) > 0.01`
- **Threshold and duration:** > 0 for 10 minutes. Backtest: first true at **2026-12-01 09:10Z**, so it would page at about 09:20Z, the minute the first wrong match was saved (09:19:23Z). At most 47 redeliveries per 15 minutes; none before the deploy. The PromQL companion first fires at 09:20Z.
- **Who it notifies, and how:** Page the expenses team on-call (owners of `receipt-worker`, `team=expenses`) through PagerDuty, and post to `#eng-expenses-oncall` in Slack. It is a page, not a ticket: every minute it fires, receipts can be matched to the wrong transaction, and those matches spread.
- **What the person does first:** Check what changed (`kubectl -n receipts rollout history deploy/receipt-worker`). If a deploy happened in the last few hours, roll it back (`kubectl -n receipts rollout undo deploy/receipt-worker`) before debugging: the previous version had zero redeliveries. Then compare the `match saved` `duration_ms` to the queue's visibility timeout, and look at Alert 3 for OOM kills.

## Alert 2

- **Name:** `receipt-processing-dlq-not-empty` (receipts stuck on "Processing")
- **What it catches:** any message moved to `receipt-processing-dlq`. Each one is a customer receipt that will stay on "Processing" until someone redrives it (step 3: 25 receipts, 9 customers). Nothing reads this queue, so without the alert the messages sit there until they expire 14 days after upload. The old backlog alarm (main queue > 500) could not catch this, because the main queue was being *drained into* the DLQ and never had more than 13 messages visible.
- **Query:** CloudWatch `AWS/SQS` `ApproximateNumberOfMessagesVisible`, `QueueName=receipt-processing-dlq`, statistic Maximum, period 300 s. Implemented in `infra/main.tf` as `aws_cloudwatch_metric_alarm.receipt_processing_dlq_not_empty`.
- **Threshold and duration:** > 0 for 1 period (5 minutes). Backtest: the DLQ goes 0 → 1 in the **2026-12-01 23:05Z** period (`rcp_b8z8vff876rp`) and climbs to 28. This would have paged about 3 days before the customer email.
- **Who it notifies, and how:** Page the expenses team on-call through PagerDuty (`receipt-alerts-page` SNS topic), and post to `#eng-expenses-oncall`. The on-call also tells the support lead in `#support-escalations`: these are receipts customers can see are stuck.
- **What the person does first:** Look at the dead-lettered messages (`aws sqs receive-message --queue-url …receipt-processing-dlq --visibility-timeout 0 --max-number-of-messages 10`) to get the `receipt_id`s and page counts. Check for OOM kills (Alert 3). **Do not redrive until the cause is fixed,** or the messages die again and take other receipts with them. Once fixed, redrive with `aws sqs start-message-move-task --source-arn <dlq arn>` well before the 14-day expiry, and confirm the receipts leave `PROCESSING`.

## Alert 3

- **Name:** `receipt-worker-container-restarting` (OOM kills and crash loops)
- **What it catches:** the worker container being killed and restarted, here 92 OOM kills of a 2Gi container running 8 in-process OCR workers. Every kill drops all in-flight receipts on that pod. That feeds both the redeliveries (Alert 1) and the DLQ (Alert 2), and it points straight at the infrastructure cause.
- **Query:** PromQL:
  `sum by (pod) (increase(kube_pod_container_status_restarts_total{deployment_environment="prod", container="receipt-worker"}[15m])) > 0`
  Early warning before the kill (working set against the memory limit; the cluster doesn't export `kube_pod_container_resource_limits`, so the limit is written in, and must be updated with it, now 4Gi):
  `max by (pod) (container_memory_working_set_bytes{deployment_environment="prod", container="receipt-worker"}) / (4 * 1024^3) > 0.9`
- **Threshold and duration:** restarts > 0 within 15 minutes, sustained for 10 minutes (one isolated restart doesn't page). Memory over 90% for 5 minutes goes to Slack only. Backtest: restarts first true at **2026-12-01 09:10Z** (up to 6.4 restarts per 15 minutes); memory over 90% of the old 2Gi limit first at 09:05Z. Neither fires between 28 Nov and the deploy.
- **Who it notifies, and how:** Page the expenses team on-call through PagerDuty for the restart alert. Post the memory early warning to `#eng-expenses-oncall` only. If the platform team owns node sizing, they're added to the incident, not paged.
- **What the person does first:** `kubectl -n receipts describe pod <pod>` to confirm `OOMKilled` (exit 137). Check `receipt_worker_processes` and memory per process. Roll back the recent deploy, or lower `WORKER_PROCESSES` / raise the memory limit (`infra/main.tf`), and check that Alerts 1 and 2 clear.

## Also worth having (lower priority, not paging)

- **`receipt-worker-db-pool-errors`:** `sum(count_over_time({service_name="receipt-worker", deployment_environment="prod"} |= "pg-pool" | logfmt | level="error" [15m])) > 0` goes to Slack. It first fires 2026-12-01 10:05Z. It would have pointed at the 28 false "No match found" results, where database errors were swallowed as NO_MATCH. With the step 4 fix these errors now fail and retry, so a Slack notice is enough.
- **`receipt-processing-oldest-message-age`:** CloudWatch `ApproximateAgeOfOldestMessage` > 600 s for 10 minutes, paging (in `infra/main.tf`). It reached 1000 s during the incident, and it catches throughput loss after the new, smaller worker sizing.
- **Rejected:** a no-match-rate alert (NO_MATCH share > 3%), because it also fires on normal days before the deploy, and `receipt_worker_processes > 2`, because the old version also ran 8 processes. The process count only became dangerous once OCR moved in-process. Alert 3 catches the consequence instead.

## Dashboards

None exported. I would add three panels to the existing **Alaan · Receipt processing** dashboard, one per alert above:

1. Redeliveries per 15 minutes (the Alert 1 LogQL), next to p95 `receipt_processing_duration_seconds` with a threshold line at the queue's visibility timeout.
2. DLQ depth (CloudWatch).
3. Container restarts and memory working set as a percentage of the limit.

Each panel should have its deploy annotations, so a deploy followed by a change is visible.
