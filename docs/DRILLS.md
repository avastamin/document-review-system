# Failure drills (M3)

Run on 2026-11-27 against the real `docker compose` stack, from a clean `docker compose down -v`. Every command is real; nothing is mocked. The worker used the fake LLM with a delay (so there is time to break things mid-extraction), set from the command line, for example:

```sh
LLM_PROVIDER=fake FAKE_LLM_DELAY_MS=20000 LEASE_SECONDS=30 docker compose up -d worker
```

Drill 4 also used the real Anthropic client. Settings for drills 1 to 8: lease 30 s (the default was then 90 s, now 60 s; shortened so drills finish sooner), reconciler every 30 s (default), 3 expired leases in a row before a version fails (default). Lease times in the snapshots are UTC.

Before the drills, one review was inserted by hand (`reviews.id = 1`, approving value 1) to check that no drill touches reviews. After every drill: **reviews: 1, duplicate `(version_id, field_key)` pairs: 0.**

Legend: `attempts` is the claim counter (also the fencing token). `exp` is consecutive expired leases. `values` and `runs` are row counts for that version.

## Summary

| # | Drill | Result |
|---|---|---|
| 1 | Kill the worker mid-extraction | Pass. The lease expired, the reconciler requeued the version, and attempt 2 completed with one set of values |
| 2 | `FLUSHALL` mid-extraction, then restart the stack | Pass. The queued version got a new job at boot; the two mid-extraction versions were requeued once their leases expired. Nothing lost |
| 3 | Retry clicked twice; two workers | Pass. Two simultaneous retries returned 202 and 409. 16 jobs for 4 versions across 2 workers gave 4 extractions and 12 `not-claimed` |
| 4 | Break the LLM: bad key, timeout, malformed output | Pass. Each went to `failed` with the reason; retry after the fix extracted it as attempt 2 |
| 5 | Hallucinated quotes | Pass. All 5 fields became gaps (`value_not_in_evidence` and `evidence_not_found_in_text`); no value kept |
| 6 | Bad uploads | Pass (the first run of my drill script was wrong, see below). Rejected uploads stored nothing; unreadable PDFs failed with reasons |
| 7 | Second version uploaded during extraction | Pass. First run with v2 inserted by SQL (before the endpoint existed); rerun in M4 through `POST /documents/:id/versions` with v2 and v3: strictly in order, each starting about 20 ms after the previous finished |
| 8 | Stop Postgres mid-extraction | Pass. The worker survived the outage; after Postgres returned, the reconciler requeued the expired lease and attempt 2 completed |

**What went wrong the first time:** no drill found a fault in the system. The first run of drill 6 was invalid because of a bug in my drill script: in zsh, `set -- $c` does not split words, so every upload was sent with type `"invoice notes.txt"` and correctly rejected with 400 "type must be one of". After fixing the script (arguments passed explicitly), the drill ran as intended. In drill 4, malformed LLM output was stored as a multi-line zod message; the message is now one line (`fields: Invalid input: expected array, received string`).

## Recovery time after graceful shutdown (M3 follow-up)

Added after M3: on SIGTERM the worker stops taking jobs, aborts in-flight extractions, and each aborted attempt puts its own row back to `queued` (fenced on its attempt number; `expired_leases` untouched). The released versions are re-enqueued after the worker's BullMQ connection is closed. The default lease is now 60 s.

Measured with **default settings** (lease 60 s, reconciler every 30 s) and the fake LLM at 20 s per extraction, so 20 s is the floor for any recovery. Time is from the disruptive command to `extracted`.

| Scenario | Command | Graceful hand-back? | Time to completion | Result |
|---|---|---|---|---|
| (a) restart the worker | `docker compose restart worker` | yes: `version 6: released`, row `queued` immediately, `exp` 0 | **21.8 s** | extracted, attempts 2, exp 0, 5 values |
| (b) kill the worker | `docker compose kill worker` then `start` | no (SIGKILL): lease expiry + reconciler | **82.7 s** | extracted, attempts 2, exp 1, 5 values |
| (c) FLUSHALL + full restart | `redis-cli FLUSHALL` then `docker compose restart` | no: Postgres was already shutting down | **83.1 s** for all three | 2 versions via lease expiry (attempts 2, exp 1); the flushed queued version re-added at boot (attempts 1) |
| (c′) FLUSHALL + stop/up | `redis-cli FLUSHALL`, `docker compose stop`, `docker compose up -d` | yes: both released before Postgres stopped | **46.7 s** for all three (11 s of it is the stack going down and up; the third version waits for a free slot at concurrency 2) | extracted, exp 0, 5/5/6 values |

Notes:

