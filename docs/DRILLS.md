# Failure drills

All eight drills from docs/PLAN.md section 10 were re-run on the current code (milestone M6a, commit `8171d2b` plus the M6a test additions) against the real `docker compose` stack. Times in the database output are UTC (2026-11-27, evening); the local date was 2026-11-28.

**Settings: defaults.** Lease 60 s (renewed every 20 s), reconciler every 30 s, 3 consecutive expired leases before a version fails. The worker used the fake LLM with a 20 s delay, so there is time to break things mid-extraction; drill 4 also used the real Anthropic client. The fake was switched on from the command line, never by editing `.env`:

```sh
LLM_PROVIDER=fake FAKE_LLM_DELAY_MS=20000 docker compose up -d worker
```

**Invariants checked after every drill:** one hand-inserted review (`drill baseline review`) still present, **0** duplicate `(version_id, field_key)` pairs, **0** versions left `extracting` with an expired lease. Each held after every drill.

Notation: `v12 failed attempts=1 exp=0 values=0 runs=1` = version id 12, its status, `attempts` (claim count, also the fencing token), `exp` (consecutive expired leases), and row counts in `extracted_values` and `extraction_runs`.

## Summary

| # | Drill | Result | Time to completion |
|---|---|---|---|
| 1 | Kill the worker mid-extraction (`docker compose kill worker`) | Pass. Lease expired, reconciler requeued, attempt 2 completed with one set of values | 83.2 s (lease path) |
| 1b | Restart the worker mid-extraction (`docker compose restart worker`) | Pass. Graceful shutdown returned the row to `queued` at once (`exp` 0); next worker finished it | 21.8 s |
| 2 | `FLUSHALL` mid-extraction, then `docker compose restart` | Pass. The queued version's job was rebuilt at boot; the two mid-extraction versions came back through lease expiry | 82.7 s for all three |
| 2b | `FLUSHALL`, then `docker compose stop` / `up -d` | Pass. Both in-flight versions handed back gracefully before Postgres stopped | 46.3 s for all three |
| 3 | Retry clicked twice; two workers racing on duplicate jobs | Pass. 202 + 409. 16 jobs for 4 versions: 4 extractions (2 per worker), 12 `not-claimed` | |
| 4 | Break the LLM: bad key, timeout, malformed output | Pass. Each `failed` with the reason; retry after the fix extracted it as attempt 2 | |
| 5 | Hallucinated quotes | Pass. All 5 fields became gaps; no value kept | |
| 6 | Bad uploads | Pass. Rejected uploads stored nothing; unreadable PDFs failed with reasons | |
| 7 | New versions uploaded during extraction (real endpoint) | Pass. v1, v2, v3 ran strictly in order, each linked to its baseline | |
| 8 | Stop Postgres for 25 s mid-extraction | Pass. API answered 503 with no internal details; worker stayed up; lease recovery completed the version | 105.8 s after the stop |

The fake LLM's 20 s is the floor for every time above. The lease-path times are set by the lease: after a SIGKILL, up to 60 s of lease remains, the reconciler looks every 30 s, then the 20 s extraction runs again (worst case about 110 s).

## 1. Kill the worker mid-extraction

```
before:            v4 extracting attempts=1 exp=0 values=0 runs=1
after kill+start:  v4 extracting attempts=1 exp=0 values=0 runs=1
after:             v4 extracted  attempts=2 exp=1 values=5 runs=2   time to completion: 83.2s

version 4: not-claimed
reconcile (interval): requeued 1 expired, failed 0, added 1 missing job(s), re-added 0 orphan(s)
version 4: extracted
```

A SIGKILL leaves no chance to clean up, so the row stays `extracting` until its lease runs out. `version 4: not-claimed` is BullMQ's own stalled-job handling re-running the old job; the claim refused it because the row was still `extracting`. Recovery came from the reconciler, not from BullMQ. The killed attempt's run log is closed with `lease expired: the worker stopped responding`.

### 1b. Restart the worker mid-extraction (graceful)

```
before:               v5 extracting attempts=1 exp=0 values=0 runs=1
right after restart:  v5 queued     attempts=1 exp=0 values=0 runs=1
after:                v5 extracted  attempts=2 exp=0 values=5 runs=2   time to completion: 21.8s

SIGTERM received: stopping intake, aborting 1 in-flight extraction(s)
version 5: released
version 5: extracted
```

