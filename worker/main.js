'use strict';

/**
 * receipt-worker entry point.
 *
 *   node worker/main.js            consume the SQS queue named by QUEUE_URL
 *   node worker/main.js --demo     short local run on an in-memory queue
 */

const cluster = require('node:cluster');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');

const { getLogger } = require('./log');
const { Consumer } = require('./consumer');
const { InMemoryQueue, SqsQueue } = require('./queue');
const { Store } = require('./store');

const log = getLogger('receipt-worker', { pod: process.env.HOSTNAME || os.hostname() });

function version() {
  try {
    return process.env.APP_VERSION || require('../package.json').version;
  } catch {
    return 'dev';
  }
}

function cpuCount() {
  return os.availableParallelism?.() ?? os.cpus().length;
}

/**
 * Reads the container's CPU limit. For a limit of 2 CPUs the file says "200000 100000".
 * Returns null when we're not in a container.
 */
function readCpuMax() {
  try {
    return fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8');
  } catch {
    return null;
  }
}

// WORKER_PROCESSES > container CPU limit > host CPUs.
// The old code used host CPUs (8) instead of the pod limit (2): 8 OCR processes in 2Gi, OOM-killed.
function workerCount({ env = process.env, cpuMax = readCpuMax() } = {}) {
  const configured = Number.parseInt(env.WORKER_PROCESSES, 10);
  if (configured > 0) return configured;
  const host = cpuCount();
  const [quota, period] = String(cpuMax || '').trim().split(/\s+/).map(Number);
  if (quota > 0 && period > 0) return Math.max(1, Math.min(host, Math.floor(quota / period)));
  return host;
}

function sqsQueue() {
  // @aws-sdk/client-sqs and ./db are provided by the production image.
  const sqs = require('@aws-sdk/client-sqs');
  const client = new sqs.SQSClient({ region: process.env.AWS_REGION || 'me-central-1' });
  // The live deployment sets SQS_QUEUE_URL, not QUEUE_URL, so accept both.
  return new SqsQueue(client, sqs, process.env.QUEUE_URL || process.env.SQS_QUEUE_URL);
}

// Kubernetes waits terminationGracePeriodSeconds (120 in infra/main.tf) before killing the pod.
// We give the current receipt this long to finish, then hand it back to the queue and exit.
const SHUTDOWN_TIMEOUT_MS = 100 * 1000;