- **(b) is the lease path by design:** after a SIGKILL nothing can run. The last heartbeat leaves up to 60 s on the lease, the reconciler checks every 30 s, then the 20 s extraction: worst case about 110 s.
- **(c) `docker compose restart` does not respect `depends_on` order.** Postgres received its SIGTERM at 16:47:29.607 and the worker at 16:47:29.611, so the release failed with "the database system is shutting down". The worker now logs that instead of swallowing it, and recovery falls back to lease expiry. `docker compose stop` (c′) does stop the worker before Postgres (the worker and API now declare a direct `depends_on: postgres`), and the hand-back works.
- **(a) took 52.0 s on the first try.** The shutting-down worker re-enqueued the released version before closing its BullMQ connection; its own in-flight fetch took the new job, and `close(true)` left that job `active` until BullMQ's 30 s lock expired. That made recovery depend on BullMQ's stalled-job handling, which we do not rely on. Fix: enqueue released versions only after the worker has closed. Rerun: 21.8 s.
- Real one-page extractions took 2.4 to 3.0 s in this run (up to 4.9 s in earlier runs). With a 60 s lease the per-attempt LLM timeout is 60 × 0.75 / 3 = 15 s.

## 1. Kill the worker mid-extraction

`docker compose kill worker` (SIGKILL) at about 7 s into a 20 s extraction, then `docker compose start worker`.

| When | vid | status | attempts | exp | values | runs |
|---|---|---|---|---|---|---|
| Before kill | 4 | extracting | 1 | 0 | 0 | 1 |
| After kill | 4 | extracting | 1 | 0 | 0 | 1 |
| After recovery (41 s later) | 4 | extracted | 2 | 1 | 5 | 2 |

Worker log after restart:

```
reconcile (boot): requeued 0 expired, failed 0, added 0 missing job(s), re-added 0 orphan(s)
version 4: not-claimed
reconcile (interval): requeued 1 expired, failed 0, added 1 missing job(s), re-added 0 orphan(s)
version 4: extracted
```

The boot pass found the lease still valid and correctly left it alone. `version 4: not-claimed` is BullMQ's stalled-job recovery re-running the old job: the claim refused it because the row was still `extracting`. Recovery did not depend on it: the interval pass requeued the expired lease. Run log: attempt 1 closed with `lease expired: the worker stopped responding`, attempt 2 completed.

## 2. `FLUSHALL` mid-extraction, then restart the stack

Three uploads with concurrency 2: versions 5 and 6 extracting, version 7 queued. Then `docker compose exec redis redis-cli FLUSHALL` (Redis keys: 12 before, 0 after) and `docker compose restart`.

| vid | Before flush | After restart | After recovery (42 s) |
|---|---|---|---|
| 5 | extracting, attempts 1 | extracting, attempts 1 | extracted, attempts 2, exp 1, 5 values |
| 6 | extracting, attempts 1 | extracting, attempts 1 | extracted, attempts 2, exp 1, 5 values |
| 7 | queued, attempts 0 | queued, attempts 0 | extracted, attempts 1, 6 values |

```
reconcile (boot): requeued 0 expired, failed 0, added 1 missing job(s), re-added 0 orphan(s)
version 7: extracted
reconcile (interval): requeued 2 expired, failed 0, added 2 missing job(s), re-added 0 orphan(s)
version 5: extracted
version 6: extracted
```

Version 7's job existed only in Redis and was wiped; the boot pass rebuilt it from Postgres. Versions 5 and 6 lost their workers to the restart and came back through lease expiry. Earlier versions 1 to 4 and the review were unchanged.

## 3. Retry clicked twice; two workers

**Double retry.** With the fake in `error` mode, version 8 went to `failed` (`fake LLM failure (FAKE_LLM_FAILURE=error)`, attempts 1). With the fake working again, two `POST /documents/:id/retry` requests were sent at the same moment:

```
retry B: 202
retry A: 409
```

After: version 8 `extracted`, attempts 2, 5 values, 2 runs (attempt 1 with the error, attempt 2 clean). A third retry on the extracted version: `409 only a failed version can be retried; current version is 'extracted'`.

**Two workers.** `docker compose up -d --scale worker=2 worker`, 4 uploads (versions 9 to 12), plus 3 extra jobs per version under different job ids injected straight into BullMQ: 16 jobs for 4 versions.

| vid | status | attempts | values | runs |
|---|---|---|---|---|
| 9 | extracted | 1 | 5 | 1 |
| 10 | extracted | 1 | 5 | 1 |
| 11 | extracted | 1 | 5 | 1 |
| 12 | extracted | 1 | 6 | 1 |

```
worker-1: 1 version 9: extracted, 1 version 11: extracted, 12 not-claimed
worker-2: 1 version 10: extracted, 1 version 12: extracted
```

## 4. Break the LLM

Each case: upload, show the failure, fix the configuration, retry.

| Case | How | Failed with | Run log | After fix + retry |
|---|---|---|---|---|
| Bad key | Real client; override file sets an invalid `ANTHROPIC_API_KEY` (`.env` untouched) | `Anthropic API error 401: ... authentication_error ... invalid x-api-key` | prompt stored, error stored | real key: extracted, attempts 2, 5 values |
| Timeout | Real client with `LEASE_SECONDS=4`: LLM budget 3 s, so 1000 ms per attempt × 3 | `Anthropic request timed out after 1000 ms` | prompt stored, error stored | default lease: extracted, attempts 2, 5 values |
| Malformed output | `FAKE_LLM_FAILURE=malformed` | `LLM output failed validation: ...` (now one line: `fields: Invalid input: expected array, received string`) | prompt and raw response `{"fields":"not-an-array"}` stored | extracted, attempts 2, 6 values |

