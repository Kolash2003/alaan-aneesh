'use strict';

const matcher = require('./matcher');
const { getLogger } = require('./log');
const { MatchConflict } = require('./store');

const MATCHED = 'MATCHED';
const NO_MATCH = 'NO_MATCH';
const DONE = new Set([MATCHED, NO_MATCH]);
const SAVE_ATTEMPTS = 3;

class Consumer {
  /**
   * @param {object} [options]
   * @param {number} [options.visibilityTimeout=300] seconds; must match the queue's VisibilityTimeout.
   *   While a message is being handled its visibility is extended every third of this.
   */
  constructor(store, queue, log, { visibilityTimeout = 300 } = {}) {
    this.store = store;
    this.queue = queue;
    this.log = log || getLogger('receipt-worker');
    this.visibilityTimeout = visibilityTimeout;
  }

  async handle(message) {
    const started = Date.now();
    const body = JSON.parse(message.body);
    const receiptId = body.receipt_id;
    const fields = { receipt_id: receiptId, message_id: message.messageId, attempt: message.receiveCount };
    this.log.info('message received', { ...fields, corporate_id: body.corporate_id });

    const receipt = await this.store.getReceipt(receiptId);
    if (!receipt) {
      this.log.warn('receipt not found', fields);
      await this.queue.delete(message.receiptHandle);
      return null;
    }
    if (DONE.has(receipt.status)) {
      // Redelivered after another attempt finished: matching again would pick a wrong transaction.
      this.log.info('receipt already processed', { ...fields, status: receipt.status });
      await this.queue.delete(message.receiptHandle);
      return null;
    }

    this.log.info('processing started', { ...fields, pages: body.pages || 1 });
    const stopHeartbeat = this.keepInvisible(message);
    let best;
    let candidates = 0;
    try {
      ({ best, candidates } = await this.matchAndSave(receipt, message));
    } finally {
      stopHeartbeat();
    }

    if (best === undefined) {
      this.log.info('receipt already processed', fields);
    } else if (!best) {
      this.log.info('no match found', { ...fields, candidates, duration_ms: Date.now() - started });
    } else {
      this.log.info('match saved', {
        ...fields, txn_id: best.transactionId, score: best.score.toFixed(2), duration_ms: Date.now() - started,
      });
    }
    await this.queue.delete(message.receiptHandle);
    this.log.info('message acked', fields);
    return best || null;
  }

  /**
   * best is the saved match, null for NO_MATCH, or undefined if another attempt already saved a result.
   */
  async matchAndSave(receipt, message) {
    for (let attempt = 1; ; attempt++) {
      const candidates = await this.loadCandidates(receipt);
      const taken = await this.store.matchedTransactionIds(candidates.map((t) => t.id));
      const best = matcher.bestMatch(receipt, candidates, taken);
      try {
        if (best) {
          await this.store.saveMatch(receipt.id, best.transactionId, MATCHED, { score: best.score, messageId: message.messageId });
        } else {
          await this.store.saveMatch(receipt.id, null, NO_MATCH, { messageId: message.messageId });
        }
      } catch (err) {
        if (!(err instanceof MatchConflict)) throw err;
        if (err.reason === 'receipt') {
          // Another attempt saved first; make sure the status reflects it (it may have died before setting it).
          const [existing] = await this.store.getMatches(receipt.id);
          if (existing) await this.store.setReceiptStatus(receipt.id, existing.status);
          return { best: undefined, candidates: candidates.length };
        }
        // Another receipt took this transaction between our read and our write: rank again.
        this.log.warn('transaction taken concurrently, re-ranking', { receipt_id: receipt.id, txn_id: best.transactionId, attempt });
        if (attempt >= SAVE_ATTEMPTS) throw err;
        continue;
      }
      await this.store.setReceiptStatus(receipt.id, best ? MATCHED : NO_MATCH);
      return { best, candidates: candidates.length };
    }
  }

  /** No try/catch: a DB error must fail the message so SQS retries it, never turn into NO_MATCH. */
  async loadCandidates(receipt) {
    return this.store.findCandidateTransactions(receipt.card_id, receipt.receipt_date);
  }

  /** Extends the message's visibility while it is being handled, so SQS doesn't hand it to another worker. */
  keepInvisible(message) {
    if (!this.visibilityTimeout || typeof this.queue.changeVisibility !== 'function') return () => {};
    const timer = setInterval(() => {
      this.queue.changeVisibility(message.receiptHandle, this.visibilityTimeout).catch((err) => {
        this.log.warn('visibility extension failed', { message_id: message.messageId, error: err.message });
      });
    }, (this.visibilityTimeout * 1000) / 3);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}

module.exports = { Consumer, MATCHED, NO_MATCH };
