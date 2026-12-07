# Receipts incident: progress log

Hackathon kit (see README.md). `receipt-worker` matches uploaded receipts to card transactions. It broke after the `2026.12.01-ocr-v2` deploy. Update this file after every step.

## Rules
- `TOKEN` and `SERVER` are secrets. They are in `.gitignore`, never commit them (the GitHub repo is public).
- Ask the user before running `python submit.py N`: it sends answers to the event server.
- Keep the exported names in `worker/` (`Consumer`, `workerCount`, ...): the graders call them.
- Mistakes carry forward: step 1 numbers feed the postmortem.
- Prometheus via the Grafana proxy `.../uid/prometheus/api/v1`; `pq.sh '<promql>'` backtests a query (first/last firing time). Metrics: container_memory_working_set_bytes, kube_pod_container_status_restarts_total, receipt_matches_saved_total, receipt_messages_processed_total{outcome}, receipt_processing_duration_seconds_*, receipt_worker_processes.
- Scratch scripts: `/tmp/claude-1000/s/045170645610/scratchpad/` (`step1.py` reproduces the step 1 numbers; `lq.sh '<logql>' [limit] [start] [end]` queries Loki via the Grafana proxy `http://43.205.170.133:3000/api/datasources/proxy/uid/loki/...`; `show.py` prints the results).
- Loki labels: `service_name`, `deployment_environment` (prod/uat), `namespace` (receipts/receipts-uat), `pod`, `level`. Always filter `deployment_environment="prod"`.

## Status

| Step | Status | Submitted |
|------|--------|-----------|
| 1. Triage | Done, in `answers/step1.md` | Yes, 2026-12-07 12:05 |
| 2. Wrong matches | Done, in `answers/step2.md` | Yes, 2026-12-07 12:05 |
| 3. Vanished receipts | Done, in `answers/step3.md` | Yes, 2026-12-07 12:05 |
| 4. Code fix | Done: worker/consumer.js, store.js, main.js, tests/incident.test.js (12/12 pass; the 6 new tests fail on the old code) | Yes, 2026-12-07 12:05 |
| 5. Infra fix | Done: infra/main.tf + answers/step5.md (not terraform-validated: no terraform binary here) | Yes, 2026-12-07 12:05 |
| 6. Observability | Done, in `answers/step6_alerts.md` (no dashboard JSON) | Yes, 2026-12-07 12:05 |
| 7. Postmortem | Done, in `answers/step7_postmortem.md` | Yes, 2026-12-07 12:05 |

## Step 1 findings (done)
Window: receipts uploaded 2026-12-01T00:00Z to 2026-12-04T23:59Z. Source: the `data/*.csv` exports.

- **460 wrong or duplicate matches**
  - 227 receipts have more than 1 row in `receipt_matches.csv`.
  - 459 have a match row whose transaction doesn't fit: amount, currency, company, or date more than 3 days apart.
  - 226 are in both groups, giving 460.
  - Every one of the 460 has a fitting transaction for the same company.
- **25 never processed:** status PROCESSING with no match row. The DLQ holds 28 messages (`aws/sqs_queue_attributes.json`).
- **31 customers affected:** 28 with wrong or duplicate matches, 9 with stuck receipts.
- **Started 2026-12-01T09:19:23Z** with `rcp_asymd15r9zgd`. The ocr-v2 rollout began at 08:59:58Z (`k8s/kubectl_events.json`).
- **Baseline:** 28 to 30 Nov have 0 bad matches. Bad matches by day from 1 Dec: 38, 101, 127, 193 (getting worse).
- **Duplicates:** one correct match row plus a worse one saved seconds later, so the same message was processed twice.
- **No transaction is shared by 2 receipts.**
- **Open question:** bad matches score 0.52 to 0.67, some below `MIN_SCORE` 0.6. The kit code would never save those, so prod may run different code (the live command is `src/main.js`, not `worker/main.js`).
- **Not checked:** "prod only" against Loki `deployment_environment="prod"`. The CSVs have no environment column.

