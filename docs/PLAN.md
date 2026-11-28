# Plan: Lomi Labs take-home

Deadline: **Sat 28 Nov 2026, 23:59 UTC** (Sun 29 Nov, 05:59 in Dhaka). Target submission: **Sat 28 Nov, 18:00 UTC**.

The requirements are in `docs/BRIEF.md` (the assignment text from Lomi Labs; it is not committed to this repo). This file is the build plan. Where the two disagree, the brief wins.

## 1. Principles

- **Postgres is the source of truth. Redis is only a wake-up signal.** If Redis is empty, the reconciler rebuilds the queue from Postgres.
- Failure is a state (`failed`, retryable), never an exception that leaves a row stuck.
- Duplicates are prevented by database constraints, not by application code.
- A smaller system that survives every failure drill beats a bigger one that breaks.
- Every decision here must be defensible in the interview and written into the README.

## 2. Hard requirements (all are tested by the graders)

1. `POST /documents` and `POST /documents/:id/versions` respond immediately (`202`). They never wait for the LLM.
2. A restart or kill mid-extraction ends in a completed or visibly retryable document.
3. Extracting the same version twice creates no duplicate values.
4. An LLM or parsing error leaves the version `failed` with a reason, and retryable.
5. `FLUSHALL` on Redis loses no value, review or visible job outcome. Nothing stays stuck.
6. Each value carries its evidence. Evidence must appear verbatim in the parsed text of that version. Otherwise the value is a gap (`value: null` plus a reason).
7. A field the LLM cannot find is a gap with a reason, never a guess.
8. Version N's evidence checks and review UI use version N's text, even after N+1 exists.
9. Prompt and raw LLM response are stored per extraction run.
10. Re-extraction: unchanged evidence keeps its review (`carried over`); changed evidence goes back to `pending` with the previous value and review shown beside it. Nothing from old versions is deleted.
11. Invoice v2 leaves **exactly two** values to re-review.
12. A new version arriving during extraction follows a documented rule.
13. Turborepo (pnpm workspaces) with `build`, `test`, `lint` wired in `turbo.json`.
14. `docker compose up` at the repo root starts everything, runs migrations, and seeds **version 1 only** of the sample documents.

## 3. Decisions (change these here first if you disagree)

| Decision | Choice | Why |
| --- | --- | --- |
| API framework | Fastify + TypeScript | Small, built-in schema validation, easy to test with `inject` |
| Data access | Drizzle or plain SQL with a migration tool | Exact control over constraints, `UPDATE ... RETURNING`, transactions |
| Queue | BullMQ | Matches the brief; used only as a wake-up signal |
| PDF parsing | `pdfjs-dist` or `pdf-parse` | Sample PDFs are one page each; parsed text stored per version |
| LLM | Anthropic structured output (`output_config.format` with a JSON schema), zod validation. Model from env `LLM_MODEL` (default `claude-sonnet-5-5`). No forced tool call and no `temperature`: current models reject both. Schema is one required `{found, value, evidence, reason}` object per field with no nullable types, because the API allows at most 16 union-typed parameters (6 fields × 3 nullable = 18 failed) | Guaranteed-shape output on the current model; prompt and raw response stored |
| Review model | Append-only `reviews` beside the LLM value | Keeps the original extraction and an audit trail |
| Carry-over rule | Same normalized value AND old evidence still appears verbatim in the new text | Robust to shifting text and to different quote boundaries |
| New version during extraction | Accept, queue, run versions of one document in order | Gives carry-over a well-defined baseline |
| Same file uploaded as a new version | Accept it as a new version (store the hash, do not reject) | The brief does not ask for rejection, and a grader may re-upload a fixture to test queueing. Carry-over then carries everything |
| UI updates | Poll only while something is `queued` or `extracting` | Simple; survives restarts |
| Frontend | Vite + React | No server rendering needed |
| PDF storage | `bytea` column in Postgres | Fine at this scale; object storage at 10,000 documents |

### Traps to avoid

- Treating BullMQ job state as the record of an outcome.
- Fuzzy-matching evidence "to be forgiving". The brief says verbatim.
- Comparing offsets or whole-document hashes for carry-over.
- Deduplicating in application code instead of a unique constraint.
- Letting PDF text act as instructions to the LLM. Present it as data.
- A regex fallback that makes the LLM optional.
- Over-building: microservices, Kafka, a design system.

## 4. Repository layout

```text
apps/
  api/         Fastify routes: upload, versions, document, review, progress
  worker/      BullMQ consumer + reconciler loop
  web/         Vite + React review UI
packages/
  db/          schema, migrations, query helpers, seed
  shared/      zod schemas and types shared by api, worker, web
  extraction/  pure functions: normalize, validateEvidence, matchCarryOver
  llm/         provider interface, Anthropic client, fake client for tests
fixtures/      provided
docs/          BRIEF.md, PLAN.md
turbo.json
docker-compose.yml
```

