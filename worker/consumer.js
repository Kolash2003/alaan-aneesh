'use strict';

const matcher = require('./matcher');
const { getLogger } = require('./log');

const MATCHED = 'MATCHED';
const NO_MATCH = 'NO_MATCH';

class Consumer {
  constructor(store, queue, log) {
    this.store = store;
    this.queue = queue;
    this.log = log || getLogger('receipt-worker');
  }

  async handle(message) {
    const started = Date.now();
    const body = JSON.parse(message.body);
    const receiptId = body.receipt_id;
    const fields = { receipt_id: receiptId, message_id: message.messageId, attempt: message.receiveCount };
    this.log.info('message received', { ...fields, corporate_id: body.corporate_id });
    this.log.info('processing started', { ...fields, pages: body.pages || 1 });

    const receipt = await this.store.getReceipt(receiptId);
    if (!receipt) {
      this.log.warn('receipt not found', fields);
      await this.queue.delete(message.receiptHandle);
      return null;
    }

    const candidates = await this.loadCandidates(receipt);
    const taken = await this.store.matchedTransactionIds(candidates.map((t) => t.id));
    const best = matcher.bestMatch(receipt, candidates, taken);

    if (!best) {
      await this.store.saveMatch(receiptId, null, NO_MATCH, { messageId: message.messageId });
      await this.store.setReceiptStatus(receiptId, NO_MATCH);
      this.log.info('no match found', {
        receipt_id: receiptId, candidates: candidates.length, attempt: message.receiveCount, duration_ms: Date.now() - started,
      });
    } else {
      await this.store.saveMatch(receiptId, best.transactionId, MATCHED, { score: best.score, messageId: message.messageId });
      await this.store.setReceiptStatus(receiptId, MATCHED);
      this.log.info('match saved', {
        receipt_id: receiptId, txn_id: best.transactionId, score: best.score.toFixed(2),
        attempt: message.receiveCount, duration_ms: Date.now() - started,
      });
    }

    await this.queue.delete(message.receiptHandle);
    this.log.info('message acked', fields);
    return best;
  }

  async loadCandidates(receipt) {
    try {
      return await this.store.findCandidateTransactions(receipt.card_id, receipt.receipt_date);
    } catch {
      return [];
    }
  }
}

module.exports = { Consumer, MATCHED, NO_MATCH };
