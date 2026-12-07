# Postmortem: receipts matched wrongly or never processed

Write it for Alaan engineering, support, and leadership. Keep it blameless: describe what the
system and the process allowed, not who made a mistake. About one page.

**Severity:** Sev 2 · **Service:** receipt-worker · **Status:** cause found, fix ready and not yet deployed · **Written:** 7 Dec 2026

## Summary

At 09:00 UTC on Tuesday 1 December we released a new version of receipt-worker that reads receipts (OCR) inside the worker instead of through a vendor API. The worker ran out of memory, slowed down and kept restarting. As a result, receipts were processed twice and attached to the wrong card transaction, large receipts were stuck on "Processing", and some database errors showed as "No match found". It lasted at least 3.5 days, until Friday 4 December, and affected **513 receipts across 33 customers**. Customers noticed before we did.

## Impact

Receipts uploaded 1–4 Dec (17,143 in total):

| What customers see | Receipts | Customers |
|---|---|---|
| Receipt on the wrong transaction, or on two | **460** (227 matched twice, 233 knock-on wrong matches) | 28 |
| Stuck on "Processing" (in the dead-letter queue) | **25** | 9 |
| "No match found" although the transaction exists | **28** | 16 |
| **Any of the above** | **513** (3.0% of uploads) | **33** |

- **Worst-hit customers:** Wadi Foods (274 receipts, auditors arriving 14 Dec), Noor Properties (66), Najm Travel (51).
- **Getting worse each day:** wrong matches per day were 38, 101, 127, 193, because each wrong match takes the transaction of another receipt.
- **Effect on customers:** finance teams checked receipts by hand during month-end close, and support told customers to unlink and re-attach receipts manually.
- **Data at risk:** the stuck receipts expire from the queue around **15 Dec** if they are not replayed.

## Timeline (UTC)

| Time (UTC) | Event |
|------------|-------|
| 1 Dec 08:59–09:02 | `2026.12.01-ocr-v2` rolls out (OCR moves into the worker). Each new pod logs `processes=8 cpus=8`. |
| 1 Dec 09:05 | First out-of-memory kill of a worker container (2Gi limit). 92 more follow over the incident. |
| 1 Dec 09:10 | First receipt handed to a second worker while the first is still processing it. |
| 1 Dec 09:19 | **First wrong match saved** (`rcp_asymd15r9zgd`). |
| 1 Dec 10:04 | First database connection pool error. False "No match found" results begin. |
| 1 Dec 23:05 | First receipt (24 pages) moved to the dead-letter queue after crashing 3 pods. |
| 2–4 Dec | Wrong matches grow every day, the dead-letter queue reaches 28, and support tickets build up. No alert fires. |
| 4 Dec 12:42 | Wadi Foods emails support: wrong, duplicate and stuck receipts. |
| 4 Dec 14:05 | Support summarises the tickets to engineering on-call. |
| 4 Dec 14:20 | **Incident opened (Sev 2).** Detected by customers, 3 days 5 hours after the first wrong match. |
| 5–7 Dec | Causes proven from logs and data. Worker fix, infrastructure fix and alerts prepared (this review). |

## Root causes

1. **Too many processes for the memory.** The worker starts one process per CPU *of the machine* (8), not of its container (2). With the vendor API this was harmless. With OCR running inside each process, 8 copies didn't fit in 2Gi, so containers were killed and the rest slowed down: median processing went from 13 s to 67 s, and the slowest 1% took 5.5 minutes.
2. **Slow receipts were handed out twice.** The queue gives a message to another worker if it isn't finished within 5 minutes, and the worker never asked for more time. Two workers then processed the same receipt.
3. **Saving a match was not safe to repeat.** The second worker saw the receipt's own correct transaction as "taken", saved the next-best wrong one, and the app shows the latest. Each wrong match took another receipt's transaction, and the damage spread.
4. **Large receipts crashed every worker that tried them.** After 3 tries they went to the dead-letter queue, which nothing watches.
5. **Database errors were treated as "no candidates".** The receipt was saved as "No match found" and never retried.
6. **Nothing told us.** The only alarm watched queue backlog over 500. The queue never had more than 13 messages waiting, because it was being drained into the dead-letter queue. No alarm watched the dead-letter queue, restarts, or retries. Terraform no longer matched production, which also made a quick infrastructure fix risky.

Causes 1 and 2 started the incident; 3, 4 and 5 turned slowness into wrong data; 6 let it run for days.

## What went well

- **The worker's logs made the causes provable in hours:** they carry `receipt_id`, `attempt`, `pod` and `duration_ms`. Prometheus and CloudWatch data were kept.
- **No receipt was lost:** the dead-letter queue kept every stuck message, and they can still be replayed.
- **Support's report:** grouped by symptom, with example receipts, it pointed straight at three different failures.
- **The rollout itself was clean:** zero downtime, and the previous version is still available to roll back to.

