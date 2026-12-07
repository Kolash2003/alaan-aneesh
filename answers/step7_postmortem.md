# Postmortem: receipts matched wrongly or never processed

Write it for Alaan engineering, support, and leadership. Keep it blameless: describe what the
system and the process allowed, not who made a mistake. About one page.

**Severity:** Sev 2 · **Service:** receipt-worker · **Status:** cause found, fix ready, not deployed · **Written:** 7 Dec 2026

## Summary

On 1 Dec at 09:00 UTC we released a receipt-worker version that runs OCR inside the worker. The worker ran out of memory, slowed down and kept restarting. Receipts were processed twice and attached to the wrong transaction, large receipts got stuck on "Processing", and database errors showed as "No match found". **513 receipts across 33 customers** were affected over 1–4 Dec. Customers noticed before we did.

## Impact

| What customers see | Receipts | Customers |
|---|---|---|
| Wrong transaction, or two | **460** (227 duplicates, 233 knock-on) | 28 |
| Stuck on "Processing" (DLQ) | **25** | 9 |
| False "No match found" | **28** | 16 |
| **Total** | **513** (3.0% of 17,143 uploads) | **33** |

- **Worst hit:** Wadi Foods (274, auditors arrive 14 Dec), Noor Properties (66), Najm Travel (51).
- **Getting worse each day:** 38, 101, 127, 193 wrong matches per day.
- **Data at risk:** stuck messages expire from the DLQ around **15 Dec**.

## Timeline (UTC)

| Time (UTC) | Event |
|------------|-------|
| 1 Dec 08:59 | `2026.12.01-ocr-v2` rolls out. Pods log `processes=8 cpus=8`. |
| 1 Dec 09:05 | First OOM kill (2Gi). 92 in total. |
| 1 Dec 09:10 | First redelivery of a message that was still being processed. |
| 1 Dec 09:19 | **First wrong match** (`rcp_asymd15r9zgd`). |
| 1 Dec 10:04 | First DB pool error; false "No match found" begins. |
| 1 Dec 23:05 | First receipt in the DLQ (24 pages). |
| 4 Dec 12:42 | Wadi Foods emails support. |
| 4 Dec 14:20 | **Incident opened**, 3 days 5 hours after the first wrong match. No alert fired. |

## Root causes

1. **Too many processes for the memory:** one per host CPU (8), not per container CPU (2). With OCR in-process they didn't fit in 2Gi.
2. **Slow receipts were handed out twice:** processing passed the 5-minute visibility timeout, and the worker never asked for more time.
3. **Saving was not safe to repeat:** the second attempt saved the next-best (wrong) transaction, which took another receipt's transaction, and the damage spread.
4. **Large receipts crashed every pod that tried them,** then went to an unwatched DLQ.
5. **DB errors were treated as "no candidates"** and saved as NO_MATCH without retry.
6. **Nothing alerted:** the only alarm (backlog > 500) couldn't fire, and Terraform had drifted from production.

## What went well

- Structured logs (`receipt_id`, `attempt`, `pod`, `duration_ms`) proved every cause within hours.
- The DLQ kept every stuck message, so none were lost.
- Support's report, grouped by symptom, pointed at three separate failures.

## What went badly

- Customers found it 3+ days in, during month-end close.
- 92 container kills and 28 DLQ messages raised no alert.
- A change in memory use shipped without a load test on multi-page receipts.
- The code allowed silent failure: non-idempotent saves and swallowed DB errors.

## Action items

| Action | Owner | Priority |
|--------|-------|----------|
| Roll back to revision 40 until the fix ships | Expenses on-call | P0 (today) |
| Send support the per-customer list (`ops/data_fix_plan.csv`) | Expenses eng | P0 (today) |
| Deploy the worker fix: one result per receipt, retry DB errors, visibility heartbeat, processes sized to the container | Expenses eng | P0 |
| Correct the data (`ops/data_fix.sql`), then add the unique indexes (`db/migrations/`) | Expenses eng + Support | P0, before 14 Dec |
| Redrive the DLQ after the fix, and confirm nothing stays "Processing" | Expenses on-call | P0, before 15 Dec |
| Infra: 2 processes / 4Gi per pod, 15-min visibility timeout, import live into Terraform | Expenses eng + Platform | P1 |
| Page on redeliveries, DLQ > 0, restarts, oldest message age | Expenses eng | P1 |
| Load-test resource changes in UAT with large receipts; watch restarts for 1 h after deploy | Expenses eng | P1 |
| Split OCR from matching: OCR saves its result and queues a separate matching message | Expenses eng | P1 |
| Move OCR to its own service with its own queue and memory; route large receipts separately; add an `OCR_FAILED` status | Expenses eng + Platform | P2 |
| Scheduled `terraform plan` drift check | Platform | P2 |
| Explain prod saving scores below the 0.6 minimum (`src/main.js` vs `worker/main.js`) | Expenses eng | P2 |
