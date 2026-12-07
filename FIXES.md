# Receipts incident: what we fixed and how important each fix is

On 1 Dec a new release made receipt-worker run out of memory. Receipts were matched to the wrong card
transaction, some got stuck on "Processing", and some wrongly showed "No match found".
513 receipts across 33 customers were affected. This page lists every fix and how much it matters.

## What the levels mean

| Level | In plain words |
|---|---|
| 🔴 **Critical** | Without it, customers get wrong data or the service breaks. Must be done before go-live. |
| 🟠 **High** | Without it, things can break in some setups. Do it in the same release. |
| 🟡 **Medium** | Nothing breaks without it, but problems are found late or on-call gets woken up for nothing. |
| 🟢 **Low** | Nice to have. Makes the next mistake easier to catch. |

## Fixes, most important first

| # | Fix | Level | What happens without it | Where |
|---|---|---|---|---|
| 1 | Don't save a second match for a receipt, and don't give one transaction to two receipts | 🔴 Critical | The same receipt gets two matches, and the wrong one spreads to other receipts. This was the main bug. | `worker/consumer.js`, `worker/store.js` |
| 2 | Database rules (unique indexes) for the same thing | 🔴 Critical | Two workers saving at the same moment can still both win. Only the database can stop that. | `db/migrations/20261207_receipt_matches_unique.sql` |
| 3 | Turn the database's "already exists" error into a normal "someone else saved first" | 🔴 Critical | With fix 2 in place, that case looks like a failure, and the receipt ends up stuck. | `worker/store.js` (`toMatchConflict`) |
| 4 | Start 2 worker processes per pod, not 8, with 4Gi of memory | 🔴 Critical | Pods run out of memory and crash. This started the whole incident. | `worker/main.js`, `infra/main.tf` |
| 5 | Keep a receipt reserved while we work on it, and give slow receipts 15 minutes, not 5 | 🔴 Critical | A slow receipt is handed to a second worker while the first is still on it, causing duplicates. | `worker/consumer.js`, `infra/main.tf` |
| 6 | A database error is retried, not saved as "No match found" | 🔴 Critical | Customers see "No match found" for receipts that do have a match (28 receipts). | `worker/consumer.js` |
| 7 | Health check page (`/healthz`) | 🔴 Critical | Kubernetes thinks the worker is dead and restarts it every ~90 seconds. | `worker/main.js` |
| 8 | Fix the existing bad data (plan + SQL) | 🔴 Critical | The 513 receipts stay wrong. **Deadline: before the auditors arrive on 14 Dec.** | `ops/data_fix_plan.py`, `ops/data_fix.sql` |
| 9 | Page on-call when receipts land in the dead-letter queue, or wait too long | 🔴 Critical | Stuck receipts go unnoticed, like the 3 days in this incident. Messages in the DLQ are deleted after 14 days. | `infra/main.tf` |
| 10 | Make Terraform match what really runs in production | 🟠 High | Running Terraform would create a broken second copy of the service in the wrong place. | `infra/main.tf` |
| 11 | Use `command`, not `args`, to start the container | 🟠 High | The pods may not start at all, depending on how the image is built. | `infra/main.tf` |
| 12 | Finish or hand back the current receipt when a pod shuts down | 🟡 Medium | Every deploy delays a few receipts by 15 minutes and pages on-call for nothing. | `worker/main.js`, `worker/consumer.js` |
| 13 | Alerts for redeliveries, restarts, memory and database errors | 🟡 Medium | We hear about the next problem from customers, not from our alerts. | `observability/*-rules.yaml` |
| 14 | Dashboard | 🟢 Low | Harder to see what is happening during an incident. | `dashboards/receipt-worker-dashboard.json` |
| 15 | Automatic checks on every push (tests + Terraform) | 🟢 Low | A broken change can be merged without anyone noticing. | `.github/workflows/checks.yml` |

## The order to roll out (this matters)

1. Deploy the fixed worker (fixes 1, 3 to 7, 11, 12) and the infra (fixes 4, 5, 9, 10).
2. Run `ops/data_fix.sql`. It ends in ROLLBACK, so check the results first, then change it to COMMIT.
3. Only then add the database rules (fix 2). Building them fails while the old duplicates are still there.
4. Send the receipts that need matching again back to the queue, and redrive the dead-letter queue **before about 15 Dec**.

## Not done yet, and why

| Item | Level | Why it's not done here |
|---|---|---|
| Check the production image really contains `worker/main.js` (prod runs `src/main.js`) | 🔴 Critical | Needs access to the production image. If it's missing, the fixes above aren't what ships. |
| Find out why production accepted matches below the 0.6 score limit | 🟠 High | Needs the production code. |
| Move OCR out of the matching worker, into its own service | 🟠 High (long term) | The repo has no OCR code to move. The plan is in the postmortem. |
| A "could not read receipt" status for customers | 🟡 Medium | Needs app and screen changes. |
