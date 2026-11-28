# Document review

PDFs come in, an LLM extracts the values each document type needs, and a person reviews every value against the exact passage it came from. When a revised version of a document arrives, reviews whose evidence did not change are carried over, and only what changed comes back for review.

## Run it

You need Docker with Compose 2.24 or later (the compose file uses `env_file` with `required: false`), and free host ports 8088, 3000, 55432 and 56379. For a real extraction you need an Anthropic API key. For local development (tests, lint) you also need Node 20.19 or later with corepack.

```sh
cp .env.example .env        # then REPLACE your-key-here with your real key in ANTHROPIC_API_KEY
docker compose up --build
```

Replace the placeholder, do not just add to the file: if `ANTHROPIC_API_KEY` is left as `your-key-here`, the documents fail with an Anthropic `401 authentication_error`.
If your key does not have access to `claude-sonnet-5-5` (the default model), set `LLM_MODEL` in `.env` to a model it can use, then run `docker compose up -d worker`. Documents that failed in the meantime can be retried with the Retry button.

That starts Postgres, Redis, a one-shot `migrate` service (migrations, then an idempotent seed of version 1 of the three sample documents), the API, the worker and the web UI. The worker uses the real Anthropic client by default (`LLM_PROVIDER=anthropic`, `LLM_MODEL=claude-sonnet-5-5`). Without a key the stack still starts; when there is no `.env` or the key is empty, the documents show `failed` with "ANTHROPIC_API_KEY is not set. Add it to .env (see .env.example), restart the worker, then retry." Following that message works: with the key added, `docker compose up -d worker`, then retry each document (the Retry button in the UI, or `POST /documents/:id/retry`); this was tested through the API on all three seeded documents.

| What                                | Where                                     |
| ----------------------------------- | ----------------------------------------- |
| Review UI                           | http://localhost:8088                     |
| API                                 | http://localhost:3000                     |
| Postgres (for tests and inspection) | `localhost:55432`, user/password/db `drs` |
| Redis (for tests)                   | `localhost:56379`                         |

**Stop and reset.** `docker compose down` stops the stack and keeps the data; `docker compose down -v` also deletes the database volume, so the next `docker compose up` starts from a clean, freshly seeded database.

**What to click first.** Open _Invoice — Meridian Office Supplies_. Approve all five values. At the bottom of the page, upload `fixtures/documents/invoice-001.v2.pdf` as a new version. When it finishes (a few seconds), exactly two values come back as **Changed, needs review** (due date and total amount), each with the previous value, quote and review beside it; the other three show **Carried over · approved**. The version selector opens version 1, read-only, with its own text.

**Local development.** `corepack enable` (pnpm is pinned in `package.json`), `pnpm install`, `docker compose up -d postgres redis` (integration tests use a real Postgres and Redis), then `pnpm turbo run build test lint typecheck`. That one command runs every test: 149 tests, of which the real-LLM acceptance test is skipped unless you point it at a running stack:

```sh
cd apps/api && ACCEPTANCE_BASE_URL=http://localhost:3000 pnpm vitest run src/acceptance.test.ts
```

It uploads a copy of invoice v1, approves everything, uploads v2 and asserts that exactly `due_date` and `total_amount` are pending. It skips itself if the stack has no key. It passed 3 out of 3 runs against `claude-sonnet-5-5`. Each run adds one extra document to the running stack.

The integration tests create their own `drs_test_*` databases in the stack's Postgres server (and use a separate Redis database index); they never touch the stack's own data.

## Layout

```
apps/api          Fastify HTTP API (uploads, versions, reviews, read models)
apps/worker       BullMQ consumer: claim, parse, extract, validate, write; reconciler; graceful shutdown
apps/web          Vite + React review UI (no UI framework, plain CSS)
packages/db       SQL migrations, migration runner, typed query helpers, seed. The only code that touches Postgres
packages/extraction  Pure logic: evidence validation, per-type normalization, carry-over matcher. No I/O
packages/llm      LLM interface, Anthropic client, fake client (delay and failure modes) for tests and drills
packages/shared   zod schemas and types shared by API, worker and web; fixture loaders
fixtures/         The provided PDFs, manifest and field definitions (fields are loaded from here, not hardcoded)
docs/             Build plan and failure drill results
```

