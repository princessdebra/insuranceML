# Phase 3 plan: data layer, scaling and operations

Status: **proposal, nothing implemented.** Branch `hardening/phase-3` (cut from `hardening/phase-2b`). Written for review and approval before any Step B/C/D code.
Everything below is based on the code and a freshly initialised database, not on production (the devserver is off limits, so production data volume, schema drift and SQLite version are **unknown** and are listed as questions).

---

## 0. Decisions block: your five answers were left blank, so these are my proposed defaults

| Decision | Proposed default | Why | Needs your answer? |
|---|---|---|---|
| PostgreSQL | **Managed PostgreSQL 16**, same region/network as the API, daily automated backups + PITR | Backups/failover are the point of this phase; self-hosting makes us the DBA | yes: managed vs self-hosted, and where |
| Object storage | **S3-compatible API via `boto3`** (works against AWS S3 *and* MinIO unchanged) | Keeps the residency choice open | yes: which, and the data-residency answer (Kenya DPA) |
| Redis | **One small instance with AOF persistence**, private network only; the app must still work (degraded) if it is down | Rate limits, WS fan-out, short-TTL cache are all reconstructible | yes: available or provision? |
| Data volume (assumption) | ~1,000 claims/month x ~6 photos x ~3 MB + ~2 docs = **~20 MB/claim, ~20 GB/month, ~240 GB/year** of blobs; metadata stays in the low GB | Only the blobs are big; this is why storage moves *first* (section 5) | yes: real numbers |
| Maintenance window | Target **<= 2 h** for the PostgreSQL cutover, **achievable only because blobs are moved beforehand** | See section 2.5 | yes: what is actually available |

---

## 1. What the code actually contains (inventory)