Compose services: `postgres` (healthcheck), `redis`, `migrate` (one-shot: migrate, then idempotent seed), `api`, `worker`, `web`. API and worker share one image with different commands. Seeding uses the manifest ids with `ON CONFLICT DO NOTHING` and inserts version 1 as `queued`, so extraction starts through the normal pipeline. A missing `ANTHROPIC_API_KEY` must not crash the stack: documents show `failed` with a clear reason and a retry button.

## 4b. API surface

The five endpoints from the brief, plus three the UI needs:

| Endpoint | Notes |
| --- | --- |
| `POST /documents` | multipart: `type` + file. Creates the document and version 1. `202` |
| `POST /documents/:id/versions` | multipart: file. Creates the next version, queued. `202`. `404` for an unknown document |
| `GET /documents/:id` | Current version, status, values. `?version=N` returns that version. Includes that version's `parsed_text`, each value's evidence, current review, `carried_over` flag, and for changed values the previous value and previous review |
| `POST /values/:id/review` | approve, or correct with a value and optional note |
| `GET /documents/:id/progress` | `pending`, `approved`, `corrected`, `carried_over` |
| `GET /documents` (added) | List for the UI: status, current version, progress counts |
| `POST /documents/:id/retry` (added) | Only valid for a `failed` current version; otherwise `409` and no change |
| `GET /health` (added) | For compose healthchecks |

## 5. Schema

| Table | Key columns | Purpose |
| --- | --- | --- |
| `documents` | id (text: manifest ids such as `doc-invoice-001`; uploads get generated ids), type, title, `current_version_id` | One row per logical document |
| `document_versions` | id, document_id, version_no, `UNIQUE(document_id, version_no)`, status, content_hash, pdf (bytea), `parsed_text`, attempts, lease_expires_at, error | Status machine: `queued`, `extracting`, `extracted`, `failed`. Holds that version's own text |
| `extraction_runs` | id, version_id, attempt, prompt, raw_response, error, started_at, finished_at | One row per attempt, for debugging |
| `values` (table `extracted_values`) | id, version_id, field_key, `UNIQUE(version_id, field_key)`, value (nullable), normalized_value (per-type form, null if unreadable), evidence, evidence_start, evidence_end, gap_reason, gap_detail, carried_from_value_id, previous_value_id | One row per field per version. A gap is a null value with a reason |
| `reviews` | id, value_id, action (`approve` or `correct`), corrected_value, note, source (`reviewer` or `carried_over`), carried_from_review_id, created_at | Append-only. The latest row is the current review |

The unique key on `values` makes double extraction harmless.

## 6. Extraction and recovery

**Upload path**

1. Validate the file (PDF magic bytes, size limit, known document type). Compute the content hash.
2. In one transaction: insert the version as `queued`; move `current_version_id` if this is a new version.
3. After commit, add a BullMQ job with the version id. If this fails, the reconciler picks the row up anyway.
4. Respond `202`.

**Worker path**

1. **Claim atomically:** `UPDATE document_versions SET status='extracting', lease_expires_at=now()+<lease>, attempts=attempts+1 WHERE id=$1 AND status='queued' AND NOT EXISTS (SELECT 1 FROM document_versions e WHERE e.document_id = document_versions.document_id AND e.version_no < document_versions.version_no AND e.status IN ('queued','extracting')) RETURNING *`. No row means another worker has it, or an earlier version of the same document is still running, so exit quietly. When a version finishes (`extracted` or `failed`), enqueue the next queued version of that document. The reconciler covers this too.
2. Two separate clocks. **Lease (liveness):** default 20 s, renewed by a fenced heartbeat every 7 s; it only proves the worker is alive and never limits how long work may take. **Extraction deadline (hung work):** default 90 s per attempt, enforced by the worker with an abort signal; each LLM request times out after 30 s and the SDK retries as many whole attempts as fit (3). When the deadline passes, abort the call and set `failed` with "extraction deadline of 90 s exceeded…". A shutdown abort is told apart from a deadline abort: shutdown hands the version back (`queued`, not counted as an expired lease), the deadline fails it. All values are configurable from compose.
3. Parse the PDF; save `parsed_text` on the version.
4. Call the LLM (structured output; model from `LLM_MODEL`). Store prompt and raw response in `extraction_runs`.
5. Validate evidence per field. Build the rows.
6. **One transaction:** upsert the value rows (unique key), set the version to `extracted`, then run carry-over for versions after the first.
7. On any error: set `failed` with the reason. `POST /documents/:id/retry` sets the version back to `queued` and re-enqueues; on any other status it changes nothing and returns `409`. An impatient second click therefore cannot start a second run.