Why this split: the things most likely to be wrong (does a quote really appear in the text, are two values the same, does a review carry over) live in `packages/extraction` as pure functions, so they are unit-tested without a database or LLM. All SQL lives in `packages/db`, so the transaction boundaries are in one place. The LLM is behind an interface so tests and drills run against a fake. pnpm workspaces + Turborepo; `build`, `test`, `lint` and `typecheck` each run through `turbo.json`, and tests depend on the packages they import being built.

## Schema

```
documents            id (text, e.g. doc-invoice-001), type, title, current_version_id
document_versions    id, document_id, version_no, status, pdf, content_hash, parsed_text,
                     attempts, expired_leases, lease_expires_at, error
extraction_runs      one row per attempt: prompt, raw_response, model, error, started/finished
extracted_values     one row per field per version: value, normalized_value, evidence,
                     evidence_start/end, gap_reason, gap_detail,
                     carried_from_value_id, previous_value_id
reviews              append-only: action (approve | correct), corrected_value, note,
                     source (reviewer | carried_over), carried_from_review_id
```

- **A version owns its text and its values.** `parsed_text` is stored per version, so version N's evidence checks and review screen always use version N's text, even after N+1 exists. Nothing from an old version is ever deleted.
- **A value is either a value with evidence, or a gap with a reason.** A CHECK constraint enforces it; `UNIQUE(version_id, field_key)` makes a second set of values for the same version impossible.
- **Reviews sit beside the LLM's value and never overwrite it.** A correction is a review row with `corrected_value`. The newest review is the current one. A trigger rejects UPDATE and DELETE on `reviews`.
- **Versions link to each other through values.** An unchanged value points at the value it matched (`carried_from_value_id`) and gets a copy of its review with `source = 'carried_over'`. A changed value points at the old one (`previous_value_id`), so the UI can show what it was and how it was reviewed. A partial unique index allows at most one carried-over review per value.
- **Review status** is the latest review: none = pending, else approved or corrected. **Progress** counts each value once: `pending`, `approved`, `corrected`, `carriedOver` (the latest review is a carried-over one; once someone reviews it again it counts as approved or corrected). The JSON key is `carriedOver`.

## How extraction is coordinated

**Postgres is the record; Redis only wakes workers up.** Everything a user can see (status, values, reviews, run logs, failure reasons) is in Postgres. A BullMQ job carries only a version id. Flushing Redis loses nothing that cannot be rebuilt.

1. **Upload** (`POST /documents`, `POST /documents/:id/versions`): validate (PDF bytes, size, type), insert the version as `queued` and make it current in one transaction, then add a job. If adding the job fails, the upload still succeeds (202); the reconciler adds it later. Uploads never wait for parsing or the LLM.
2. **Claim:** one `UPDATE document_versions SET status='extracting', attempts=attempts+1, lease_expires_at=... WHERE id=$1 AND status='queued' AND NOT EXISTS (an earlier version of the same document that is queued or extracting) RETURNING ...`. Two workers racing on the same row: one wins, the other gets no row and stops. Versions of one document run in order.
3. **Work:** parse the PDF, save `parsed_text`, call the LLM, validate every quote. Two separate clocks run meanwhile:
   - **Lease (is the worker alive?):** 20 s, renewed by a heartbeat every 7 s. It never limits how long the work may take.
   - **Extraction deadline (is the work hung?):** 90 s per attempt, enforced by the worker; each LLM request times out after 30 s and the SDK retries within that budget. When the deadline passes, the worker aborts the call and marks the version `failed` ("extraction deadline of 90 s exceeded…"), retryable like any failure.
