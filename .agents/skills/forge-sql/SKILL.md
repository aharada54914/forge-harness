---
name: forge-sql
description: SQL contract and migration safety for PostgreSQL, SQL Server / Azure SQL and MySQL — validate db/sql-contract.yaml, enforce expand-contract destructive-DDL rules, prove gate sensitivity with planted mutants (role, constraint, RLS, PII), and hand off production application via a structured bundle. Use for any schema, migration, query, RLS or data-patch change.
license: Apache-2.0
compatibility: Node.js >= 24.22.3; Docker or OCI runtime for isolated sandbox verification
metadata:
  pack: pack-sql
  version: 6.0.0
---

# forge-sql

Local agents touch only digest-pinned, synthetic-data sandbox containers. Production and
shared databases are an irreversible boundary: stop at `forge sql handoff`.
Open `references/verification.md` before you test a migration, lock, constraint, rerun or row-level security policy, or trust a green result.

## Contract first
1. Keep `db/sql-contract.yaml` (schema `forge-sql-contract/v1`) beside the migrations.
   - Exact engine family/version; `target_product` must match the engine
     (no Azure SQL for PostgreSQL, no Aurora for SQL Server).
   - `sandbox.container_image` pinned with `@sha256:<64 hex>`.
   - `compatibility.phase`: `none | expand | backfill | contract`
     (`contract` requires `predecessor_expand_ref`).
2. `forge sql validate [--contract db/sql-contract.yaml] [--migrations db/migrations]`

## Destructive DDL rules
- `DROP COLUMN`, `DROP TABLE`, `ALTER COLUMN ... TYPE`, `RENAME`, `NOT NULL` without default
  are forbidden in `expand`, `backfill` and `none` phases → FAIL with split guidance:
  Expand PR → backfill → Contract PR.
- PostgreSQL `CREATE INDEX` without `CONCURRENTLY` fails under `online-concurrent`.
- Never use `repair`, `clean`, `baseline` or unconditional down migrations to hide errors.

## Planted-mutation calibration (`mutation_check_ref`)
JSON Lines: `{"id","category","target","expected_failing_test"}` with category in
`role | constraint | rls | pii | execution-limits`.
- `role` and `execution-limits`: always required (except `query-only`).
- `constraint`: one per declared NOT NULL / CHECK / UNIQUE / FOREIGN KEY.
- `rls`: required only when tenant-scoped (TenantScoped aggregate or `security-rls`);
  tenant-scoped without RLS / security policy / tenant view fails as a missing control.
- `pii`: required only when PII / Secret / Financial aggregates are referenced;
  missing encryption / masking / column grants fails as a missing control.
- Impossible mutants (RLS on a non-tenant table) are never demanded.

## Hand-off
- `forge sql handoff` writes `.forge/evidence/sql/handoff-<sha>.{json,md}`: artifacts SHA-256,
  mutation summary, stop conditions, and the explicit split between
  "verified in local isolated container" and "not yet verified in the real environment".

## Exit codes
`0` pass · `1` contract/DDL/mutation failure · `2` blocked (missing sandbox, unpinned image) ·
`3` unknown DB state — observe before any retry.