// The deployment's liveness probe hits /healthz on 9102. Without it every pod restarts after ~90s.
function startHealthServer(port = Number(process.env.METRICS_PORT) || 9102) {
  const server = http.createServer((req, res) => {
    const alive = Object.keys(cluster.workers || {}).length > 0;
    if (req.url === '/healthz') {
      res.writeHead(alive ? 200 : 503).end(alive ? 'ok' : 'no workers');
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(port);
  return server;
}

async function workerLoop(workerId) {
  const wlog = log.child({ proc: workerId });
  const { PgStore } = require('./db');
  const store = new PgStore(process.env.DATABASE_URL);
  const queue = sqsQueue();
  // Must be the same as the queue's visibility timeout (set in infra/main.tf).
  const consumer = new Consumer(store, queue, wlog, {
    visibilityTimeout: Number(process.env.VISIBILITY_TIMEOUT_SECONDS) || 300,
  });
  wlog.info('connected to queue', { queue_url: process.env.QUEUE_URL || process.env.SQS_QUEUE_URL });

  // SIGTERM: stop receiving, finish the current receipt, or release it at the deadline.
  // Otherwise every deploy turns in-flight receipts into 15-minute-late redeliveries.
  let stopping = false;
  process.on('SIGTERM', () => {
    stopping = true;
    wlog.info('shutting down', {});
    setTimeout(async () => {
      await consumer.release();
      process.exit(0);
    }, SHUTDOWN_TIMEOUT_MS).unref();
  });

  while (!stopping) {
    for (const message of await queue.receive(1)) {
      try {
        await consumer.handle(message);
      } catch (err) {
        wlog.error('message failed', { message_id: message.messageId, attempt: message.receiveCount }, err);
      }
    }
  }
  process.exit(0);
}

function run() {
  if (cluster.isPrimary) {
    const processes = workerCount();
    log.info('worker starting', { version: version(), processes, cpus: cpuCount() });
    for (let i = 0; i < processes; i++) cluster.fork({ WORKER_ID: String(i) });
    startHealthServer();

    // Kubernetes only signals this (main) process, so pass SIGTERM on to the workers
    // and don't start new ones while we are shutting down.
    let stopping = false;
    process.on('SIGTERM', () => {
      stopping = true;
      for (const w of Object.values(cluster.workers)) w.process.kill('SIGTERM');
    });
    cluster.on('exit', (worker, code, signal) => {
      log.warn('worker exited', { pid: worker.process.pid, code, signal });
      if (!stopping) cluster.fork({ WORKER_ID: 'respawn' });
      else if (Object.keys(cluster.workers).length === 0) process.exit(0);
    });
  } else {
    workerLoop(process.env.WORKER_ID).catch((err) => {
      log.error('worker crashed', {}, err);
      process.exit(1);
    });
  }
}

// --- local demo -------------------------------------------------------------

const DEMO_TRANSACTIONS = [
  ['txn_9f21a0', 'card_4417', 'CAREEM FOOD DUBAI', 84.5, '2026-12-02'],
  ['txn_9f21a1', 'card_4417', 'CAREEM RIDE', 84.5, '2026-12-03'],
  ['txn_9f21a2', 'card_4417', 'ENOC 1043 AL QUOZ', 210.0, '2026-12-02'],
  ['txn_9f21a3', 'card_5203', 'AMAZON.AE', 349.0, '2026-12-01'],
  ['txn_9f21a4', 'card_5203', 'NOON.COM', 129.99, '2026-12-02'],
  ['txn_9f21a5', 'card_6610', 'EMIRATES 1762339120', 2875.0, '2026-12-01'],
  ['txn_9f21a6', 'card_6610', 'MARRIOTT DOWNTOWN DUBAI', 1260.0, '2026-12-03'],
];

const DEMO_RECEIPTS = [
  ['rcp_7c1e01', 'card_4417', 'Careem Food', 84.5, '2026-12-02'],
  ['rcp_7c1e02', 'card_4417', 'ENOC Al Quoz', 210.0, '2026-12-02'],
  ['rcp_7c1e03', 'card_5203', 'Amazon.ae', 349.0, '2026-12-01'],
  ['rcp_7c1e04', 'card_5203', 'noon', 129.99, '2026-12-02'],
  ['rcp_7c1e05', 'card_6610', 'Emirates', 2875.0, '2026-12-01'],
  ['rcp_7c1e06', 'card_6610', 'Marriott Downtown', 1260.0, '2026-12-04'],
  ['rcp_7c1e07', 'card_6610', 'Starbucks', 31.0, '2026-12-04'],
];

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

async function runDemo(seed = 7) {
  const rand = seededRandom(seed);
  const store = new Store();
  for (const [id, card, merchant, amount, day] of DEMO_TRANSACTIONS) {
    await store.insertTransaction({ id, corporate_id: 'corp_falcon', card_id: card, merchant, amount, txn_date: day });
  }
  for (const [id, card, merchant, amount, day] of DEMO_RECEIPTS) {
    await store.insertReceipt({
      id, corporate_id: 'corp_falcon', card_id: card, merchant, amount, receipt_date: day, uploaded_at: day + 'T09:00:00Z',
    });
  }
  const queue = new InMemoryQueue({ visibilityTimeout: 300 });
  for (const [id] of DEMO_RECEIPTS) queue.send(JSON.stringify({ receipt_id: id, corporate_id: 'corp_falcon', attachment_id: 'att_' + id.slice(4), pages: 1 }));

  const processes = workerCount();
  log.info('worker starting', { version: version(), processes, cpus: cpuCount() });

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const demoWorker = async (workerId) => {
    const consumer = new Consumer(store, queue, log.child({ proc: workerId }));
    while (queue.pending()) {
      for (const message of await queue.receive(1)) {
        await sleep(50 + rand() * 350);
        try {
          await consumer.handle(message);
        } catch (err) {
          log.error('message failed', { message_id: message.messageId }, err);
        }
      }
      await sleep(10);
    }
  };
  await Promise.all(Array.from({ length: processes }, (_, i) => demoWorker(i)));

  for (const [id] of DEMO_RECEIPTS) {
    for (const m of await store.getMatches(id)) {
      console.log(`${id} -> ${m.transaction_id} (${m.status}, score=${m.score})`);
    }
  }
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes('--demo')) {
    return runDemo().catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
  }
  return run();
}

if (require.main === module) main();

module.exports = { workerCount, runDemo, main, startHealthServer };
