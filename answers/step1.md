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

wrong_or_duplicate_matches:
never_processed:
customers_affected:
started_at:
how:
