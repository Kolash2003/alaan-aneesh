'use strict';

// Regression tests for the 2026-12-01 receipts incident. Each one fails on the pre-fix code.

const test = require('node:test');
const assert = require('node:assert');

const { makeEnv, body } = require('./helpers');
const { Consumer } = require('../worker/consumer');
const { workerCount, startHealthServer } = require('../worker/main');
const { MatchConflict, toMatchConflict } = require('../worker/store');

async function redeliver(queue, clock) {
  clock.advance(301); // visibility timeout passes while attempt 1 is still busy
  const [again] = await queue.receive();
  return again;
}

test('a redelivered message does not add a second, wrong match (rcp_0fssv9vwb69v)', async () => {
  const { store, queue, clock } = await makeEnv();
  queue.send(body('rcp_001'));
  const [first] = await queue.receive();
  const again = await redeliver(queue, clock);
  await new Consumer(store, queue).handle(first);
  await new Consumer(store, queue).handle(again);
  const matches = await store.getMatches('rcp_001');
  assert.deepStrictEqual(matches.map((m) => m.transaction_id), ['txn_a1']);
  assert.strictEqual(queue.pending(), 0);
});

test('two copies of one message processed at the same time save one match', async () => {
  const { store, queue, clock } = await makeEnv();
  queue.send(body('rcp_001'));
  const [first] = await queue.receive();
  const again = await redeliver(queue, clock);
  await Promise.all([new Consumer(store, queue).handle(first), new Consumer(store, queue).handle(again)]);
  const matches = await store.getMatches('rcp_001');
  assert.deepStrictEqual(matches.map((m) => m.transaction_id), ['txn_a1']);
});

test('two receipts racing for one transaction never share it', async () => {
  const { store, queue } = await makeEnv();
  await store.insertReceipt({ id: 'rcp_003', corporate_id: 'corp_falcon', card_id: 'card_4417', merchant: 'Careem Food', amount: 84.5, receipt_date: '2026-12-02' });
  queue.send(body('rcp_001'));
  queue.send(body('rcp_003'));
  const messages = await queue.receive(2);
  await Promise.all(messages.map((m) => new Consumer(store, queue).handle(m)));
  const txns = [...await store.getMatches('rcp_001'), ...await store.getMatches('rcp_003')]
    .filter((m) => m.status === 'MATCHED').map((m) => m.transaction_id);
  assert.strictEqual(new Set(txns).size, txns.length, 'transaction matched twice: ' + txns);
});

test('a database error is retried, not saved as NO_MATCH (rcp_a4061reyqh2j)', async () => {
  const { store, queue } = await makeEnv();
  store.findCandidateTransactions = async () => { throw new Error('Connection terminated unexpectedly'); };
  queue.send(body('rcp_001'));
  const [message] = await queue.receive();
  await assert.rejects(new Consumer(store, queue).handle(message));
  assert.strictEqual((await store.getReceipt('rcp_001')).status, 'PENDING');
  assert.deepStrictEqual(await store.getMatches('rcp_001'), []);
  assert.strictEqual(queue.pending(), 1, 'message must stay on the queue for a retry');
});

test('a slow message keeps extending its visibility timeout', async () => {
  const { store, queue } = await makeEnv();
  const extended = [];
  queue.changeVisibility = async (handle, seconds) => { extended.push(seconds); };
  const slow = store.findCandidateTransactions.bind(store);
  store.findCandidateTransactions = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return slow(...args);
  };
  queue.send(body('rcp_001'));
  const [message] = await queue.receive();
  await new Consumer(store, queue, undefined, { visibilityTimeout: 0.03 }).handle(message);
  assert.ok(extended.length >= 2, 'visibility extended ' + extended.length + ' times');
  assert.ok(extended.every((s) => s === 0.03));
});

test('workerCount follows the container CPU limit, not the host', () => {
  assert.strictEqual(workerCount({ env: {}, cpuMax: '200000 100000' }), 2); // k8s limits.cpu: "2"
  assert.strictEqual(workerCount({ env: {}, cpuMax: '50000 100000' }), 1);
  assert.strictEqual(workerCount({ env: { WORKER_PROCESSES: '3' }, cpuMax: '200000 100000' }), 3);
});

test('on shutdown, the receipt being processed goes straight back to the queue', async () => {
  const { store, queue } = await makeEnv();
  let finish;
  const real = store.findCandidateTransactions.bind(store);
  store.findCandidateTransactions = async (...args) => {
    await new Promise((resolve) => { finish = resolve; });
    return real(...args);
  };
  queue.send(body('rcp_001'));
  const [message] = await queue.receive();
  const consumer = new Consumer(store, queue);
  const running = consumer.handle(message);
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(queue.visible(), 0);
  await consumer.release();
  assert.strictEqual(queue.visible(), 1, 'another worker can pick it up now, not in 15 minutes');
  finish();
  await running;
});

test('a Postgres unique-index error becomes a MatchConflict', () => {
  const pgError = (constraint) => Object.assign(new Error('duplicate key'), { code: '23505', constraint });
  assert.strictEqual(toMatchConflict(pgError('receipt_matches_receipt_id_key')).reason, 'receipt');
  assert.strictEqual(toMatchConflict(pgError('receipt_matches_transaction_id_key')).reason, 'transaction');
  assert.ok(toMatchConflict(pgError('receipt_matches_transaction_id_key')) instanceof MatchConflict);
  const other = new Error('connection lost');
  assert.strictEqual(toMatchConflict(other), other, 'other errors pass through and are retried');
});

test('the liveness probe path /healthz is served', async () => {
  const server = startHealthServer(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.notStrictEqual((await fetch(url + '/healthz')).status, 404);
    assert.strictEqual((await fetch(url + '/other')).status, 404);
  } finally {
    server.close();
  }
});
