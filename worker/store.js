'use strict';

/**
 * Store for receipts, card transactions, and receipt matches.
 *
 * Production runs the same queries against Postgres through the db pool. This
 * in-memory version keeps the same tables and the same async interface, and is
 * used by tests and by `node worker/main.js --demo`.
 */

class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreError';
  }
}

/**
 * Thrown by saveMatch when it refuses to save.
 * reason 'receipt': this receipt already has a result.
 * reason 'transaction': this transaction is already matched to another receipt.
 */
class MatchConflict extends StoreError {
  constructor(message, reason) {
    super(message);
    this.name = 'MatchConflict';
    this.reason = reason;
  }
}

// For the Postgres saveMatch (prod worker/db.js): map a unique violation (23505) on the indexes from
// db/migrations/20261207_receipt_matches_unique.sql to MatchConflict. Otherwise it retries into the DLQ.
function toMatchConflict(err) {
  if (err && err.code === '23505') {
    if (err.constraint === 'receipt_matches_receipt_id_key') return new MatchConflict(err.message, 'receipt');
    if (err.constraint === 'receipt_matches_transaction_id_key') return new MatchConflict(err.message, 'transaction');
  }
  return err;
}

const roundTrip = () => new Promise((resolve) => setImmediate(resolve));

function addDays(isoDate, days) {
  const d = new Date(isoDate.slice(0, 10) + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

class Store {
  constructor() {
    this.tables = { receipts: new Map(), transactions: new Map(), receipt_matches: [] };
    this.matchSeq = 0;
  }

  async insertReceipt(r) {
    await roundTrip();
    this.tables.receipts.set(r.id, {
      id: r.id, corporate_id: r.corporate_id, card_id: r.card_id, merchant: r.merchant || null,
      amount: r.amount, currency: r.currency || 'AED', receipt_date: r.receipt_date,
      status: r.status || 'PENDING', uploaded_at: r.uploaded_at || null,
    });
  }

  async getReceipt(receiptId) {
    await roundTrip();
    const r = this.tables.receipts.get(receiptId);
    return r ? { ...r } : null;
  }

  async setReceiptStatus(receiptId, status) {
    await roundTrip();
    const r = this.tables.receipts.get(receiptId);
    if (r) r.status = status;
  }

  async insertTransaction(t) {
    await roundTrip();
    this.tables.transactions.set(t.id, {
      id: t.id, corporate_id: t.corporate_id, card_id: t.card_id, merchant: t.merchant || null,
      amount: t.amount, currency: t.currency || 'AED', txn_date: t.txn_date,
    });
  }

  async findCandidateTransactions(cardId, receiptDate, windowDays = 3) {
    await roundTrip();
    const lo = addDays(receiptDate, -windowDays);
    const hi = addDays(receiptDate, windowDays);
    return [...this.tables.transactions.values()]
      .filter((t) => t.card_id === cardId && t.txn_date.slice(0, 10) >= lo && t.txn_date.slice(0, 10) <= hi)
      .sort((a, b) => (a.txn_date + a.id).localeCompare(b.txn_date + b.id))
      .map((t) => ({ ...t }));
  }

  async matchedTransactionIds(transactionIds) {
    await roundTrip();
    const ids = new Set(transactionIds);
    const out = new Set();
    for (const m of this.tables.receipt_matches) {
      if (m.status === 'MATCHED' && ids.has(m.transaction_id)) out.add(m.transaction_id);
    }
    return out;
  }

  // Check and insert in one step: one result per receipt, one receipt per MATCHED transaction.
  // Postgres enforces the same with unique indexes (see toMatchConflict).
  async saveMatch(receiptId, transactionId, status, { score = null, messageId = null, now = new Date() } = {}) {
    await roundTrip();
    const rows = this.tables.receipt_matches;
    if (rows.some((m) => m.receipt_id === receiptId)) {
      throw new MatchConflict(`receipt ${receiptId} already has a result`, 'receipt');
    }
    if (transactionId && rows.some((m) => m.status === 'MATCHED' && m.transaction_id === transactionId)) {
      throw new MatchConflict(`transaction ${transactionId} is already matched`, 'transaction');
    }
    const row = {
      id: ++this.matchSeq, receipt_id: receiptId, transaction_id: transactionId, status, score,
      message_id: messageId, matched_at: now.toISOString(),
    };
    this.tables.receipt_matches.push(row);
    return row.id;
  }

  async getMatches(receiptId) {
    await roundTrip();
    return this.tables.receipt_matches.filter((m) => m.receipt_id === receiptId).map((m) => ({ ...m }));
  }
}

module.exports = { Store, StoreError, MatchConflict, toMatchConflict };
