# Step 2: Why are receipts matched to the wrong transaction?

Fill in each section. Keep the headings.

## cause

ocr-v2 (1 Dec 08:59Z) moved OCR into the worker. `workerCount()` uses the host's 8 CPUs, not the pod's 2-CPU limit, so each pod runs 8 OCR processes in 2Gi. Processing slowed from 13 s to 67 s median (329 s p99), past the 300 s visibility timeout, and the worker never extends visibility. So SQS redelivers the message while attempt 1 is still running:

1. **Duplicates (227 receipts):** attempt 1 saves the right match. Attempt 2 then sees that transaction as taken and saves the next-best, wrong one. `saveMatch` always inserts, and `receipts.matched_transaction_id` keeps the last write, so the app shows the wrong match.
2. **Cascade (233 receipts):** each wrong match takes another receipt's transaction, so that receipt also gets a wrong one. This is why bad matches grow each day: 38, 101, 127, 193.

## evidence

- **8 processes per pod:** `{service_name="receipt-worker",deployment_environment="prod"} |= "worker starting"` → `version=2026.12.01-ocr-v2 processes=8 cpus=8` on all 3 pods. 92 OOMKilled events in `k8s/kubectl_events.json`.
- **Slower than the timeout:** `quantile_over_time(…, {…} |= "match saved" | logfmt | unwrap duration_ms [4d])`: p50/p99 13 s/24 s before → 67 s/329 s after. 217 saves took over 300 s.
- **Redeliveries:** `sum by (attempt) (count_over_time({…} |= "message received" | logfmt [4d]))` → attempt 1: 17126, 2: 570, 3: 103. Zero attempt ≥ 2 before the deploy.
- **Example `rcp_0fssv9vwb69v`** (the customer email):
  ```text
  09:21:21 14fsk message received attempt=1
  09:26:21 z9j63 message received attempt=2   <- +300 s, attempt 1 still running
  09:27:03 14fsk match saved txn_388d26e1fd5c score=0.92 duration_ms=342410   (AMAZON.AE 574.96, right)
  09:27:44 z9j63 match saved txn_93504c26fafd score=0.52                      (ADNOC 270.05, wrong)
  ```
  `receipts.csv` shows the later, wrong one.
- **Cascade example:** `rcp_g36f8m96d66q`'s duplicate took `txn_4d4f5c4c19c3`, which belongs to `rcp_h0c2h64tc7kh`; that receipt then got the wrong `txn_ad0bc024ccc2`. For all 233, the right transaction is held by another receipt (234 of 258 holders are themselves wrong).

## what you ruled out

- **OCR misreads:** for all 460, the stored OCR values fit a real transaction of the same company.
- **The matcher:** 0 bad matches before the deploy; attempt 1 picks the right transaction (~0.9).
- **Shared transactions:** no transaction is matched to two receipts.
- **Open:** prod saves scores of 0.52–0.59, below the repo's `MIN_SCORE = 0.6`. Prod runs `src/main.js`, not `worker/main.js`, so its threshold may differ. This makes the duplicates worse but doesn't cause them.