| Fact | Value | Where it matters |
|---|---|---|
| Tables on a fully initialised DB | **54** (34 `database.py`, 14 `migrate.py`, 6 hub, 7+2+3+5 reserving, 3 `auth.py`, 3 `seed_claims_db.py`; some overlap) | No single place defines the schema (section 2.3) |
| `AUTOINCREMENT` tables | **19** | identity columns + sequence reset |
| BLOB columns | **3**: `claim_photo_files.file_data`, `claim_documents.file_data`, `claim_tracking_data.file_data` (+ videos on local disk: `claim_videos/`, `output_videos/`, path in `claims.simulation_video_path`) | object storage |
| Triggers | **3** (the `public_id` triggers I added in Phase 2, using `randomblob`/`hex`) | rewrite for PG |
| Declared types | TEXT 308, INTEGER 76, TIMESTAMP 46, REAL 32, DATE 6, BOOLEAN 3, BLOB 3 | SQLite stores whatever you give it; PG will not (section 2.2) |
| JSON-ish TEXT columns | 14 (`claims.analysis_result`, `physics_result`, `ai_rol_records.evidence`, ...) | keep as TEXT first |
| Declared foreign keys | 17; **enforced since Phase 1** (`foreign_keys=ON`) | order of load, validation |
| SQLite-specific SQL | `INSERT OR REPLACE` x5, `INSERT OR IGNORE` x5, `lastrowid` x10, `PRAGMA` x8, `executescript` x6, `randomblob` x2, `datetime('now', ...)`/`strftime`, `LIKE` x15, `?` placeholders everywhere, `sqlite3.Row` index+name access, ~111 direct `sqlite3.` references | the real cost of Postgres is this code, not the data |
| Claim ID generation | `COUNT(*)+1` then probe loop (`database.py:1519`): racy under concurrent writers | fix in B6 *before* PG (PG is read-committed, not single-writer) |
| Claim "status" | there is **no `claims.status`**; status lives in `claim_assignments.status` + `claim_status_history`; injury cases have their own state machine | where optimistic locking goes (B6) |
| Local tooling | **no Postgres, Docker, Redis or MinIO installed**; Python 3.12 / SQLite 3.49.1 (so `RETURNING` works locally; the server's SQLite version is unknown) | how Step C is tested (section 8) |

---

## 2. SQLite -> PostgreSQL

### 2.1 Approach: a thin compatibility layer, not an ORM

The app is ~30k lines of hand-written SQL against `sqlite3`. Rewriting it onto SQLAlchemy ORM would touch everything and is the highest-risk option. Proposal:

* **One `db` module** exposing the same surface the code already uses (`get_connection()` context manager, `conn.execute/cursor/commit`, rows readable by **both index and name**, `lastrowid`), backed by either `sqlite3` or `psycopg` (v3) + `psycopg_pool`, chosen by `DATABASE_URL`.
* The adapter translates `?` -> `%s` (and escapes literal `%` in SQL text), wraps rows in a `Row` with `sqlite3.Row` semantics, and gives `lastrowid` via `RETURNING` for the 10 call sites that need it.
* **SQLAlchemy stays metadata-only** (already pinned 1.4.50 + Alembic 1.13.1): it *describes* the schema for Alembic; runtime stays raw SQL.
* Dialect-specific statements are fixed **at their call sites** (about 40 places), not magically translated: a helper for "now minus N days", explicit `ON CONFLICT` upserts, `ILIKE` where case-insensitive search is intended.

### 2.2 Schema/SQL conversion issues and handling

| Issue | SQLite today | PostgreSQL | Handling | Risk |
|---|---|---|---|---|
| Autoincrement | `INTEGER PRIMARY KEY AUTOINCREMENT` (19 tables) | `BIGINT GENERATED BY DEFAULT AS IDENTITY` | baseline DDL; **`setval` every sequence to `max(id)` after data load** | forgetting this causes duplicate-key errors on first insert after cutover; the verify step asserts it |
| Triggers (`public_id`) | `AFTER INSERT` trigger with `randomblob` | no trigger needed: column `DEFAULT replace(gen_random_uuid()::text,'-','')` (PG13+) | app also supplies `public_id` explicitly (needed for object-storage keys, section 3) | low |
| Type leniency | a column declared INTEGER/TIMESTAMP can hold text, `''`, or mixed formats | enforced | **pre-flight type audit** per column (non-numeric in INTEGER, unparseable timestamps, over-long values) producing a report; nothing is "fixed" silently | **highest data risk**: unknown prod data may violate types |
| Timestamps | `TEXT 'YYYY-MM-DD HH:MM:SS'`; mix of `CURRENT_TIMESTAMP` (UTC) and Python `datetime.now()` (local, naive) | `timestamp without time zone` | keep naive, **no timezone "fix"** during migration (pre-existing inconsistency, flagged in the report); register psycopg loaders so timestamps still come back as **strings**, keeping every JSON response byte-identical | low if loaders are tested |
| Booleans | `BOOLEAN` declared x3, stored 0/1 | boolean would break `= 1` comparisons | map to `SMALLINT` | low |
| Floats/money | `REAL` x32 (e.g. `estimated_cost`); reserving money is already integer minor units | `DOUBLE PRECISION` (not 4-byte `real`) | preserve precision; moving cost fields to `NUMERIC` is a separate, later change | low |
| JSON columns | TEXT written with `json.dumps` | | keep `TEXT` (no behaviour change); `JSONB` is an optional later optimisation | none |
| Case sensitivity | `LIKE` is case-insensitive for ASCII | `LIKE` is case-sensitive | review the 15 `LIKE` sites; use `ILIKE` where search is intended (names, locations) | medium: silent behaviour change |
| `INSERT OR REPLACE` x5 | deletes+reinserts: **new rowid/public_id** | `ON CONFLICT ... DO UPDATE` keeps the id | per-site rewrite; photo/document re-upload keeps its id (an improvement, but a behaviour change to note) | low |
| `INSERT OR IGNORE` x5 | | `ON CONFLICT DO NOTHING` | per-site | low |
| `lastrowid` x10 | | `RETURNING id` | adapter | low |
| `PRAGMA` x8, `executescript` x6 | | n/a | removed from PG path; replaced by migrations | low |
| Date functions | `datetime('now','-30 days')`, `strftime` | `now() - interval`, `to_char` | one helper | low |
| Placeholders | `?` | `%s` | adapter; escape literal `%` in SQL | medium: LIKE patterns with `%` literals |
| **Single-writer assumption** | SQLite serialises writers, so read-modify-write races are *invisible* | READ COMMITTED: races are real | **audit task:** every `SELECT ... then UPDATE/INSERT` sequence (claim IDs, thread creation, workload counters, idempotent seeds); rely on UNIQUE constraints and atomic `UPDATE x = x + 1` | **the subtle one**: tests on SQLite will not find it |
| Fresh-DB FK ordering | `policy_drivers` inserted before `policies` exists (found in Phase 1) | FK violations are hard errors | baseline creates tables in dependency order; demo/seed data moves out of startup into seed scripts | low |
| Reserving DB handle | separate `connect()`/`set_db_path` | | route through the same pool | low |

### 2.3 Alembic baseline (Step C1, prerequisite for PG)

* **Source of truth today is scattered** (5 modules + `migrate.py` + startup `ALTER TABLE` loops + data seeding inside `init_database`). The baseline is generated by **reflecting a fully initialised database**, then hand-reviewed into one `db_schema.py` (SQLAlchemy Core `Table` metadata) that Alembic uses for both dialects.
* Baseline migration `0001_baseline` creates everything (incl. `claim_assignments`, `assessors`, `members` which only `migrate.py` creates today, and all `auth_*` tables). **Existing databases are `alembic stamp`ed at `0001`, never re-created.**
* New columns/tables in this phase (version, storage keys, idempotency, resets, links, counters, audit) are `0002+`.
* Startup `ALTER TABLE` loops and in-app schema creation are removed; **migrations run as a deploy step**; the app refuses to start if the DB is not at head.
* **Drift risk:** production may have columns/tables the repo doesn't define (or lack some it adds at startup). I can't see it. Deliverable: `tools/schema_diff.py`, which *you* run against a copy of the production DB (`sqlite3 prod.db .schema` is enough); its output must be clean (or reconciled) before the baseline is trusted.

### 2.4 Data migration script (`tools/sqlite_to_pg.py`)

1. **Pre-flight (read-only):** `PRAGMA foreign_key_check`, orphan scan, the type audit above, duplicate-key audit under PG rules, row counts. Stops with a report if anything is non-clean.
2. Create the schema on an empty PG with `alembic upgrade head`.
3. Copy tables **in FK dependency order** with `COPY` in batches; BLOB columns are skipped if already moved to object storage.
4. Reset all identity sequences; validate FK constraints.
5. **Verify:** (a) row count per table; (b) per-table **checksum** = SHA-256 over a canonical serialisation of rows ordered by primary key (BLOBs represented by their SHA-256 / storage key); (c) 1% random deep row comparison; (d) sequence check; (e) one sample claim fetched through the real API on both backends and diffed.
6. Idempotent and resumable (per-table completion markers), `--dry-run`, machine-readable report, non-zero exit on any mismatch.

### 2.5 Cutover and rollback (rehearsed, never first-time in production)

**Why the window is short:** blobs are moved to object storage and `file_data` is dropped *before* cutover (section 3), so the DB being migrated is megabytes-to-low-GB and the copy is minutes, not hours.

Runbook outline (full version delivered in Step C with timings from rehearsals):
* **T-7 d:** 3 full rehearsals on a copy of production (script timings, verify report clean, API smoke suite on PG).
* **T-1 d:** final blob pre-migration (online, resumable); freeze deploys.
* **T0:** maintenance mode (nginx 503 page; API stopped) -> `sqlite3 .backup` -> `sqlite_to_pg.py` -> verify -> point `DATABASE_URL` at PG -> start API -> read-only smoke tests, then one admin canary write -> open traffic.
* **Rollback A (before traffic is reopened):** switch config back; the SQLite file is untouched, **zero data loss**.
* **Rollback B (after writes landed on PG):** a go/no-go checkpoint at +2 h. Before it: stop, export rows created/updated since T0 back with `tools/pg_to_sqlite.py` (tables carry `created_at`/`updated_at`; I'll prove coverage per table), switch back. After it: **roll forward only** (fix on PG; PITR restore available). I will not claim a clean rollback after meaningful new writes.
* **Dual-run:** deliberately *not* a long-lived dual-write (high risk, no benefit at this size). The risk is retired by rehearsal + read-only SQLite fallback.

**What happens to the SQLite file:** never deleted by us. After cutover it is made read-only (`chmod 400`), an encrypted offline copy goes to backup storage, the app **refuses to open it read-write when `DATABASE_URL` is set** (guard + test), and deletion is a separate decision for you after a retention period (proposal: 90 days).

---

## 3. Evidence blobs to object storage

### 3.1 Design

* **`BlobStore` interface** (`put`, `get`, `stream`, `delete`, `exists`) with two backends: filesystem (dev/tests) and S3-compatible (`boto3`; AWS or MinIO).
* **Key layout** (opaque, no PII, no filenames): `evidence/{photo|document|tracking}/{public_id[0:2]}/{public_id}` and `videos/{public_id}.mp4`. The existing 128-bit `public_id` (Phase 2) becomes the object key, so the key reveals nothing.
* **DB columns** (migration `0002`): `storage_key`, `sha256`, `size_bytes` on the three evidence tables and `video_key` on `claims`. `file_data` becomes nullable and is dropped last.
* **Write path:** validate (Phase 1 upload helper) -> sha256 -> **object first, row second** -> a janitor deletes objects with no row after 24 h (a failed insert or an `INSERT OR REPLACE` leaves an orphan; the opposite order would leave dangling rows, which is worse). The app supplies `public_id` itself so the key is known before insert.
* **Read path:** **unchanged ownership check** (`access_control` resolvers), then the handler **streams** from the store. Recommendation: stream through the API (no frontend change, the Phase 2b blob-fetch UI keeps working, every read passes through the audit hook of Step D). Pre-signed URLs only if video bandwidth becomes a problem; the plan for that is a 60-second URL issued *after* the ownership check, never in a list response.
* **Videos** are files on local disk today (`claim_videos/`, `output_videos/`; the renderers write them, out of scope to change). Their *serving* moves to storage: an upload step after render (hook at the one place the path is saved) plus `video_key`; the writer code is not modified.
* **Security:** private bucket, no public ACLs, TLS only, server-side encryption (SSE-S3/KMS), an app credential limited to `put/get/delete` on the `evidence/` and `videos/` prefixes, secrets from env.

### 3.2 Migrating existing blobs (`tools/blobs_to_storage.py`)

Resumable, batched by id: for each row with `file_data` and no `storage_key` -> upload -> verify (size + SHA-256 on read-back) -> set `storage_key`. **Nothing is deleted in this pass.** Reads are dual-mode (key if present, else the blob), so the app works throughout. A separate, explicitly approved `--purge-blobs` pass nulls `file_data` after a full verification report; reclaiming SQLite file space (`VACUUM`) is a later, offline step.

### 3.3 Backup implications

* DB backups shrink to the metadata (MB-GB): `backup.sh` keeps working unchanged for SQLite; PG uses managed PITR/`pg_dump`.
* **Object store needs its own protection:** versioning enabled, a replica/offsite copy (`rclone`/bucket replication), lifecycle rules. Objects are immutable and keys unique, and the janitor deletes only unreferenced objects older than 7 days, so *any* DB restore (even to an older point) references only objects that still exist.
* `RESTORE.md` is updated: restore DB -> point at the same bucket -> run the reference-integrity check script (every `storage_key` exists).
* Not covered by backups today and flagged: `cv/models/**/*.pt`, secrets.

---

## 4. Redis

| Use | Today | Redis design | If Redis is down |
|---|---|---|---|
| Rate limiter | per-process sliding window (`http_hardening.py`) | atomic Lua sliding window keyed `rl:{bucket}:{ip}` | **fail-open to the local limiter** (logged), configurable |
| WebSocket fan-out | `ConnectionManager` dicts (`repair_shop_hub.py`) | pub/sub channel per `(role, uid)`; each worker subscribes while it holds a local socket for that user; `send()` publishes | local-worker delivery only; messages are already persisted in DB and refetched on reconnect, the bell polls |
| Presence/"viewing" (`online()`, `viewing()`, used to suppress notifications) | local sockets/focus | short-TTL keys refreshed by the existing 25 s ping | treated as "not viewing" (extra notification, never a lost one) |
| Auth user lookup (one DB read per request) | none | `authu:{user_id}` -> `(token_version, active, must_change)`, TTL 30 s, **explicitly deleted** on password change/reset/revocation/disable/refresh-reuse | straight to DB |
| Idempotency keys | n/a | **DB table** (durable); Redis only for a short in-flight lock | DB only |
| WS tickets, lockout counters, reset tokens | DB | **stay in DB** (atomic, durable, security-critical) | n/a |
| Terrain cache | in-process | leave (harmless, per-worker) | n/a |

Rule: **Redis is never the source of truth for anything security-critical.** A failed cache invalidation is bounded by the 30 s TTL, and that bound is documented.

---

## 5. In-process state that remains (AI pipeline; **not changed**, listed as requested)

| State | Where | Why it matters for >1 worker |
|---|---|---|
| Analysis runs as `BackgroundTasks` inside the web process (`_process_*_background`, `ClaimOrchestrator`) | `routes.py`, `service.py` | tied to the worker that took the request: lost on restart/deploy; **no concurrency cap**, so N workers = N x unbounded parallel analyses against one GPU gateway |
| Resident ML singletons per process: damage/parts/vehicle YOLO (`_model`), Whisper models | `damage_detector`, `parts_segmenter`, `vehicle_detector`, `speech_to_text` | **RAM x workers** (Whisper small.en alone is ~0.5-1 GB); slow worker start |
| Default thread pool (`asyncio.to_thread`) for blocking LLM/vision calls | many `service.py` sites | more workers = more simultaneous gateway calls |
| Video render subprocess (node + ffmpeg, up to 900 s) in request context | `marine_video`, `render_simulation_video` | CPU contention per worker |
| `PolicyCoverageChecker`, `get_engine()` singletons | `main.py`, physics | stateless; fine |

**Recommended topology:** raise API workers to **2** (not 4) once Redis + Postgres pooling are in, accepting 2x model RAM, because the real fix (separate analysis workers with a queue and a concurrency cap) is out of scope. This is stated as a remaining risk in the report.

---

## 6. Step B designs (quick fixes)

| # | Design | Decisions/dependencies | Risk |
|---|---|---|---|
| **B1 O3** | **Delete** `POST /api/system/ensure-ollama-ready`, `devserver_watchdog.py` and the `paramiko` dependency (and the `DEVSERVER_PASSWORD` setting). Evidence: `ollama_client.py` already proxies everything to the XeAI gateway, so the Ollama watchdog is legacy. Frontend: the three chatbot pages call `ensureOllamaReady`; that call is removed (small frontend change). | confirm the Ollama tunnel/container is truly unused | low |
| **B2** | `ENVIRONMENT=production` -> startup validation: `AUTH_JWT_SECRET` set, >=32 chars and not a placeholder; `ALLOWED_HOSTS`/`CORS_ALLOW_ORIGINS` contain no `*`; `ENABLE_API_DOCS` off; `AUTH_ENFORCEMENT=enforce`; `RATE_LIMIT_ENABLED` on; bcrypt rounds >= 10. No ephemeral secret in production. | | low (it can only make a bad deploy fail loudly) |
| **B3** | `send-message`: recipient must be a party **of that claim** (member email, assigned assessor, shop on the claim) or a staff address on `STAFF_EMAIL_DOMAINS`; anything else -> 422. Also fixes **unescaped HTML in the body** (`<p>{line}</p>`), adds a per-claim send log and a rate limit. | needs the staff domain(s) | low |
| **B4** | Password reset: `auth_password_resets` (hashed token, 30 min, single use); `POST /auth/password-reset/request` returns the **same 202 body and timing** whether or not the account exists (send done in the background); per-IP + per-account rate limits; `confirm` sets the password, marks the token used, **revokes all sessions**. Admin-initiated reset **sends the same link** instead of returning a password; if the user has no email, a one-time display with `Cache-Control: no-store`, never logged. Frontend: `/forgot-password` and `/reset-password` for all 7 portals. | **email address per role**: members/analysts/assessors/SIU/shops have one; **actuaries and admins have none today** | medium (it is a new attack surface; the same-response and revoke-all tests must be proven non-vacuous) |
| **B5** | Email links `.../member/claim/{claim_id}?member_id=..` become `.../l/{opaque token}`: a random 128-bit value stored hashed with expiry and claim reference. The link **still requires sign-in** (Phase 2 decision); after sign-in an *authenticated* `GET /api/links/{token}` returns the claim only if the user may access it. An unauthenticated visitor learns nothing (no member id, no claim id). | confirm "no magic-link login" | low |
| **B6 D2** | Claim IDs from an atomic counter (`id_counters`, `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`, same SQL on both engines) with retry on unique violation; `version INTEGER NOT NULL DEFAULT 1` on `claim_assignments` (status owner) and `claims`; transitions use `UPDATE ... WHERE id=? AND version=?`, **409** with the current version on conflict; `ETag`/`If-Match` on the relevant endpoints (**optional at first** for compatibility, then required). Frontend must send the version it read. | where the "claim status" lives (section 1) | medium (changes the mutation contract) |
| **B7 Q1** | `Idempotency-Key` header on claim-creation/submission endpoints (`/create-claim`, `/api/analysis/member|assessor|repair-shop`): table keyed by `(principal, key)` with a request hash, in-progress state, stored response replayed on retry, 24 h TTL; mismatching payload -> 422. Circuit breaker (threshold, open, half-open) + retry with exponential backoff and jitter for **non-AI** outbound calls (email, OpenTopography). Email behind an `EmailSender` interface (SMTP today; transactional provider added). Frontend generates a key per submission. | **email provider choice + domain (SPF/DKIM/DMARC) + API key**; I can only test against a fake | medium |

---

## 7. Order, dependencies and risk

Recommended order (differs slightly from the brief, with reasons):

1. **B2, B1** (tiny, independent) -> **B3, B6, B7, B5, B4** in that order (B6 must precede PG; B4 is the largest).
2. **C1 Alembic baseline** (everything else depends on it).
3. **C4 Object storage, while still on SQLite**: shrinks the DB first, so the PG migration and cutover window become small. This reordering is the single biggest risk reduction in the plan.
4. **C2 SQL paging/indexes** (done on SQLite *and* validated on PG).
5. **C3 PostgreSQL + cutover** (highest risk; rehearsals first).
6. **C5 Redis + workers**, then **Step D** (audit log depends on the storage/stream endpoints).

| Step | Size | Biggest risk | Rollback |
|---|---|---|---|
| B1-B3 | S | frontend call removal (B1) | revert commit |
| B4-B7 | M each | contract changes the frontend must follow; B4 security surface | flags/optional params first; revert |
| C1 Alembic | M | schema drift vs production | not applied to prod until `schema_diff` is clean; `stamp`, never re-create |
| C4 storage | L | orphan/dangling objects; unknown real volume | dual-read keeps blobs until purge is approved |
| C2 paging | M | JSON-derived analytics can't be pure SQL | keep old path behind a flag until EXPLAIN evidence is in |
| **C3 PG** | **L-XL** | type leniency in real data; hidden single-writer races; unknown prod schema | runbook rollback A/B (section 2.5) |
| C5 Redis | M | pub/sub semantics, cache invalidation | local-fallback paths + env switch |
| D | M | encryption key handling | proposal only |

Top risks: (1) real data violating PG types, (2) read-modify-write races invisible on SQLite, (3) production schema drift, (4) email deliverability for resets, (5) PG/Redis/S3 can't be run locally without extra tooling, (6) AI pipeline memory x workers, (7) every contract change needs a matching frontend change.

---

## 8. Verification protocol (applies to every step)

* **Security tests must be proven non-vacuous.** Each new security/control test ships with a recorded *negative run*: the protection is removed (a reversible patch kept under `tests/sabotage/`, applied by `tools/prove_not_vacuous.py`) and the test is shown to **fail**; results go in the report (test, sabotage, failed-as-expected yes/no). Route-walking/enumeration tests also assert a minimum count (the Phase 2 lesson).
* **Both dependency sets** (old pinned-by-hand and the pinned `requirements.txt` set) run the full suite after each step, and any regression is reported.
* **Two database backends:** the suite runs on SQLite; from C3 it also runs on PostgreSQL. Because nothing is installed locally, I propose `pgserver` (pip, bundles Postgres binaries; Windows support to be verified at the start of C3), `moto` for S3 and `fakeredis`/`redis` for Redis. If `pgserver` does not work here, **I will need a Postgres instance from you** (or Docker, which is otherwise Phase 4).
* **Frontend:** every contract change updates the portals on a `phase-3` frontend commit and the Vitest/live/browser suites from Phase 2b, with the QA backend extended for the new endpoints.

---

## 9. Step D (preview, proposals only)

Access-audit log (append-only `access_audit`: who, role, action, resource, claim, IP, user agent, request id, outcome; hooks on claim, document, photo and video reads; 24-month retention proposal; async batched writes). Encryption candidates, in priority order: `members.bank_account`, national-ID numbers and OCR-extracted ID fields, ID-document/ID-photo objects (envelope encryption, per-object data key, master key in a KMS/secret manager; blind-index HMAC columns where lookups are needed), phone/email last. Retention-policy draft and a Data Protection Act 2019 checklist (lawful basis/DPIA incl. the automated-decision provisions, ODPC registration, 72-hour breach notice, data-subject requests, cross-border transfer and the **LLM gateway/processor agreement**, consent for voice recordings, retention/deletion). Delivered for your review in Step D, not decided.

---

## 10. Open questions (please answer; defaults in section 0 apply to anything left blank)

**Blocking for Step C**
1. **PostgreSQL:** managed or self-hosted, where, and who provides the instance for rehearsals (and a copy of production data/schema for `schema_diff` and rehearsals)?
2. **Object storage:** AWS S3 or MinIO? Any **data-residency** requirement (Kenya) that rules out an offshore region?
3. **Redis:** exists, or should I specify it for you to provision?
4. **Real numbers:** claims/month, photos/claim, current size of `claims_database.db` and of `claim_videos/`.
5. **Cutover window** you can really get, and whether you can **rehearse on a production copy**.
6. **Local test infrastructure:** OK to use `pgserver`/`moto`/`fakeredis` (pip-installed into a scratch venv), and may I ask you for a Postgres instance if `pgserver` doesn't run on this Windows machine?

**Blocking for Step B**
7. **Email provider** for transactional mail (SES / Postmark / SendGrid / other) and who owns the sending domain (SPF/DKIM/DMARC)? Until then I implement the interface and test with a fake.
8. **Password reset email source:** actuaries and admins have **no email on file**. Add an email column (admin-managed), or keep reset admin-only for those two roles?
   **DECIDED (user): add an email column.** Implementation note for B4: nullable `email` on `reserving_users` and on the admin table (Alembic migration in C1; until then an idempotent `ALTER TABLE ... ADD COLUMN`), set by an admin-only endpoint, validated and lower-cased, unique where not null. Self-service reset stays disabled for any account with no email (admin-initiated reset remains the fallback), and the reset response never reveals whether an email exists.
9. **Staff email domain(s)** for the `send-message` allow-list (e.g. `@oldmutual.co.ke`)?
10. **Signed links (B5):** confirm they stay **login-required** (opaque random token, no magic-link sign-in). OK?
11. **Optimistic locking (B6):** `version` on `claim_assignments` + `claims` with `If-Match` **optional first, required later**. OK? And is `claims` really meant to have no single status column?
12. **B1:** confirm the Ollama container/tunnel and `devserver_watchdog` are no longer needed (everything goes through the XeAI gateway), so I may **delete** them and the `paramiko` dependency.

**Process**
13. The production **SQLite version** and Python version on the server (affects `RETURNING` fallback and wheels).
14. Is a 90-day read-only retention of the old SQLite file acceptable?

---

*I have not started Step B or C. After you approve (or amend) this plan I'll start with B2/B1 and report after each step.*
