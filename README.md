# <Alaan/> Hackathon: the receipts incident

```
#inc-receipts

Incident opened · Sev 2 · Friday, 4 December 2026, 18:20 GST
Service: receipt-worker (receipt matching)
Reported by: Customer Support

Since Tuesday 1 December, customers report two problems:
  1. Receipts attached to the wrong card transaction, or to two transactions at once.
  2. Receipts stuck on "Processing" for days.
Some customers also see "No match found" when the transaction is right there.

Finance teams are closing November. One customer's auditors arrive on 14 December.
Support needs a list of affected receipts per customer before Monday.

You're the engineer on call. Over to you.
```

At Alaan, users upload receipts for their card transactions. `receipt-worker` reads each upload
from an SQS queue, matches the receipt to a card transaction, and saves the match.

Find out how bad it is, why it happened, and fix it. Use any AI tool you like. Engineers will drop
by. Talk to them. Run `python submit.py N` at the end of each step to record your answer.

## The plan

Do steps 1 to 3 in order. Then do steps 4 to 7 in any order. The pitch is last.

| Step | Your task | Submit |
|------|-----------|--------|
| Start | Open the kit and Grafana. Read the inbox | |
| 1. Triage | How many receipts are wrong, how many never got processed, how many customers are affected, and when did it start? | `python submit.py 1` |
| 2. Wrong matches | Why are receipts matched to the wrong transaction, or to two? Prove it | `python submit.py 2` |
| 3. Vanished receipts | Why do some receipts never get processed? Prove it | `python submit.py 3` |
| 4. Code fix | Fix the worker, and add tests that fail on the old code | `python submit.py 4` |
| 5. Infra fix | Fix `infra/main.tf`, and explain each change | `python submit.py 5` |
| 6. Observability | Which alerts would have caught this, and who do they page? | `python submit.py 6` |
| 7. Postmortem | Write the postmortem | `python submit.py 7` |
| Pitch | 2 minutes to an engineer: the numbers, the causes, the fixes, and what you'd do first | |

Most people won't finish every step. Quality beats quantity: one step done well counts for more
than three done in a rush.

Mistakes carry forward. A wrong number in step 1 ends up in the postmortem and in what support
tells customers.

## Grafana

Open http://43.205.170.133:3000. It's read-only, and you don't need to sign in.

- The home dashboard is **Alaan · Receipt processing**.
- To query yourself, open **Explore** and pick a data source:
  - **Loki** for `receipt-worker` logs (LogQL).
  - **Prometheus** for metrics (PromQL).
- Set the time range to the incident: `2026-12-01 00:00:00` to `2026-12-05 00:00:00`, UTC.
  The data is from last week, so the default "Last 1 hour" shows nothing.

Some data isn't in Grafana. The `aws/` and `k8s/` folders hold exports from other tools.

## What's in the kit

| Folder or file | Contents |
|----------------|----------|
| `inbox/` | The customer email and the support tickets that opened this incident |
| `data/` | A database export: `receipts.csv`, `receipt_matches.csv`, `transactions.csv` |
| `worker/` | The `receipt-worker` code (Node.js). `consumer.js` handles one message |
| `tests/` | Tests of the current behavior. They pass |
| `infra/main.tf` | Terraform for the queue, the worker deployment, and the alarms |
| `aws/` | SQS queue settings and CloudWatch metrics, exported as JSON |
| `k8s/` | Kubernetes exports: the deployment, cluster events, and a node description |
| `answers/` | Templates for your answers |
| `submit.py` | Sends a step to the event server |

## Run the code

You need Node.js 18 or later. There's nothing to install: no `npm install`, no dependencies.

```
npm test                      # runs the tests in tests/ (same as: node --test)
node worker/main.js --demo    # a short local run on an in-memory queue
```

`submit.py` needs Python 3.8 or later.

## What each step submits

Run each command from the kit folder. You can submit a step again; the latest submission counts.

| Step | Fill in | Command |
|------|---------|---------|
| 1 | `answers/step1.md` | `python submit.py 1` |
| 2 | `answers/step2.md` | `python submit.py 2` |
| 3 | `answers/step3.md` | `python submit.py 3` |
| 4 | `worker/consumer.js`, and any of `worker/matcher.js`, `worker/store.js`, `worker/main.js`, `package.json`, and `tests/*.js` you changed | `python submit.py 4` |
| 5 | `infra/main.tf` and `answers/step5.md` | `python submit.py 5` |
| 6 | `answers/step6_alerts.md`, and any `dashboards/*.json` you made | `python submit.py 6` |
| 7 | `answers/step7_postmortem.md` | `python submit.py 7` |

In step 4, keep the exported names in `worker/` (`Consumer`, `workerCount`, and the rest). Our
checks call them.

In `answers/step1.md`, keep the keys and write your answer after each colon.