4. **Finish, in one transaction:** set `extracted` (only if `attempts` still matches this worker's claim, so a worker that lost its lease cannot write), insert the values, run carry-over. Any error sets `failed` with the reason, under the same check. Then the next queued version of that document is woken.
5. **Reconciler** (immediately at worker start, then every 10 s): an `extracting` row whose lease expired goes back to `queued`, or to `failed` after 3 consecutive expired leases; every `queued` row gets a job if Redis has none. Job ids include the attempt number (`v12-a1`), so a re-add after a retry is never dropped as a duplicate. BullMQ's own stalled-job recovery is never relied on.
6. **Graceful shutdown** (SIGTERM): stop taking jobs, abort the LLM call, put the claimed row back to `queued` (fenced the same way; not counted as a crash), then re-enqueue it.

**Failure drills** (full evidence in [docs/DRILLS.md](docs/DRILLS.md); default settings, a fake LLM taking 20 s; the timing-dependent drills were re-run after the lease and deadline were split):

| Drill                                                      | Result                                                                                                                              |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Kill the worker mid-extraction                             | Recovered through the lease; done 43 s later, one set of values                                                                     |
| Restart the worker mid-extraction                          | Handed back gracefully; done 22 s later                                                                                             |
| `FLUSHALL` + `docker compose restart`                      | Queued job rebuilt from Postgres; in-flight work recovered through the lease; 42 s                                                  |
| `FLUSHALL` + `docker compose stop` / `up`                  | Graceful hand-back; 45 s                                                                                                            |
| LLM call hangs                                             | Lease kept alive by the heartbeat; the worker aborted the call at the 90 s deadline and marked the version `failed`; retry succeeds |
| Retry clicked twice; two workers on duplicate jobs         | 202 + 409; 16 jobs for 4 versions → 4 extractions, 12 refused                                                                       |
| Bad key, timeout, malformed LLM output                     | `failed` with the reason; retry after the fix succeeds                                                                              |
| Hallucinated quotes                                        | Every field became a gap; no value kept                                                                                             |
| Non-PDF, unknown type, too big, corrupt PDF, no text layer | 400 / 400 / 413, nothing stored; the last two fail visibly with reasons                                                             |
| New versions during extraction                             | Strictly in order, each linked to its baseline                                                                                      |
| Postgres stopped 25 s                                      | API returned 503 with no internal details; worker survived; recovered 47 s after the stop                                           |

Caveat: `docker compose restart` signals Postgres and the worker at the same time, so the graceful hand-back cannot reach the database and recovery falls back to the lease (about 42 s instead of about 22 s with the 20 s fake extraction). `docker compose stop` respects the dependency order.

## Evidence and carry-over

**Evidence validation.** Every value must come with a quote, and the quote must appear verbatim in that version's parsed text. Both sides are normalized the same way: line breaks unified, runs of whitespace (including non-breaking spaces) collapsed to one space, ends trimmed. Nothing else: no case folding, no punctuation or quote-style changes, no fuzzy matching. The value as written must also appear inside its own quote. A failure keeps no value; it becomes a gap (`value: null`) with a reason:

| Gap reason                           | Meaning                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| `not_found`                          | The model says the field is not in the document (its reason is kept in `gap_detail`) |
| `evidence_not_found_in_text`         | The quote is not in the text: likely hallucinated                                    |
| `value_not_in_evidence`              | The quote is real but does not contain the value                                     |
| `evidence_missing`, `evidence_empty` | No usable quote                                                                      |
| `not_returned`, `duplicate_field`    | The model skipped a field or answered it twice                                       |

The match is mapped back to offsets in the original text, which the UI uses to highlight the quote.

**Per-type normalization** (used to compare values): money ignores currency symbols and thousands separators (`$4,200.00` = `4200` = `4,200`), dates become ISO (`March 1, 2025` = `2025-03-01`; slash dates are read as US month/day/year), percents and numbers compare numerically, strings are trimmed with whitespace collapsed (case kept). Number, money and percent accept a value with exactly one number in it (`twenty-four (24)` → 24); with two numbers the value has no normalized form rather than a guessed one.

**Carry-over rule.** A value in the new version inherits the review of the same field in the baseline (the latest earlier version that reached `extracted`) when both hold:

1. its value equals the baseline's **LLM** value after normalization (if either side has no normalized form, compare whitespace-collapsed raw values), and
2. the baseline's quote still appears verbatim in the new version's text.

Offsets and whole-document hashes are never compared, so a document whose text shifts (a new header, reflowed lines) still carries over. A correction is compared by the LLM value it was made on, and carried as a correction.

| Case                                                                 | Result                                                |
| -------------------------------------------------------------------- | ----------------------------------------------------- |
| Same value, old quote still present                                  | Carried over (approval or correction), marked as such |
| Value changed (even if the old quote is still somewhere in the text) | Pending; previous value, quote and review shown       |
| Value equal but the old quote is gone                                | Pending (evidence changed)                            |
| Baseline never reviewed                                              | Linked, nothing to carry, pending                     |
| Gap before and gap now, same reason                                  | Review of the gap carried over                        |
| Gap with a different reason; gap ↔ value                             | Pending, previous shown                               |
| Identical file uploaded again                                        | Everything carried over                               |

Carry-over runs in the same transaction as the values and the status change. Running it twice adds nothing (unique index + `ON CONFLICT DO NOTHING`). **A review added to an old version after the new version was extracted stays on the old version**; it is not pushed forward. The baseline values are locked during carry-over, so a review is either fully carried or not carried at all.

## Decisions the brief left open

| Question                                            | Choice                                                                                                   | Why                                                                                                    |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Correction replaces the value or lives beside it?   | Beside it, append-only reviews                                                                           | Keeps what the LLM said, gives an audit trail, and lets carry-over compare LLM values                  |
| New version while the previous is still extracting? | Accept, queue, run versions of a document in order                                                       | Gives carry-over a well-defined baseline; nothing is rejected or lost                                  |
| Identical file as a new version?                    | Accepted                                                                                                 | Not forbidden by the brief; everything carries over                                                    |
| What does "unchanged" mean?                         | Same normalized LLM value AND old quote still verbatim in the new text                                   | Robust to shifted text and to the model picking a slightly different quote                             |
| Store parsed text or re-parse?                      | Store per version                                                                                        | Version N is always checked and shown against its own text                                             |
| Live updates: poll, stream or refresh?              | Poll every 2 s only while something is queued or extracting                                              | Status changes a few times per document; no extra endpoint or connection management; survives restarts |
| LLM output format                                   | Structured output (`output_config.format`, JSON schema) on `claude-sonnet-5-5`, validated again with zod | See below                                                                                              |
| Older versions in the UI                            | Read-only, with a clear notice                                                                           | The API accepts reviews on any version, but reviewing superseded values in the UI invites confusion    |

**LLM details worth knowing:**

- **Structured output, not a forced tool call.** Forced `tool_choice` returns HTTP 400 on the current models (Sonnet 5.5, Opus 5.5, Fable 5.1+). Structured output guarantees schema-valid JSON on them. The model is configurable (`LLM_MODEL`).
- **No `temperature` is sent.** Current models reject sampling parameters. Stability comes from the schema, the prompt and a carry-over rule that does not depend on quote boundaries. The invoice acceptance test gave the same result in 3 of 3 runs, and three full extractions of all sample documents gave identical values and quotes.
- **The schema has no nullable fields.** The API allows at most 16 union-typed (nullable) parameters per schema; 6 fields × 3 nullable properties failed with a 400. Each field is instead a required `{found: boolean, value, evidence, reason}` object of plain strings, which works for any number of fields.
- **The lease and the extraction deadline are separate.** The lease (20 s, heartbeat every 7 s) only proves the worker is alive, so a dead worker is noticed in about 30 s. The deadline (90 s per attempt, 30 s per LLM request, so up to 3 requests) catches a hung call; the worker enforces it itself because the SDK's backoff between retries can push its own total past 90 s, so when every request times out the reason reads "extraction deadline … exceeded". Real one-page extractions took 2.4 to 4.9 s. All of these are set in `docker-compose.yml` (`LEASE_SECONDS`, `HEARTBEAT_SECONDS`, `RECONCILE_INTERVAL_SECONDS`, `MAX_EXPIRED_LEASES`, `EXTRACTION_DEADLINE_SECONDS`, `LLM_ATTEMPT_TIMEOUT_SECONDS`).
- **"Max attempts" means consecutive expired leases** (`expired_leases`, default limit 3), not total attempts. An LLM or parse error, or a missed deadline, fails the version at once; a graceful shutdown hands it back without counting; a retry resets the counter. `attempts` itself only grows, because it is the fencing token.
- **The document is data.** It goes inside `<document>` delimiters in the user message; the instructions are in the system prompt and say to ignore anything inside the document. A `</document>` inside the PDF text is broken up so it cannot close the block early.

## Inspecting a run

Every attempt stores the full request (the "prompt": model, system prompt, user message with the document, output schema) and the raw response:

```sh
docker compose exec postgres psql -U drs -d drs
```

```sql
SELECT r.attempt, r.model, r.error, r.finished_at - r.started_at AS took,
       r.raw_response::jsonb -> 'usage' AS usage,
       jsonb_path_query_first(r.raw_response::jsonb, '$.content[*] ? (@.type == "text").text') #>> '{}' AS model_answer,
       r.prompt
  FROM extraction_runs r
  JOIN document_versions v ON v.id = r.version_id
 WHERE v.document_id = 'doc-invoice-001' AND v.version_no = 1
 ORDER BY r.attempt DESC;
```

The `prompt` column holds the whole request, including the output schema, so it is very wide: turn on expanded output with `\x` in psql first, or leave `r.prompt` out of the query.

Failed attempts keep their prompt and, when there was one, the raw response, so a rejected or malformed answer can be read after the fact.

## What was cut, and what comes next

- **No authentication and no reviewer identity.** Reviews record when, not who. Next: users, and a `reviewer_id` on reviews.
- **No live deployment.** Only `docker compose` locally.
- **No CI workflow.** The checks run locally with one command.
- **No OCR.** A scanned PDF fails with `no_text_layer`.
- **No pagination** on `GET /documents`.
- **Reviews on a superseded version are not propagated** to the newer version (see carry-over).
- **The Docker image keeps dev dependencies** (simpler build; larger image). Next: `turbo prune` and a production install.
- **The acceptance test needs a running stack.** It is not part of the default test run.
- **Not verified:** a run on a different machine. A fresh `git clone` on this machine was verified (drill 9): it built with `--no-cache` and started with no manual fixes, the seeded documents were extracted 15 s after `docker compose up`, the invoice-and-v2 flow worked in the browser, and the full check suite passed. Base images and npm packages were already cached on this machine, so a first build elsewhere will take longer. Also not verified: accessibility beyond keyboard use of the review buttons and hand-chosen contrast; browsers other than Chromium.

## At 10,000 documents

- **Database:** pagination and filtering on the list; the list's progress counts precomputed or cached instead of computed per request; indexes already exist on status and on expiring leases; PDFs and parsed text moved to object storage instead of `bytea`.
- **Queue and LLM:** worker concurrency sized to the provider's rate limits, with backoff on 429s; per-client fairness so one large upload does not starve others; the Message Batches API for bulk backfills at half the cost; prompt caching for the fixed system prompt and schema.
- **Reconciler:** batched and paginated (today every worker reads every queued row every 10 s), and run by one elected worker instead of all of them.
- **Live updates:** a push channel (SSE) instead of polling.
- **Operations:** metrics on queue depth, time in each status, failure reasons and LLM cost per document; read replicas for the review screens.