## Step 2 findings (done, proven with Loki)
- **Every pod runs 8 processes:** all ocr-v2 pods log `processes=8 cpus=8` and restart often (OOM).
- **Processing got slower:** `match saved` duration_ms p50/p95/p99 went from 13s/–/24s before the deploy to 67s/212s/329s after. 217 saves took over 300s, longer than the queue's visibility timeout.
- **Redeliveries started with the deploy:** attempt=1: 17126, attempt=2: 570, attempt=3: 103. Before the deploy there were none with attempt 2 or more.
- **Cause 1, duplicates (227 receipts):**
  - The message comes back after 300s while attempt 1 is still running.
  - Attempt 1 saves the right match. Attempt 2 then sees that transaction as taken and saves the next best, which is wrong.
  - `receipts.matched_transaction_id` = the last write, so the app shows the wrong one.
  - Example: `rcp_0fssv9vwb69v`. Attempt 1 on 14fsk saved txn_388d26e1fd5c (0.92, 342s). Attempt 2 started on z9j63 300s after attempt 1 and saved txn_93504c26fafd (0.52).
- **Cause 2, cascade (233 receipts):**
  - A duplicate's wrong match takes another receipt's transaction. That receipt then picks a wrong one, and so on.
  - For all 233, the correct transaction is held by another receipt; 234 of the 258 holding rows are themselves wrong.
  - Example: rcp_g36f8m96d66q took txn_4d4f5c4c19c3, which belongs to rcp_h0c2h64tc7kh.
  - This is why the daily count grows: 38, 101, 127, 193.
- **Ruled out:**
  - OCR misreads: the stored OCR values fit a real transaction for all 460.
  - The matcher logic: 0 bad matches before the deploy.
  - Shared transactions: no transaction is matched to 2 receipts.
- **Open:** prod saves scores of 0.52 to 0.59, below the repo's `MIN_SCORE=0.6`. Prod runs `src/main.js`, so the code may differ.
- **Logs to use in step 3:** 27 `unexpected error on idle client` errors (a Postgres pool error, likely the false NO_MATCH via `loadCandidates` swallowing the error) and 449 `ocr low confidence` warnings.

## Step 3 findings (done)
- **Chain of events:**
  - A big multi-page receipt is processed by the in-process OCR, with 8 processes sharing a 2Gi pod.
  - The whole container is OOMKilled before the message is deleted.
  - The message comes back after 300s, and the next pod is OOMKilled too.
  - On the 4th receive, SQS moves it to the DLQ (`maxReceiveCount=3`).
  - The receipt stays PROCESSING forever, because nothing reads or alarms on the DLQ.
- **Example:** `rcp_hbk4d9nsb1f9` (7 pages). It was received at 06:28:39, 06:33:39 and 06:38:40 on 2 Dec, and its pod was OOMKilled each time (06:29:08 g09hs, 06:33:59 z9j63, 06:38:59 14fsk).
- **First DLQ message:** `rcp_b8z8vff876rp` (24 pages), at 2026-12-01 ~23:05Z.
- **Page counts:** 20 of the 25 stuck receipts have more than 4 pages. That is about 2 in 100 of all receipts over 4 pages (20 of 435).
- **Count:** 22 of the 25 reached attempt 3 in Loki without an ack. The other 3 lost the attempt 3 log line in the kill.
- **DLQ size:** 28 = the 25 stuck + already-matched receipts whose retries died (e.g. `rcp_sq3xaqwf10c6`).
- **Each OOM kill also takes down 7 other in-flight messages**, which feeds the step 2 duplicates.
- **Urgency:** a standard queue keeps a moved message's original timestamp, and the DLQ keeps messages 14 days. The first messages expire around 15 Dec, so redrive them after the memory fix and before then. The auditors arrive 14 Dec.
- **False NO_MATCH (28 receipts, including all 3 inbox examples):**
  - A Postgres pool error (`logger=pg-pool msg="unexpected error on idle client"`, 27 times, none before the deploy) is swallowed by `loadCandidates` (`consumer.js:55-61`), which returns `[]`.
  - The worker then saves NO_MATCH and acks, so the receipt is never retried.
  - 27 of 28 were preceded by that error on the same pod+proc within 10 min.
  - Not a currency problem.

## Step 4 (done)
- `store.saveMatch`: one result per receipt and one receipt per MATCHED transaction, checked and written in one step. It throws `MatchConflict` ('receipt' | 'transaction'). Prod needs the same as Postgres constraints: UNIQUE(receipt_id) + partial UNIQUE(transaction_id) WHERE status='MATCHED'.
- `Consumer.handle`:
  - Skips and acks a receipt already MATCHED or NO_MATCH.
  - On a 'receipt' conflict, syncs the status and acks.
  - On a 'transaction' conflict, re-ranks, up to 3 tries.
  - Heartbeats `changeVisibility` every timeout/3 (option `visibilityTimeout`, from env `VISIBILITY_TIMEOUT_SECONDS`, default 300).
  - `loadCandidates` no longer swallows DB errors, so the message isn't acked and is retried.
- `workerCount({env, cpuMax})`: `WORKER_PROCESSES` env > cgroup v2 `/sys/fs/cgroup/cpu.max` > host CPUs.
- The queue URL reads `QUEUE_URL || SQS_QUEUE_URL` (the live deployment uses SQS_QUEUE_URL).
- Tests are in `tests/incident.test.js`: redelivery, concurrent duplicate, two receipts racing for one transaction, DB error, heartbeat, workerCount.
- Not done:
  - A FAILED status for poison receipts. An OOM kill can't run code, so the DLQ alarm and redrive cover it (steps 5 and 6).
  - Cleaning up the existing 460 bad rows (a data fix, see the postmortem).

## Step 5 (done)
1. **Worker sizing:** `WORKER_PROCESSES=2` (var `worker_processes`), memory 4Gi request = limit, cpu request 2, replicas 4. That gives 8 concurrent receipts against a peak of 51 messages per 5 minutes.
2. **Visibility timeout:** 300 → 900 (`local.visibility_timeout_seconds`). The same value goes to the pod as `VISIBILITY_TIMEOUT_SECONDS`, so the heartbeat fires every 300s.
3. **Alerting:** a new `receipt-alerts-page` SNS topic → PagerDuty (`var.pagerduty_endpoint`).
   - DLQ visible > 0 for 1×5min: page.
   - Main queue oldest message age > 600s for 2×5min: page.
   - Backlog threshold 500 → 100 (Slack).
   - The old backlog alarm could never fire: at most 13 messages were ever visible.
4. **Drift fix** to match `k8s/deployment.yaml`:
   - namespace `receipts`, ECR account 384920176451;
   - `SQS_QUEUE_URL` and `DATABASE_URL` secret added;
   - port 9102, prometheus annotations, liveness probe, `deployment_environment` label, node selector, rolling strategy;
   - `image_tag` has no default.
   - The first apply needs `terraform import`.
- **Not changed:**
  - `maxReceiveCount` 3.
  - `redrive_allow_policy` byQueue: already correct; live `allowAll` is drift.
  - Container command `worker/main.js` vs live `src/main.js`: confirm with the image first.
  - Retention, grace period, autoscaling.

## Step 6 (done, all backtested; none fire 28 Nov → deploy)
1. **Redeliveries.** LogQL `attempt >= 2` count over 15m > 0 for 10m, pages expenses on-call.
   - First fires 12-01 09:10Z, about the first bad match at 09:19.
   - Companion PromQL: share of receipts slower than 300s.
2. **DLQ not empty.** CloudWatch DLQ visible > 0, pages, and support is told. First fires 12-01 23:05Z.
3. **Container restarts.** PromQL `increase(kube_pod_container_status_restarts_total[15m]) > 0` for 10m, pages. First fires 09:10Z. A memory > 90% of the limit early warning goes to Slack.
- **Extras:**
  - pg-pool errors to Slack (first 10:05Z).
  - Oldest message age (in TF).
- **Rejected:**
  - NO_MATCH ratio: fires before the deploy.
  - processes > 2: the old version also ran 8.

## Step 7 (done)
- **Impact:** 513 receipts (3.0% of 17,143) across 33 customers:
  - 460 wrong or duplicate / 28 customers;
  - 25 stuck / 9;
  - 28 false NO_MATCH / 16.