## What went badly

- **Customers found the problem, 3+ days in,** during month-end close.
- **92 container kills and 28 dead-lettered receipts raised no alert.**
- **The release changed how much memory and CPU the worker needs,** but wasn't load-tested with realistic multi-page receipts or watched after deploy.
- **The code allowed silent failure:** non-repeatable saves, swallowed database errors, and no safe status for failed receipts.
- **Terraform had drifted from production:** namespace, image account, environment variables and missing secrets.

## Long-term fix: take OCR out of the matching worker

The step 4 and 5 fixes make the current design safe, but they don't fix the design itself.
Right now one process does two very different jobs, one after the other, for the same message:

- **OCR:** reads the receipt image. It is slow, uses a lot of memory and can crash on a big file.
- **Check and save:** finds the right card transaction and saves the match. It is fast and small,
  but it must never run twice at the same time.

Because they share one process and one message, every OCR problem became a matching problem. When OCR was slow, the message
timed out and a second worker matched the same receipt. When OCR ran out of memory, the crash also killed the 7 other receipts
being matched in that pod.

**Stage 1: split them inside the worker (small change).**
1. OCR reads the receipt, saves the result (amount, date, merchant, currency) on the receipt, keyed by `attachment_id`, and
   sets the status to `OCR_DONE`.
2. It then sends a new message to a separate `receipt-matching` queue.
3. The matcher only reads the saved values. It does no OCR, so it finishes in seconds with little memory, and its short
   visibility timeout is never at risk.
4. A retry of one step doesn't redo the other. A matching retry doesn't run OCR again, and an OCR retry reuses the saved result.

**Stage 2: move OCR into its own service.**
1. Run a separate `receipt-ocr` deployment with its own queue, DLQ, memory limit and alarms. Size it for one receipt per
   process, and scale it on queue depth.
2. Send big receipts (more than 4 pages) to their own queue and pods with more memory, or OCR them one page at a time.
   In the incident, 20 of the 25 stuck receipts had more than 4 pages.
3. When OCR gives up on a receipt, mark it `OCR_FAILED` and show the customer "We couldn't read this receipt, please re-upload
   or enter the details". Today that receipt stays on "Processing" forever.
4. The matcher stays a small, boring service, and a bad file can no longer touch it.

**What it costs:** one more service and queue to run and watch, and a few extra seconds per receipt for the second hop.
Saving the OCR result must also be safe to repeat (keyed by `attachment_id`). Going back to the old vendor OCR API is the
quick version of stage 2, if the reason for moving OCR in-house allows it.

## Action items

| Action | Owner | Priority |
|--------|-------|----------|
| Roll back to the previous version (revision 40) until the fix is deployed; stop the bleeding now | Expenses on-call | P0 (today) |
| Send support the per-customer list of the 513 affected receipts | Expenses engineering | P0 (today) |
| Deploy the worker fix: one result per receipt, retry instead of NO_MATCH, keep slow messages invisible, size processes to the container (+ regression tests) | Expenses engineering | P0 |
| Add database constraints: one match per receipt, one receipt per matched transaction | Expenses engineering | P0 |
| Correct the data: keep the right match for the 227 duplicates, re-match the 233 knock-on and 28 false NO_MATCH receipts, with support checking the largest customers (Wadi Foods first) | Expenses engineering + Support | P0, before 14 Dec |
| Replay the 28 dead-lettered messages after the fix is live, and confirm none stay "Processing" | Expenses on-call | P0, before 15 Dec expiry |
| Apply the infra fix: 2 processes / 4Gi per pod, 15-min visibility timeout, import live deployment into Terraform | Expenses engineering + Platform | P1 |
| Page on: retries (attempt ≥ 2), dead-letter queue not empty, container restarts, oldest message age | Expenses engineering | P1 |
| Pre-release check for changes to resource use: load test in UAT with large multi-page receipts; watch restarts and retries for 1 h after deploy | Expenses engineering | P1 |
| Detect Terraform drift in CI (`terraform plan` on a schedule) | Platform | P2 |
| Split OCR from matching: OCR saves its result and sends a message to a separate matching queue (stage 1 above) | Expenses engineering | P1 |
| Move OCR into its own service with its own queue, memory and alarms; send big receipts to a separate queue; mark failed receipts `OCR_FAILED` (stage 2 above) | Expenses engineering + Platform | P2 |
| Explain why production saved matches below the 0.6 minimum score (`src/main.js` in prod vs `worker/main.js` in the repo) | Expenses engineering | P2 |
