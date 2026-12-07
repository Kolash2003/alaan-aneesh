"""Plan the clean-up of the receipts hit by the 1 Dec incident. Read-only.

513 receipts to fix before 14 Dec (auditors); redrive the DLQ before ~15 Dec (retention).

Reads the exports in data/ and writes two files next to this script:
  data_fix_plan.csv  one row per affected receipt: customer, problem, what we will do. Support can use it too.
  data_fix.sql       the SQL that does it. It ends in ROLLBACK: check the output, then change it to COMMIT.

It changes nothing itself. Run:  python3 ops/data_fix_plan.py
"""
import csv
import collections
import os
from datetime import date

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, '..', 'data')
START, END = '2026-12-01T00:00', '2026-12-05'  # uploads hit by the incident (same window as step 1)


def load(name, key=None):
    rows = list(csv.DictReader(open(os.path.join(DATA, name))))
    return {r[key]: r for r in rows} if key else rows


def fits(receipt, txn):
    """Same rule as step 1: same company and currency, amount within 0.01, date within 3 days."""
    return (receipt['corporate_id'] == txn['corporate_id'] and receipt['ocr_currency'] == txn['currency']
            and abs(float(receipt['ocr_amount']) - float(txn['amount'])) <= 0.01
            and abs((date.fromisoformat(receipt['ocr_date']) - date.fromisoformat(txn['transaction_at'][:10])).days) <= 3)


def plan():
    receipts = load('receipts.csv', 'receipt_id')
    txns = load('transactions.csv', 'transaction_id')
    matches = load('receipt_matches.csv')

    rows_by_receipt = collections.defaultdict(list)
    for m in matches:
        rows_by_receipt[m['receipt_id']].append(m)
    for rows in rows_by_receipt.values():
        rows.sort(key=lambda m: m['created_at'])
    txns_by_corp = collections.defaultdict(list)
    for t in txns.values():
        txns_by_corp[t['corporate_id']].append(t)

    in_window = lambda r: START <= r['uploaded_at'] < END
    out = {}            # receipt_id -> plan row
    delete_rows = []    # match_ids to delete
    set_txn = {}        # receipt_id -> matched_transaction_id to restore
    rematch = []        # receipt_ids to set back to PROCESSING and send to the queue again

    # 1. Duplicate or wrong matches (460). Keep a correct row if there is one, delete the rest.
    for rid, rows in rows_by_receipt.items():
        r = receipts[rid]
        good = [m for m in rows if fits(r, txns[m['transaction_id']])]
        if not in_window(r) or (len(rows) == 1 and good):
            continue
        problem = 'duplicate' if len(rows) > 1 else 'wrong_match'
        keep = good[0] if good else None
        delete_rows += [m['match_id'] for m in rows if m is not keep]
        if keep:
            if r['matched_transaction_id'] != keep['transaction_id']:
                set_txn[rid] = keep['transaction_id']
            action, txn = 'keep correct match, delete the other row', keep['transaction_id']
        else:
            rematch.append(rid)
            action, txn = 'delete wrong match, match again', ''
        out[rid] = dict(problem=problem, action=action, correct_txn=txn,
                        wrong_txns=' '.join(m['transaction_id'] for m in rows if m is not keep))

    # 2. False "No match found" (28): a database error was saved as NO_MATCH. Match again.
    for rid, r in receipts.items():
        if in_window(r) and r['status'] == 'NO_MATCH' and any(fits(r, t) for t in txns_by_corp[r['corporate_id']]):
            rematch.append(rid)
            out[rid] = dict(problem='false_no_match', action='match again', correct_txn='', wrong_txns='')

    # 3. Stuck on Processing (25): their messages are in the DLQ. No DB change, redrive after the fix is live.
    for rid, r in receipts.items():
        if in_window(r) and r['status'] == 'PROCESSING' and not rows_by_receipt[rid]:
            out[rid] = dict(problem='stuck_processing', action='redrive DLQ after the fix is deployed',
                            correct_txn='', wrong_txns='')

    # For receipts we match again, say which transaction we expect, so it can be checked afterwards.
    deleted = set(delete_rows)
    held = {m['transaction_id'] for m in matches if m['match_id'] not in deleted}
    for rid in sorted(rematch, key=lambda x: receipts[x]['uploaded_at']):
        free = [t['transaction_id'] for t in txns_by_corp[receipts[rid]['corporate_id']]
                if t['transaction_id'] not in held and fits(receipts[rid], t)]
        if free:
            held.add(free[0])
            out[rid]['correct_txn'] = free[0] + ' (expected)'
        else:
            out[rid]['correct_txn'] = 'none free: check by hand'

    # The unique indexes need zero duplicates in the whole table, not only in the window.
    left = [m for m in matches if m['match_id'] not in deleted]
    dup_receipts = [k for k, n in collections.Counter(m['receipt_id'] for m in left).items() if n > 1]
    dup_txns = [k for k, n in collections.Counter(m['transaction_id'] for m in left).items() if n > 1]
    return receipts, out, delete_rows, set_txn, rematch, dup_receipts, dup_txns