On SIGTERM the worker stops taking jobs, aborts the LLM call, and puts its own row back to `queued`, fenced on its attempt number. `exp` stays 0: a clean shutdown is not counted as a crash.

## 2. `FLUSHALL` mid-extraction, then restart the whole stack

Three uploads at concurrency 2: two extracting, one queued. Redis keys 12 before `FLUSHALL`, 0 after, then `docker compose restart`.

```
before:               v6 extracting attempts=1 | v7 extracting attempts=1 | v8 queued attempts=0
right after restart:  v6 extracting attempts=1 | v7 extracting attempts=1 | v8 extracting attempts=1
after (82.7 s):       v6 extracted attempts=2 exp=1 values=5 | v7 extracted attempts=2 exp=1 values=5 | v8 extracted attempts=1 exp=0 values=6

SIGTERM received: stopping intake, aborting 2 in-flight extraction(s)
could not hand back a version on shutdown; its lease will expire and the reconciler will requeue it: the database system is shutting down   (x2)
reconcile (boot): requeued 0 expired, failed 0, added 1 missing job(s), re-added 0 orphan(s)
reconcile (interval): requeued 2 expired, failed 0, added 2 missing job(s), re-added 0 orphan(s)
```

v8's job existed only in Redis and was wiped; the boot reconcile rebuilt it from Postgres. v6 and v7 could not be handed back because `docker compose restart` signals every container at once and Postgres was already shutting down (it ignores `depends_on` order); they recovered through lease expiry.

### 2b. `FLUSHALL`, then `docker compose stop` and `up -d`

```
before:               v9 extracting attempts=1 | v10 extracting attempts=1 | v11 queued attempts=0
stack back (10.7 s):  v9 extracting attempts=2 | v10 extracting attempts=2 | v11 queued attempts=0
after (46.3 s):       v9 extracted attempts=2 exp=0 | v10 extracted attempts=2 exp=0 | v11 extracted attempts=1 exp=0

SIGTERM received: stopping intake, aborting 2 in-flight extraction(s)
version 9: released
version 10: released
```

`docker compose stop` respects `depends_on` (the worker and API declare a direct dependency on Postgres), so the worker stopped first and handed both versions back.

## 3. Retry clicked twice; two workers

**Double retry.** With the fake in `error` mode, v12 failed (`fake LLM failure (FAKE_LLM_FAILURE=error)`, attempts 1). With the fake working again, two `POST /documents/:id/retry` were sent at the same moment:

```
retry A: 202
retry B: 409
after: v12 extracted attempts=2 exp=0 values=5 runs=2
third retry: 409 {"error":"only a failed version can be retried; current version is 'extracted'"}
```

**Two workers.** `docker compose up -d --scale worker=2 worker` (the replicas were named worker-2 and worker-3), 4 uploads (v27 to v30), plus 3 extra jobs per version under different job ids injected straight into BullMQ: 16 jobs for 4 versions.

```
v27 extracted attempts=1 values=5 runs=1
v28 extracted attempts=1 values=5 runs=1
v29 extracted attempts=1 values=5 runs=1
v30 extracted attempts=1 values=6 runs=1
   2 worker-2 extracted
   8 worker-2 not-claimed
   2 worker-3 extracted
   4 worker-3 not-claimed
```

