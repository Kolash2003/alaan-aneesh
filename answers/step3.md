# Step 3: Why do some receipts never get processed?

Fill in each section. Keep the headings.

## cause

A large multi-page receipt pushes a pod (8 in-process OCR workers, 2Gi limit) over its memory, and the whole container is OOM-killed before the message is deleted. SQS redelivers it 300 s later, and the next pod dies too. After 3 receives (`maxReceiveCount = 3`) it moves to `receipt-processing-dlq`. Nothing reads or alarms on the DLQ, so the receipt stays `PROCESSING` forever. Each kill also drops the other 7 in-flight messages on that pod, which feeds the step 2 duplicates.

## evidence

- **Example `rcp_hbk4d9nsb1f9`** (7 pages, the customer email). Loki `{…deployment_environment="prod"} |= "rcp_hbk4d9nsb1f9"` + `k8s/kubectl_events.json`:
  ```text
  06:28:39 g09hs received attempt=1   06:29:08 g09hs OOMKilled
  06:33:39 z9j63 received attempt=2   06:33:59 z9j63 OOMKilled
  06:38:40 14fsk received attempt=3   06:38:59 14fsk OOMKilled   -> DLQ, status stays PROCESSING
  ```
- **25 stuck** (`data/receipts.csv`: PROCESSING, no match row). 20 of the 25 have more than 4 pages (most receipts have 1–3). That is 2 in 100 of all receipts over 4 pages (20 of 435).
- **Loki:** 22 of the 25 reached attempt 3 and were never acked. The other 3 lost the attempt-3 log line in the kill.
- **DLQ** (`aws/cloudwatch_sqs_metrics.json`): 0 until 1 Dec 23:05Z (`rcp_b8z8vff876rp`, 24 pages), then 28. The 28 are the 25 stuck receipts plus already-matched receipts whose retries died (e.g. `rcp_sq3xaqwf10c6`).
- **`infra/main.tf`:** no DLQ alarm. The only alarm (backlog > 500) never fired; the main queue peaked at 13.
- **Urgency:** DLQ retention is 14 days from the original send, so the first messages expire around 15 Dec. Redrive them after the memory fix.

## other no-match problems

Yes: **28 receipts** are `NO_MATCH` although a transaction with the same company, amount and currency, within 3 days, exists. This includes all 3 inbox examples (e.g. `rcp_a4061reyqh2j`, AWS USD 866.66). There were none on 28–30 Nov.

Cause: Postgres pool errors (`logger=pg-pool msg="unexpected error on idle client"`, 27 times, none before the deploy) are swallowed by `Consumer.loadCandidates()` (`worker/consumer.js:55-61`), which returns `[]`. The worker saves `NO_MATCH` and acks, so the receipt is never retried. For 27 of the 28, that error was logged on the same pod and process within the 10 minutes before. Not a currency problem: all 28 have the same currency as their transaction.
