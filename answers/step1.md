# Step 1: Triage. How bad is it?

Fill in each line after the colon. Keep the keys as they are. Count prod only for
receipts uploaded from 2026-12-01T00:00Z to 2026-12-04T23:59Z.

- `wrong_or_duplicate_matches`: how many receipts are matched to a wrong transaction, or to more
  than one transaction.
- `never_processed`: how many receipts were never processed at all.
- `customers_affected`: how many Alaan customers (companies) have at least one receipt in either
  group.
- `started_at`: when the first wrong or duplicate match was saved, in UTC
  (`2026-12-01T00:00Z` format).
- `how`: the queries you ran (LogQL, PromQL, or code over the CSV files) and the files you used,
  in two to four sentences.

wrong_or_duplicate_matches: 460
never_processed: 25
customers_affected: 31
started_at: 2026-12-01T09:19Z
how: Python over data/receipts.csv, receipt_matches.csv and transactions.csv for receipts uploaded 1–4 Dec. Wrong or duplicate = more than one match row (227) or a matched transaction whose amount, currency, company or date (±3 days) doesn't fit the receipt (459); union 460. Never processed = status PROCESSING with no match row (25, matching the 28 DLQ messages in aws/sqs_queue_attributes.json); customers = distinct corporate_id across both (28 + 9 = 31). started_at = earliest bad or second match row (rcp_asymd15r9zgd, 09:19:23Z), 20 min after the ocr-v2 rollout (k8s/kubectl_events.json); 28–30 Nov have zero.