(The first run of this step, v13 to v16, gave the same database result, but my script's log parsing was broken by zsh word splitting, so it is not used as evidence; the run above is.)

## 4. Break the LLM

| Case | How | Failed with | After fix + retry |
|---|---|---|---|
| Bad key | Real client; an override file (`ANTHROPIC_API_KEY: "drill-invalid-key"`) replaces the key, `.env` untouched | v17: `Anthropic API error 401: ... authentication_error ...` | real key: v17 extracted, attempts 2, 5 values |
| Timeout | Real client, `LEASE_SECONDS=4`: LLM budget 3 s, so 1000 ms per attempt × 3 | v18: `Anthropic request timed out after 1000 ms` | default lease: v18 extracted, attempts 2, 5 values |
| Malformed output | `FAKE_LLM_FAILURE=malformed` | v19: `LLM output failed validation: fields: Invalid input: expected array, received string`; raw response `{"fields":"not-an-array"}` kept | working fake: v19 extracted, attempts 2, 6 values |

## 5. Hallucinated quotes

`FAKE_LLM_FAILURE=hallucinate`: the first field pairs a real line of the PDF with a value that is not in it; the others quote sentences that do not exist.

```
v20 extracted attempts=1 values=5 runs=1
  invoice_number: value=NULL gap=value_not_in_evidence
  issue_date:     value=NULL gap=evidence_not_found_in_text
  due_date:       value=NULL gap=evidence_not_found_in_text
  vendor_name:    value=NULL gap=evidence_not_found_in_text
  total_amount:   value=NULL gap=evidence_not_found_in_text
```

## 6. Bad uploads

```
notes.txt            type=invoice  -> {"error":"file is not a PDF"} [400]
no-text-layer.pdf    type=receipt  -> {"error":"type must be one of: invoice, lease, market_report"} [400]
too-big.pdf (11 MB)  type=invoice  -> {"error":"request file too large"} [413]
corrupt.pdf          -> 202, then v21 failed: could not read PDF: Invalid PDF structure.
no-text-layer.pdf    -> 202, then v22 failed: no_text_layer: the PDF has no extractable text (scanned image?)
versions before/after: 20 -> 22
```

Rejected uploads store nothing. The two accepted ones fail as a visible, retryable state.

## 7. New versions uploaded during extraction

While v1 was extracting, v2 and v3 were uploaded through `POST /documents/:id/versions`; both returned 202 at once and `current` moved to v3.

```
00:20:14  v1=extracting  v2=queued      v3=queued      current=v3
00:20:35  v1=extracted   v2=extracting  v3=queued      current=v3
00:20:56  v1=extracted   v2=extracted   v3=extracting  current=v3
00:21:13  v1=extracted   v2=extracted   v3=extracted   current=v3
```

| version | attempts | run started (UTC) | run finished | values | linked to baseline |
|---|---|---|---|---|---|
| 1 | 1 | 18:20:11.861 | 18:20:31.952 | 5 | 0 |
| 2 | 1 | 18:20:31.972 | 18:20:52.009 | 5 | 5 |
| 3 | 1 | 18:20:52.027 | 18:21:12.052 | 5 | 5 |

Each version started about 20 ms after the previous one finished. Every v2 and v3 value is linked to the previous version by carry-over (`carried_from_value_id` or `previous_value_id`).

## 8. Stop Postgres mid-extraction

`docker compose stop postgres` about 3 s into the extraction of v34, 25 s outage, `docker compose start postgres`.

```
before:                 v34 extracting attempts=1 exp=0 values=0 runs=1
during the outage:
  GET /health            -> 503 {"error":"service temporarily unavailable, please retry","requestId":"req-2f"}
  POST /documents        -> 503 (same body; nothing stored)
  GET /documents         -> 503 (same body)
postgres back (26.1 s): v34 extracting attempts=1 exp=0 values=0 runs=1
after:                  v34 extracted  attempts=2 exp=1 values=5 runs=2   completed 105.8 s after the stop
GET /health             -> 200
```

Worker log: `version 34: heartbeat failed: getaddrinfo ENOTFOUND postgres`, `job v34-a0 failed: ...`, `reconcile (interval) failed: ...`, then `reconcile (interval): requeued 1 expired ...` and `version 34: extracted`. The API log has 8 `request failed` lines with the full error; the response bodies carry no host name or SQL. The worker did not restart: its only start was at 18:20:11 UTC, before the outage (18:21:17 to 18:21:43).

## History: what went wrong the first time

These were found and fixed in earlier milestones; the runs above are on the fixed code.

- **Graceful restart took 52 s instead of about 21 s (M3 follow-up).** The shutting-down worker re-enqueued the released version before closing its BullMQ connection, and its own pending fetch took the job back, leaving it `active` until BullMQ's 30 s lock expired. Fix: enqueue released versions only after the worker has closed.
- **`docker compose restart` stops Postgres in parallel with the worker**, so the graceful hand-back cannot write. It is logged and covered by the lease (drill 2). `docker compose stop` respects the order (drill 2b).
- **Malformed LLM output was stored as multi-line zod JSON (M3).** Now one line.
- **Drill script bugs (mine, not the system's):** zsh does not word-split unquoted variables. This broke drill 6's first run in M3 (every upload had an invalid type) and the log parsing of drill 3's first run here. Both were re-run with the arguments passed correctly.