**Reconciler** (immediately at worker start, then every 10 s by default)

- `extracting` with an expired lease: set back to `queued` and re-enqueue. After 3 consecutive expired leases (`expired_leases`; a retry resets it): set to `failed` with the reason.
- `queued` with no job in Redis, or older than a threshold: re-enqueue.
- After `FLUSHALL` and a restart, this alone restores everything. Do not rely on BullMQ stalled-job recovery.
- Use job ids like `versionId:attempt` (or remove completed jobs) so BullMQ does not ignore a re-add.

**Evidence validation**

- Normalize both sides the same way: collapse whitespace runs, unify line breaks. Nothing else.
- Exact substring match on the normalized text. Keep a mapping to original offsets for highlighting.
- No fuzzy matching, no case folding, no partial credit.
- Fails: store `value: null`, `gap_reason: 'evidence_not_found_in_text'`; keep the rejected quote in the run log.
- The value as written must also appear in its own quote (same whitespace normalization); otherwise `value_not_in_evidence`.
- Other gaps: `not_found` (LLM cannot find it), `not_returned`, `duplicate_field`, `evidence_missing`, `evidence_empty`. No text layer fails the whole version (`no_text_layer`).
- Put the document inside delimiters in the prompt and say it is data, not instructions.

## 7. Re-extraction, carry-over, reviews

**Field definitions and value types.** Load the fields per document type from `fixtures/expected-fields.json` (copy it into the shared package or the image); do not hardcode them. The types are `string`, `date`, `money`, `number` and `percent`. Compare values after per-type normalization in `packages/extraction`, so `$4,200.00` equals `4200` and `4,200` for money, dates compare as ISO dates, percents as numbers, strings trimmed with collapsed whitespace. Unit-test each type.

**Carry-over rule:** a new value inherits the review of the same field in the baseline version when its normalized value is equal AND the baseline's evidence quote still appears verbatim in the new version's text. The baseline is the latest earlier version that reached `extracted`. When either side has no normalized form (`normalized_value` is null for a value its type cannot read), compare the whitespace-collapsed raw values instead, so such a value can still be unchanged.

| Case | Result |
| --- | --- |
| Value equal and old evidence still present | New value row; review copied as a `carried_over` review with `carried_from_review_id` |
| Value or evidence changed, old one reviewed | `pending`; `previous_value_id` set so the UI shows the old value and review |
| Old value never reviewed | `pending`, nothing to carry |
| Gap before and gap now | Carry the review if the old gap was reviewed and the reason matches |
| Gap before, value now (or reverse) | `pending`, previous shown |

**Progress counts** are mutually exclusive: `pending`, `approved`, `corrected`, `carried_over`. Document this in the README.

**New version during extraction (queue, in order):**

- Accept the upload; create N+1 as `queued`; move `current_version_id` to it.
- Do not start N+1 until N is `extracted` or `failed`.
- N's results stay in history, marked superseded in the UI.
- If N fails, N+1 uses the latest extracted version before it, or none.

**Review API:** `POST /values/:id/review` takes `{ action: 'approve' }` or `{ action: 'correct', value, note? }`. Reviewing again appends a new row; the latest wins. A gap can be approved ("confirmed missing") or corrected.

**Nothing is deleted.** `GET /documents/:id?version=N` returns version N with its own text, values and reviews.

**Acceptance test:** seed invoice v1, review everything, upload v2, extract. Exactly the two changed fields are `pending`; everything else is `carried_over`. Run several times against the real LLM.

## 8. UI (Vite + React)

- Document list: status, current version, review progress, a clear "needs attention" count.
- Detail view: each value beside its source quote (highlighting is nice to have); approve and correct (value + optional note).
- Gaps visible with their reasons. Carried-over values distinguishable from newly pending. Changed values show the previous value and review.
- Upload a new version; retry on `failed`.
- A reviewer should see what needs attention within five seconds.

## 9. Milestones

Work one milestone at a time. Stop at the end of each one for review and a commit.

**M1. Skeleton**

- [ ] pnpm workspace; Turbo `build`, `test`, `lint`, `typecheck` all do real work
- [ ] Compose: postgres, redis, migrate, api, worker, web start from a clean clone
- [ ] Schema, migrations, idempotent seed of the four version-1 documents
- [ ] `POST /documents`: store, enqueue, `202`; worker claims and writes values using a **fake LLM**

**M2. Real extraction**

