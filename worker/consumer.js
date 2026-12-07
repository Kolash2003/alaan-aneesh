'use strict';

const matcher = require('./matcher');
const { getLogger } = require('./log');
const { MatchConflict } = require('./store');

const MATCHED = 'MATCHED';
const NO_MATCH = 'NO_MATCH';
// Finished statuses: never match these again.
const DONE = new Set([MATCHED, NO_MATCH]);
// If another receipt keeps grabbing our transaction, give up after 3 tries and let SQS retry later.
const SAVE_ATTEMPTS = 3;

class Consumer {
  // visibilityTimeout: seconds, must equal the queue's setting (see keepInvisible).
  constructor(store, queue, log, { visibilityTimeout = 300 } = {}) {
    this.store = store;
    this.queue = queue;
    this.log = log || getLogger('receipt-worker');
    this.visibilityTimeout = visibilityTimeout;
    // The message we are working on right now, so release() can hand it back on shutdown.
    this.inFlight = null;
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
      // Redelivery of a finished receipt. Re-matching it is what saved the wrong matches. Just ack.
      this.log.info('receipt already processed', { ...fields, status: receipt.status });
      await this.queue.delete(message.receiptHandle);
      return null;
    }

    this.log.info('processing started', { ...fields, pages: body.pages || 1 });
    // Keep telling SQS "still working" so it doesn't give this message to another worker.
    const stopHeartbeat = this.keepInvisible(message);
    this.inFlight = { message, stopHeartbeat };
    let best;
    let candidates = 0;
    try {
      ({ best, candidates } = await this.matchAndSave(receipt, message));
    } finally {
      stopHeartbeat();
      this.inFlight = null;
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
   * Finds the best transaction and saves it.
   * Returns best = the saved match, null if nothing matched,
   * or undefined if another worker already saved a result for this receipt.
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
          // Another worker saved a result first. It may have crashed before it updated
          // the receipt status, so we copy the status from its saved row and stop.
          const [existing] = await this.store.getMatches(receipt.id);
          if (existing) await this.store.setReceiptStatus(receipt.id, existing.status);
          return { best: undefined, candidates: candidates.length };
        }
        // Another receipt grabbed this transaction just before us. Look again and pick the next one.
        this.log.warn('transaction taken concurrently, re-ranking', { receipt_id: receipt.id, txn_id: best.transactionId, attempt });
        if (attempt >= SAVE_ATTEMPTS) throw err;
        continue;
      }
      await this.store.setReceiptStatus(receipt.id, best ? MATCHED : NO_MATCH);
      return { best, candidates: candidates.length };
    }
  }

  // Don't catch DB errors: returning [] saved 28 false NO_MATCHes. Throw so SQS retries.
  async loadCandidates(receipt) {
    return this.store.findCandidateTransactions(receipt.card_id, receipt.receipt_date);
  }

  // On shutdown: make the in-flight message visible now instead of after the 15 min timeout.
  // Safe because saveMatch is idempotent.
  async release() {
    if (!this.inFlight) return;
    const { message, stopHeartbeat } = this.inFlight;
    stopHeartbeat();
    try {
      await this.queue.changeVisibility(message.receiptHandle, 0);
      this.log.info('message released on shutdown', { receipt_id: JSON.parse(message.body).receipt_id, message_id: message.messageId });
    } catch (err) {
      this.log.warn('could not release message', { message_id: message.messageId, error: err.message });
    }
  }

  // Heartbeat: extend visibility every timeout/3 so a slow receipt isn't redelivered (the duplicates).
  // Returns a stop function.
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
