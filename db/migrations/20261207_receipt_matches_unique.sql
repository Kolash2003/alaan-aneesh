-- One match per receipt, one receipt per transaction. Only the DB can stop two workers saving at once.
-- Run ops/data_fix.sql first: the index build fails while the 227 duplicates exist.
-- CONCURRENTLY: no table lock, but not in a transaction. A failed build leaves an INVALID index: drop it, retry.
-- Index names are matched by worker/store.js toMatchConflict(). NO_MATCH has no row, so no partial index needed.

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS receipt_matches_receipt_id_key
  ON receipt_matches (receipt_id);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS receipt_matches_transaction_id_key
  ON receipt_matches (transaction_id);