- **Worst hit:** Wadi Foods 274, Noor Properties 66, Najm Travel 51.
- **Detected** by customers 3d5h after the first wrong match.
- **Long-term fix section (added 2026-12-07, after submit):**
  - Stage 1 (P1): split OCR from matching via a separate matching queue.
  - Stage 2 (P2): a separate OCR service, a queue for big receipts, and an `OCR_FAILED` status.
  - step5.md "not changed" points to it.
- **P0 actions:** roll back to revision 40 now; send support the per-customer list; deploy the fix + DB constraints; correct the data before 14 Dec; redrive the DLQ before about 15 Dec.

## Working theory (all proven in steps 2 and 3; kept for reference)
1. **OOM kills:** the deploy runs OCR in-process. `workerCount()` (`worker/main.js:33`) uses the host CPU count (8 on m7g.2xlarge), not the 2-CPU limit, so about 8 OCR processes share 2Gi. `k8s/kubectl_events.json` has 92 OOMKilled and 23 BackOff events.
2. **Wrong or duplicate matches:**
   - Slow OCR or a killed process takes longer than the 300s visibility timeout, so SQS redelivers the message and two processes handle the same receipt.
   - `saveMatch` (`worker/store.js:81`) always inserts, never upserts.
   - The taken check (`consumer.js:32`) and the save (`consumer.js:42`) aren't atomic.
   - No guard against an already-MATCHED receipt.
   - No visibility extension during processing.
3. **Stuck receipts:** a message killed 3 times goes to the DLQ (`maxReceiveCount=3`). Nothing alerts on the DLQ. Stuck receipts tend to have many pages (7 to 24).
4. **False NO_MATCH:**
   - `loadCandidates` (`consumer.js:58`) swallows DB errors and returns `[]`.
   - The currency check (`matcher.js:46`) may hurt USD receipts.
   - Not yet verified.
5. **Infra drift (`infra/main.tf` vs `k8s/deployment.yaml`):**

   | Setting | Terraform | Live |
   |---|---|---|
   | Namespace | `expenses` | `receipts` |
   | Replicas | 4 | 3 |
   | Queue URL env var | `QUEUE_URL` | `SQS_QUEUE_URL` |
   | Start command | `worker/main.js` | `src/main.js` |
   | DLQ redrive permission | `byQueue` | `allowAll` |

   The only alarm is on backlog and goes to Slack. Nothing pages, no DLQ alarm, no oldest-message-age alarm.

## Next
- All steps written. Remaining:
  - steps 1-7 submitted 2026-12-07 12:05 (resubmit = ask first);
  - the 2-minute pitch;
  - optionally a per-customer affected-receipts CSV for support, and a dashboard JSON.
- Review 2026-12-07 gaps, implemented the same day (not committed or resubmitted yet):
  - `worker/main.js`: `/healthz` on 9102, and SIGTERM handling. It finishes the current receipt, or calls `consumer.release()` after 100s. TF grace period 30 → 120, `args` → `command`.
  - `store.toMatchConflict` maps 23505 + index name to MatchConflict. The prod `db.js` must call it.
  - `db/migrations/20261207_receipt_matches_unique.sql`. Prod `receipt_matches` has no status column and NO_MATCH has no row, so plain unique indexes.
  - `ops/data_fix_plan.py` (read-only) writes `ops/data_fix_plan.csv` + `ops/data_fix.sql` (ROLLBACK by default). It reproduces 513/33. Rematch resets to PROCESSING.
  - `observability/` rules + dashboard; `.github/workflows/checks.yml`. Terraform 1.9.8 validate passes.
  - 15/15 tests pass.
  - Not doable here: OCR split (no OCR code in the kit), FAILED status (needs app/UI), MIN_SCORE (needs prod image), real drift check (needs creds), running the fix/redrive (prod).
  - Comment pass 2026-12-07: removed the `CRITICALITY:` tags (FIXES.md holds the levels) and diff narration; long why-comments cut to 1-2 lines. 15/15 tests pass.
  - Answers trimmed 2026-12-07 (337 → 251 lines, template headings and keys kept). Dashboard moved to `dashboards/receipt-worker-dashboard.json`, so `submit.py 6` picks it up. Steps 1-7 need resubmitting (ask first).