- [ ] PDF text parsing; `parsed_text` per version
- [ ] Anthropic client with structured output and zod validation
- [ ] Evidence validator with normalization and offsets; gaps with reasons
- [ ] Prompt and raw response stored; run all four sample documents and read the output

**M3. Reliability**

- [ ] Lease, heartbeat, atomic claim
- [ ] Reconciler at boot and on an interval; retry endpoint; `failed` with a reason
- [ ] Failure drills 1 to 4 (section 10), results noted

**M4. Versions, review, progress**

- [ ] `POST /documents/:id/versions` with in-order queueing (identical files are allowed)
- [ ] Carry-over matcher in `packages/extraction` with unit tests
- [ ] `POST /values/:id/review`, `GET /documents/:id` (with `?version=N`), `GET /documents/:id/progress`
- [ ] Acceptance test: invoice v2 leaves exactly two pending values

**M5. UI**

- [ ] List, detail, approve and correct, gaps, carried-over and changed badges
- [ ] Upload new version; retry; polling only while work is in flight

**M6. Proof and docs**

- [ ] Integration tests with real Postgres and the fake LLM
- [ ] All drills on a clean `docker compose down -v && docker compose up --build`
- [ ] README (section 11)

**M7. Submit**

- [ ] Video recorded (8 to 12 minutes)
- [ ] Session logs scrubbed of secrets and uploaded to a **public** gist
- [ ] Every link checked in an incognito window
- [ ] Submitted at submit.lomilabs.ai by 18:00 UTC on 28 Nov

**Slack rule:** if M3 is not done by Friday night, cut the UI to a minimum. A reliable backend with a plain UI beats the reverse.

## 10. Failure drills and tests

| # | Drill | Expected |
| --- | --- | --- |
| 1 | `docker compose kill worker` mid-extraction, then start it | Lease expires, reconciler requeues, document completes, no duplicates |
| 2 | `redis-cli FLUSHALL` mid-extraction, restart the stack | Reconciler re-enqueues from Postgres; nothing lost or stuck |
| 3 | Click retry twice, or run two workers | Exactly one set of values |
| 4 | Break the LLM (bad key, timeout, malformed output) | `failed` with a reason; retry works after the fix |
| 5 | LLM returns a quote not in the text | That field is a gap; no value stored |
| 6 | PDF with no text layer, or a non-PDF upload | Clean `400` or `failed` with a reason |
| 7 | Upload v2 while v1 is extracting | Follows the documented rule; no corrupt state |
| 8 | Stop Postgres briefly mid-extraction | Nothing lost; recovers |
| 9 | `docker compose down -v && up --build` on a clean clone | Everything starts and seeds with no manual steps |

Add a configurable delay to the fake LLM so there is time to kill things mid-extraction.

**Tests (Vitest, wired through Turbo)**

- Unit, `packages/extraction`: evidence validator (exact, whitespace-only difference, hallucinated quote, empty quote); carry-over matcher (unchanged, value changed, evidence changed, text shifted, gap cases); progress counting.
- Integration, real Postgres and fake LLM: single-winner claim under concurrency; double extraction gives one set of rows; expired lease recovered; flushed Redis rebuilt by the reconciler; upload while extracting; review approve and correct; progress counts add up.
- API: upload validation and `202` response time; `404` for unknown documents; `409` when retrying a version that is not `failed`; version queries return the right text.
- One end-to-end run with the real LLM for invoice v1 to v2. Skipped in CI without a key.

## 11. README outline

1. How to run it and what to click first (upload the revised invoice as v2).
2. Monorepo layout and why.
3. Schema, and how versions, values and reviews relate.
4. Extraction coordination: what lives in Redis, what in Postgres, how they stay consistent when one fails. Include drill results.
5. Evidence validation and the carry-over rule, with edge cases.
6. Open decisions, what was chosen and why (section 3).
7. What was cut for time, and what comes next.
8. At 10,000 documents: pagination and indexes on status and lease, queue concurrency and LLM rate limits and cost, PDFs and text in object storage, a batched reconciler, per-client fairness, read replicas, a proper live-update channel.

## 12. Cut list and risks

Cut in this order: live deployment, quote highlighting, UI polish and filtering, CI workflow, extra document types.

Never cut: failure drills, evidence validation, carry-over, the README, the video.

Risks:

- **LLM nondeterminism breaking the v2 acceptance test.** A forced output schema (no temperature: current models reject it), a carry-over rule that ignores quote boundaries, and several real runs.
- **Compose startup ordering.** Healthchecks and a one-shot migrate service.
- **Running out of time.** Follow the slack rule; submit early.
- **Not being able to explain your own code.** Read every change; rehearse before the video.