## 5. Hallucinated quotes

`FAKE_LLM_FAILURE=hallucinate`: the first field pairs a real line of the PDF with a value not in it; the others quote sentences that do not exist. Version 16: `extracted`, 5 rows, all gaps:

| field | value | gap_reason |
|---|---|---|
| invoice_number | null | `value_not_in_evidence` (quote "MERIDIAN OFFICE SUPPLIES LLC" is real; value "NOT-IN-THIS-QUOTE" is not in it) |
| issue_date, due_date, vendor_name, total_amount | null | `evidence_not_found_in_text` |

The invented quotes are kept only in the run's raw response, for debugging.

## 6. Bad uploads

| File | Type | Response | Stored |
|---|---|---|---|
| `notes.txt` | invoice | 400 `file is not a PDF` | nothing |
| valid PDF | `receipt` | 400 `type must be one of: invoice, lease, market_report` | nothing |
| 11 MB file starting with `%PDF-` | invoice | 413 `request file too large` | nothing |
| `%PDF-` header, garbage body | invoice | 202, then version 17 `failed`: `could not read PDF: Invalid PDF structure.` | version, no values |
| valid PDF, one page, no text | invoice | 202, then version 18 `failed`: `no_text_layer: the PDF has no extractable text (scanned image?)` | version, no values |

Version count went from 16 to 18: only the two accepted uploads were stored. Both failures are retryable states, not crashes.

## 7. Second version during extraction

`POST /documents/:id/versions` is milestone M4, so version 2 was inserted with the same transaction that endpoint will run (insert v2 as `queued`, move `current_version_id`), then its job was enqueued. v1 had a 20 s extraction in progress.

```
22:26:50  v1=extracting(attempts 1)  v2=queued(attempts 0)      current=v2
22:27:03  v1=extracting(attempts 1)  v2=queued(attempts 0)      current=v2
22:27:08  v1=extracted(attempts 1)   v2=extracting(attempts 1)  current=v2
22:27:29  v1=extracted(attempts 1)   v2=extracted(attempts 1)   current=v2
```

| version | run started | run finished |
|---|---|---|
| 1 | 16:26:47.437 | 16:27:07.540 |
| 2 | 16:27:07.556 | 16:27:27.595 |

Log: `version 20: not-claimed` (v2's job arrived while v1 was extracting and the claim refused it), `version 19: extracted`, `version 20: extracted` (woken by the "enqueue next version" step 16 ms later). Each version has 5 values and 1 run.

### Drill 7 again, through the real endpoint (M4)

Fake LLM at 20 s per extraction, default settings. While v1 was extracting, v2 and v3 were uploaded with `POST /documents/:id/versions` (both returned 202 at once, version numbers 2 and 3, `current` moved to v3).

```
23:16:01  v1=extracting  v2=queued      v3=queued      current=v3
23:16:24  v1=extracted   v2=extracting  v3=queued      current=v3
23:16:40  v1=extracted   v2=extracted   v3=extracting  current=v3
23:17:02  v1=extracted   v2=extracted   v3=extracted   current=v3
```

| version | run started | run finished |
|---|---|---|
| 1 | 17:15:59.394 | 17:16:19.529 |
| 2 | 17:16:19.551 | 17:16:39.596 |
| 3 | 17:16:39.616 | 17:16:59.648 |

Each version started about 20 ms after the previous one finished; early jobs for v2 and v3 were refused by the claim (`version 10: not-claimed`, `version 11: not-claimed` twice). Every version has 5 values, 1 attempt and 1 run. Carry-over ran against the right baseline each time: v2 linked to v1 and v3 to v2 (5 unchanged links each; the fake returns only gaps and nothing was reviewed, so nothing was carried and all 5 stay pending).

## 8. Stop Postgres mid-extraction

`docker compose stop postgres` about 4 s into a 20 s extraction of version 21, 25 s outage, `docker compose start postgres`.

| When | status | attempts | exp | values | runs |
|---|---|---|---|---|---|
| Before stop | extracting | 1 | 0 | 0 | 1 |
| Right after Postgres returned | extracting | 1 | 0 | 0 | 1 |
| After recovery (40 s) | extracted | 2 | 1 | 5 | 2 |

During the outage: `GET /health` 500, upload 500 (nothing accepted, nothing half-stored). Worker log:

```
version 21: heartbeat failed: getaddrinfo ENOTFOUND postgres
job v21-a0 failed: getaddrinfo ENOTFOUND postgres
reconcile (interval) failed: getaddrinfo ENOTFOUND postgres
reconcile (interval): requeued 1 expired, failed 0, added 1 missing job(s), re-added 0 orphan(s)
version 21: extracted
```

The worker process did not crash (one "worker starting" line for the container across the whole drill). The attempt whose final write failed left the row `extracting` with a lease that stopped being renewed; the reconciler recovered it as soon as Postgres was back and the lease had run out.

## Not covered here

- Drill 9 (`docker compose down -v && up --build` on a clean clone) belongs to M6.
