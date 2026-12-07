# Step 2: Why are receipts matched to the wrong transaction?

Fill in each section. Keep the headings.

## cause

The 2026.12.01-ocr-v2 release (rolled out 2026-12-01 08:59–09:02Z) moved OCR into the worker. The worker forks one process per CPU the *host* reports (`workerCount()` returns `os.availableParallelism()`, so it ignores the container limit), so every pod logs `processes=8 cpus=8` and runs 8 OCR processes on a 2-CPU limit. Processing time went from about 13 s median before the deploy to 67 s median and 329 s at p99 after it, which is longer than the queue's 300 s visibility timeout. The worker never extends visibility while it works, so SQS redelivers the message to a second process while the first is still running. Both copies finish. The first saves the right match. The second then sees the right transaction as already taken (`matchedTransactionIds`) and saves the next-best, wrong transaction. `saveMatch` inserts instead of upserting, and `receipts.matched_transaction_id` is overwritten by the later write, so the receipt shows two matches and the app displays the wrong one (cause 1: duplicate processing, 227 receipts). Each wrong row also takes a transaction that belongs to another receipt. When that receipt is processed, its own transaction looks taken, so it gets a wrong match too, and the damage cascades (cause 2: 233 receipts with a single wrong match, all of whose correct transaction is held by another receipt). The cascade explains why bad matches grow every day: 38, 101, 127, then 193.

## evidence

**Every pod runs 8 processes (LogQL):**
`{service_name="receipt-worker",deployment_environment="prod"} |= "worker starting"`
returns `version=2026.12.01-ocr-v2 processes=8 cpus=8` on all three pods (14fsk, g09hs, z9j63), 30+ times because the pods keep restarting. `k8s/kubectl_events.json` has 92 OOMKilled events for these pods, and `k8s/deployment.yaml` sets limits of cpu 2 and memory 2Gi on m7g.2xlarge (8 vCPU) nodes.

**Processing time against the 300 s visibility timeout (LogQL):**
`quantile_over_time(0.99, {service_name="receipt-worker",deployment_environment="prod"} |= "match saved" | logfmt | unwrap duration_ms [4d]) by ()`

| Window | p50 | p95 | p99 |
|---|---|---|---|
| 28 Nov – 1 Dec 08:59 (old version) | 13.1 s | — | 24.4 s |
| 1 – 4 Dec (ocr-v2) | 66.6 s | 211.6 s | 329.2 s |

`sum(count_over_time({…} |= "match saved" | logfmt | duration_ms > 300000 [4d]))` returns **217** saves that took longer than `VisibilityTimeout=300` (`aws/sqs_queue_attributes.json`).

**Redeliveries:** `sum by (attempt) (count_over_time({…} |= "message received" | logfmt [4d]))` returns attempt=1: 17126, attempt=2: 570, attempt=3: 103. The same query for 28 Nov to the deploy returns **no** attempt ≥ 2 at all.

**Example: `rcp_0fssv9vwb69v`** (Wadi Foods, Amazon.ae AED 574.96, from the customer email)
```
09:21:21 14fsk proc=8 message received  message_id=987b1911… attempt=1
09:26:21 z9j63 proc=1 message received  message_id=987b1911… attempt=2   <- exactly 300 s later, attempt 1 still running
09:27:03 14fsk proc=8 match saved txn_id=txn_388d26e1fd5c score=0.92 attempt=1 duration_ms=342410
09:27:03 14fsk proc=8 message acked
09:27:44 z9j63 proc=1 match saved txn_id=txn_93504c26fafd score=0.52 attempt=2 duration_ms=82129
09:27:44 z9j63 proc=1 message acked
```
`receipt_matches.csv`:
```
mch_4tq1vh6580dx,rcp_0fssv9vwb69v,txn_388d26e1fd5c,0.92,2026-12-01T09:27:03Z   AMAZON.AE MKTPLC 574.96  (right)
mch_br5bwd0y1f45,rcp_0fssv9vwb69v,txn_93504c26fafd,0.52,2026-12-01T09:27:44Z   ADNOC 422 ABU DHABI 270.05  (wrong)
```
`receipts.csv` shows `matched_transaction_id=txn_93504c26fafd`, the later, wrong write, which is the ADNOC transaction the customer complained about. The first bad match overall, `rcp_asymd15r9zgd` at 09:19:23Z, follows the same pattern: attempt 1 on z9j63 took 370 s, and attempt 2 on g09hs started at +300 s and saved a 0.66 match to the wrong transaction.

**Cascade example:** `rcp_g36f8m96d66q`'s duplicate attempt saved `txn_4d4f5c4c19c3` (score 0.60, 2026-12-03T08:30:20Z). That transaction is the correct one for `rcp_h0c2h64tc7kh` (same company), which was matched later to `txn_ad0bc024ccc2` (score 0.64, a wrong one). Across all 233 single-row wrong matches, the transaction that fits the receipt is already held by another receipt, and for 234 of the 258 holding rows the holder's match is itself a wrong one.

**Supporting numbers (data/*.csv):** 0 bad or duplicate matches on 28–30 Nov, then 38, 101, 127, 193 receipts per upload day from 1–4 Dec. Support reports the problem is worst in the Dubai morning and lunch peak. The single wrong matches peak at 08–13 UTC (noon to 5 pm Dubai), when load and OCR contention are highest.

## what you ruled out

- **OCR misreading the receipt:** for all 460 affected receipts, the stored OCR merchant, amount, currency and date fit a real transaction of the same company. OCR read the receipt correctly; the matcher picked another transaction. The 449 `ocr low confidence` warnings do not line up with the bad matches.
- **The scoring algorithm itself:** before the deploy there were 0 bad matches with the same matcher, and the first attempt of each duplicated receipt picks the right transaction with a score around 0.9.
- **Two receipts sharing one transaction:** no transaction has match rows from more than one receipt. The damage is wrong transactions, not shared ones.
- **Open point:** prod saves matches with scores of 0.52–0.59, below the repo's `MIN_SCORE = 0.6`. The live deployment runs `node src/main.js` (`k8s/deployment.yaml`), not `worker/main.js`, so the prod threshold may differ from this repo. This makes cause 1 worse but does not cause it.
