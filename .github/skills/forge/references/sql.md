# SQL

## Detect
Identify migration order, .sql dialect, engine version, transaction semantics and application role.

## Static checks
Use sqlfluff lint with the matching dialect. Inspect destructive DDL, indexes, constraints and rollback.

## Exercise
On a disposable matching engine migrate both empty and previous schemas seeded with NULLs, duplicates and orphans. Check RLS with a limited role, query plans, locks from a second session, interruption and retry.

## Failure example
A new UNIQUE constraint passes on empty data but rejects case-folded duplicates. Verify rollback and row counts.

## Boundary
No shared writes or live migration without explicit authority. SQLite results cover SQLite only.

## Test design
Follow [verification](verification.md) for coverage planning. Inventory tables, constraints and `*.sql` migration files.
Smoke an empty schema and a migration from the previous version on a disposable engine.
Check constraint invariants as property cases.

[Detailed checks and failure modes](sql-risks.md)
