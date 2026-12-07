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
how: Python over data/receipts.csv, receipt_matches.csv and transactions.csv, restricted to receipts uploaded 2026-12-01T00:00Z to 2026-12-04T23:59Z. A receipt counts as wrong or duplicate if it has more than one row in receipt_matches (227 receipts) or any match row whose transaction disagrees with the receipt's OCR amount, currency, company or date (±3 days) (459 receipts); the union is 460, and all 460 have a correctly fitting transaction available for the same company. Never processed means status PROCESSING with no match row (25), which fits the 28 messages in the receipt-processing DLQ (aws/sqs_queue_attributes.json). customers_affected is the distinct corporate_id across both sets (28 with wrong or duplicate matches, 9 with stuck receipts, 31 in all); started_at is the earliest created_at of a bad or second match row (rcp_asymd15r9zgd at 09:19:23Z), about 20 minutes after the ocr-v2 rollout began at 08:59:58Z (k8s/kubectl_events.json), while 28 to 30 November show zero bad or duplicate matches.
