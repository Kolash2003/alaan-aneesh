# Step 3: Why do some receipts never get processed?

Fill in each section. Keep the headings.

## cause

These receipts end up in the dead-letter queue, `receipt-processing-dlq`, and nothing reads it. ocr-v2 runs OCR inside the worker, and each pod runs 8 worker processes (`processes=8`) under a 2Gi memory limit. A large multi-page receipt (most of the 25 have 7–24 pages) pushes the pod past 2Gi, and Kubernetes OOM-kills the whole container, about 15–90 s after processing starts. The kill happens before the worker deletes the message, so SQS makes it visible again 300 s later. Another pod picks it up and is OOM-killed in turn. After the third receive (`maxReceiveCount = 3`), SQS moves the message to the DLQ. The receipt row never leaves `PROCESSING`, because the worker only writes a status on success. There is no consumer, no alarm, and no dashboard for the DLQ, so nobody noticed. Re-uploading the same file fails the same way, as support reported. Each of these kills also takes down the other 7 in-flight messages on that pod, which get redelivered and feed the duplicate matches from step 2.

## evidence

**Example: `rcp_hbk4d9nsb1f9`** (Wadi Foods, Careem AED 23.64, 7 pages, from the customer email). Loki `{service_name="receipt-worker",deployment_environment="prod"} |= "rcp_hbk4d9nsb1f9"`, with the OOM events from `k8s/kubectl_events.json` interleaved:

```text
06:28:39 g09hs message received  attempt=1 pages=7
06:29:08 g09hs OOMKilled (exit code 137): memory usage reached the 2Gi limit
06:33:39 z9j63 message received  attempt=2        <- +300 s, visibility timeout
06:33:59 z9j63 OOMKilled
06:38:40 14fsk message received  attempt=3
06:38:59 14fsk OOMKilled
(no more log lines; the 4th receive moves the message to the DLQ; status stays PROCESSING)
```

The first stuck receipt, `rcp_b8z8vff876rp` (24 pages), follows the same pattern on 1 Dec: received at 22:50:56, 22:55:56 and 23:00:57, with OOMKilled at 22:51:10, 22:56:12 and 23:02:17. The DLQ count first goes to 1 in the 23:05Z CloudWatch period.

**Files and queries:**

- `data/receipts.csv`: 25 receipts in the window with `status=PROCESSING`, no match row, and `updated_at = uploaded_at`. Their page counts are 1, 1, 3, 4, 5, 7, 7, 8, 8, 15, 15, 17, 17, 18, 19, 20, 21, 22, 22, 22, 23, 23, 24, 24, 24, so 20 of 25 have more than 4 pages, against 1–3 pages for most receipts. The 2 one-page receipts died alongside a big one on the same pod.
- Loki: `{…} |= "message received" | logfmt | attempt="3"` returns 103 messages, of which 79 were later acked and 24 never were. 22 of the 25 stuck receipts are among those 24. For the other 3 (`rcp_1dnq6jpxzs9a`, `rcp_3zc3c10f8hke`, `rcp_809zhp44jrw5`), Loki has attempts 1 and 2; the third receive's log line was lost when the container was killed.
- `k8s/kubectl_events.json`: 92 `OOMKilled … memory usage reached the 2Gi limit` events on the three ocr-v2 pods, the first at 2026-12-01T09:05:22Z, none on the old pods, plus 23 BackOff events. Every attempt above is followed by an OOMKilled event on the same pod.
- `aws/cloudwatch_sqs_metrics.json`: `ApproximateNumberOfMessagesVisible` on `receipt-processing-dlq` is 0 until 2026-12-01T23:05Z, then rises to **28**, where it still was at the export. `aws/sqs_queue_attributes.json` agrees: the DLQ holds 28 and the main queue holds 0. The 28 are the 25 stuck receipts plus messages for receipts that a slow earlier attempt had already matched before its retries were killed (for example `rcp_sq3xaqwf10c6`: attempt 1 saved a match after 650 s, while attempts 2 and 3 died).
- `infra/main.tf`: `maxReceiveCount = 3`, `visibility_timeout_seconds = 300`, and no alarm on the DLQ. The only alarm, on main-queue backlog over 500, never fired, because the main queue drained.

**When and how often:** first DLQ arrival 2026-12-01 23:0xZ (`rcp_b8z8vff876rp`). Stuck receipts by upload day: 1, 7, 8, 9 (1–4 Dec), about 2 out of every 100 receipts with more than 4 pages (20 of 435). Customers affected: 9, with 11 at Wadi Foods.

**Urgency:** the DLQ's `MessageRetentionPeriod` is 14 days, and for a standard queue that is counted from the original send time. The earliest dead-lettered messages expire around 15 Dec, the day after the customer's auditors arrive. They must be redriven, after the memory fix, before then.

## other no-match problems

Yes: **28 receipts** (1–4 Dec) are `NO_MATCH` even though a transaction from the same company has the same amount, currency, and a date within 3 days, including all three from the inbox (`rcp_a4061reyqh2j` AWS USD 866.66 against `AWS EMEA` USD 866.66; `rcp_5saj7qkyd044`; `rcp_90753ahr51rv`). There were none on 28–30 Nov.

Cause: the database connection pool breaks in the busy, restarting worker processes, and the error is swallowed. Loki shows 27 `level=error logger=pg-pool msg="unexpected error on idle client"` lines, none before the deploy. For **27 of the 28** false no-matches, the same pod and process logged that error within 10 minutes before. `Consumer.loadCandidates()` (`worker/consumer.js:55-61`) catches any error from `findCandidateTransactions` and returns `[]`. The worker then logs `no match found candidates=0`, saves `NO_MATCH`, and **acks the message**, so the failure is never retried and looks like an ordinary no-match. Currency was ruled out: all 28 have the same currency as their transaction (23 AED, 5 USD).