def sql_list(values):
    return ',\n  '.join("'%s'" % v for v in values)


def main():
    receipts, out, delete_rows, set_txn, rematch, dup_receipts, dup_txns = plan()

    with open(os.path.join(HERE, 'data_fix_plan.csv'), 'w', newline='') as f:
        w = csv.writer(f)
        w.writerow(['corporate_name', 'corporate_id', 'receipt_id', 'uploaded_at', 'problem', 'action', 'correct_txn', 'wrong_txns'])
        for rid, p in sorted(out.items(), key=lambda kv: (receipts[kv[0]]['corporate_name'], receipts[kv[0]]['uploaded_at'])):
            r = receipts[rid]
            w.writerow([r['corporate_name'], r['corporate_id'], rid, r['uploaded_at'], p['problem'], p['action'], p['correct_txn'], p['wrong_txns']])

    touched = sorted(set(out) - {k for k, p in out.items() if p['problem'] == 'stuck_processing'})
    sql = f"""-- Deadline: before 14 Dec (auditors).
-- Data fix for the 1 Dec receipts incident. Made by ops/data_fix_plan.py from the data/ exports.
-- Run it only after the fixed worker is deployed, and before db/migrations/20261207_receipt_matches_unique.sql.
-- It ends in ROLLBACK. Read the check results at the bottom, then change ROLLBACK to COMMIT and run it again.
-- After COMMIT: send the {len(rematch)} receipts set to PROCESSING back to the queue (same message the upload sends),
-- then compare their new match with correct_txn in data_fix_plan.csv.

BEGIN;

-- Keep a copy of every row we touch, so we can undo it.
CREATE TABLE receipt_matches_backup_20261207 AS
  SELECT * FROM receipt_matches WHERE receipt_id IN (
  {sql_list(touched)});
CREATE TABLE receipts_backup_20261207 AS
  SELECT * FROM receipts WHERE receipt_id IN (
  {sql_list(touched)});

-- 1. Delete the wrong and duplicate match rows ({len(delete_rows)} rows).
DELETE FROM receipt_matches WHERE match_id IN (
  {sql_list(delete_rows)});

-- 2. The app shows the last saved match, which was the wrong one. Point these back at the correct one ({len(set_txn)} receipts).
UPDATE receipts SET matched_transaction_id = v.txn, status = 'MATCHED', updated_at = now()
FROM (VALUES
  {(','+chr(10)+'  ').join(f"('{k}', '{v}')" for k, v in sorted(set_txn.items()))}
) AS v(receipt_id, txn)
WHERE receipts.receipt_id = v.receipt_id;

-- 3. Receipts to match again: wrong matches with no correct row, and false "No match found" ({len(rematch)} receipts).
-- PROCESSING (not NO_MATCH) so the fixed worker doesn't skip them.
UPDATE receipts SET status = 'PROCESSING', matched_transaction_id = NULL, updated_at = now()
WHERE receipt_id IN (
  {sql_list(sorted(rematch))});

-- Checks. Each should return 0 rows, or the unique indexes can't be built.
SELECT receipt_id, count(*) FROM receipt_matches GROUP BY receipt_id HAVING count(*) > 1;
SELECT transaction_id, count(*) FROM receipt_matches GROUP BY transaction_id HAVING count(*) > 1;

ROLLBACK;  -- change to COMMIT once the checks are empty
"""
    with open(os.path.join(HERE, 'data_fix.sql'), 'w') as f:
        f.write(sql)

    counts = collections.Counter(p['problem'] for p in out.values())
    print('receipts', len(out), dict(counts), 'customers', len({receipts[k]['corporate_id'] for k in out}))
    print('rows to delete', len(delete_rows), 'restore correct txn', len(set_txn), 'match again', len(rematch),
          'no free txn', sum(1 for p in out.values() if p['correct_txn'].startswith('none')))
    print('duplicates left after fix: receipts', len(dup_receipts), 'transactions', len(dup_txns))
    print('top customers', collections.Counter(receipts[k]['corporate_name'] for k in out).most_common(3))


if __name__ == '__main__':
    main()
