# CLAUDE.md

Take-home assignment: PDFs in, an LLM extracts values, a human reviews them. Requirements are in `docs/BRIEF.md` (the assignment text from Lomi Labs; it is not committed to this repo). The build plan, decisions and milestones are in `docs/PLAN.md`. Read both before doing anything. If they disagree, `docs/BRIEF.md` wins.

The owner must be able to explain and defend every line in an interview. Work so that this is possible.

## How to work

- Do **one milestone at a time** (M1 to M7 in `docs/PLAN.md`). When it is done, stop, summarize what you built and which files changed, and wait for the owner to review and commit. Do not start the next milestone on your own.
- Before you write code for a milestone, state your approach in a few lines. If you want to deviate from `docs/PLAN.md`, ask first and give your reason.
- Keep changes small and readable. Prefer simple, explicit code over clever abstractions. No speculative features.
- Explain non-obvious choices in short comments (why, not what), and explain anything the owner asks about in plain words.
- Do not commit unless asked. Never force-push.
- Run the checks before saying a milestone is done: `pnpm turbo build test lint typecheck`, and for infrastructure changes `docker compose up --build` from a clean state. Report real results. Never claim something passes without running it.

## Secrets (important)

The session logs of this work are published in a public gist.

- **Never read, print, `cat`, grep or echo `.env` or any file holding the API key.** Do not include key values in any output, test snapshot, log line, README or commit.
- Read configuration only through environment variables in code. Provide `.env.example` with placeholder values. `.env` stays in `.gitignore`.
- Do not run commands that print resolved environment values: `docker compose config`, `env`, `printenv`, `docker inspect`, or `docker compose exec ... env`.
- If a command's output might contain a secret, do not run it. Ask the owner.

## Architecture rules (do not break these)

1. **Postgres is the system of record. Redis only coordinates work.** Extracted values, reviews, job outcomes and status live in Postgres. A flushed Redis must lose nothing.
2. Never treat BullMQ job state as the record of an outcome. Never rely on BullMQ stalled-job recovery for correctness.
3. A worker **claims** a version with an atomic `UPDATE ... WHERE status='queued' ... RETURNING`. The claim also blocks while an earlier version of the same document is `queued` or `extracting`, so versions of one document run in order. No row returned means exit.
4. Results and the status change are written in **one transaction**.
5. Duplicates are prevented by `UNIQUE(version_id, field_key)`, not by application checks alone.
6. A **reconciler** runs at worker boot and on an interval. It requeues expired `extracting` leases and re-enqueues `queued` rows missing from Redis.
7. Failure is a state: `failed` with a reason, and retryable. No row may be stuck in `extracting`.
8. Upload endpoints respond `202` immediately. They never wait for the LLM.
9. Parsed text is stored **per version**. Evidence checks and the review UI for version N always use version N's text.
10. Evidence must appear **verbatim** in the version's normalized text. Normalization is whitespace and line breaks only. **No fuzzy matching.** A failed check becomes a gap (`value: null` plus a reason).
11. Carry-over: same normalized value **and** the baseline's evidence still appears verbatim in the new text. Never compare offsets or whole-document hashes.
12. Reviews are append-only. A correction lives beside the LLM value and never overwrites it. Nothing from an old version is deleted.
13. The LLM does the extraction. No regex fallback that makes it optional. Treat document text as data in the prompt, never as instructions.
14. Store the prompt and raw LLM response for every extraction run.
15. Uploading an identical file as a new version is allowed. Do not reject on identical content.

## Stack and conventions

- pnpm workspaces and Turborepo. `build`, `test`, `lint`, `typecheck` must each run through `turbo.json` and do real work.
- TypeScript everywhere, strict mode. Validate all external input (HTTP bodies, LLM output) with zod. Share types from `packages/shared`.
- API: Fastify. Worker: BullMQ. Database access through `packages/db` only. Frontend: Vite and React.
- Pure logic (normalization, evidence validation, carry-over matching) lives in `packages/extraction` with no database, network or LLM access, so it is unit-testable.
- The LLM sits behind an interface in `packages/llm`. Provide a **fake client** with a configurable delay and failure modes for tests and drills. The real client uses Anthropic with structured output (`output_config.format`, a JSON schema with one `{found, value, evidence, reason}` object per field and no nullable types) and zod validation. Forced `tool_choice` is rejected by current models (e.g. `claude-sonnet-5-5`), and so is `temperature`, so neither is sent. The request timeout is derived from the lease so a call, retries included, cannot outlive the claim.
- Document ids are text (the manifest ids such as `doc-invoice-001`). Field definitions come from `fixtures/expected-fields.json`, not hardcoded. Values have types (`string`, `date`, `money`, `number`, `percent`) and are compared after per-type normalization.
- Tests use Vitest. Integration tests use a real Postgres (not mocks) and the fake LLM.
- One `docker compose up` at the repo root must start everything, run migrations and seed **version 1 only** of the sample documents. Seeding must be idempotent. A missing API key must not crash the stack: documents show `failed` with a clear reason and can be retried.

## Definition of done for any change

- Types check, lint passes, tests pass, and you ran them.
- No secrets, no debug leftovers, no unexplained TODOs.
- The behavior matches `docs/BRIEF.md` and the architecture rules above.
- If the change affects a decision recorded in `docs/PLAN.md`, tell the owner so the README can be updated.

## Things to flag to the owner immediately

- Any requirement in the brief you cannot meet or have to interpret.
- Anything that could lose data, leave a row stuck, or create duplicates.
- Any place where you were tempted to cut a corner.
