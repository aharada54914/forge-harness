# SQL verification (read 2026-12-23)

Version cells updated 2026-12-25; the behaviour notes keep the read date of this file.

Open this when you choose the tests for a migration, a constraint, a row-level security policy or a long-running DDL.
Everything runs in the digest-pinned sandbox from `SKILL.md`. Engine facts come from official documents, not from a
local run. Recheck every version older than six months.

## Order, cheapest first
1. `forge sql validate`.
2. Static lint, if the project has it: `squawk` (PostgreSQL only) or `sqlfluff lint --dialect <engine>`.
3. Apply all migrations to an empty sandbox. This proves syntax and order, nothing more.
4. Apply the new migration to a sandbox at the previous version **with seeded data** (next section).
5. Constraint, role and row-level security tests, as the application role.
6. Lock test with a second session.
7. Stop halfway, run again.
8. `forge sql verify`, then `forge sql handoff`.

Pin the sandbox to the same major version as production. Online DDL depends on version and edition.

## Seed data that can fail a migration
An empty table accepts every constraint. Seed at least:
- a row with NULL in each column that becomes NOT NULL
- two rows that collide under each new UNIQUE key, also by letter case and trailing space
- a child row without a parent for each new FOREIGN KEY
- the longest, the smallest, the largest and a non-ASCII value for each column whose type changes
- rows of two tenants
- enough rows (100,000 or more) that a table rewrite shows in the timing

The migration must succeed and keep every value, or fail with a clear message **before** it changed anything.
Compare the row count and a checksum of the untouched columns before and after.

## False passes
| It looks green because | Detect it |
|---|---|
| the migration ran on an empty table | print `count(*)` for each altered table before the run; it must be above 0 |
| the test connected as owner or superuser | print the current user inside the test and assert it is the application role |
| `IF NOT EXISTS` skipped the statement | compare the resulting definition; in PostgreSQL the existing index can differ or be `INVALID` |
| the constraint exists but old rows were never checked | PostgreSQL `pg_constraint.convalidated`; SQL Server `is_not_trusted = 0` in `sys.check_constraints` and `sys.foreign_keys` |
| the linter found no files | squawk fails on an unmatched pattern unless `--no-error-on-unmatched-pattern` is set |
| pgTAP `no_plan()` hides tests that never ran | use `plan(n)` and run through `pg_prove`, which sets the exit code |
| the script went on after an error | psql needs `-v ON_ERROR_STOP=1`; sqlcmd needs `-b` |
| the policy test returned zero rows for everybody | assert that the allowed tenant sees its own rows as well |

## PostgreSQL 18
| Change | What happens | Safer form |
|---|---|---|
| most `ALTER TABLE` forms | `ACCESS EXCLUSIVE` lock, which also blocks reads | set `lock_timeout` first, retry later |
| `ADD COLUMN` with a non-volatile default | metadata only | none needed |
| `ADD COLUMN` with a volatile default, an identity or a stored generated column | rewrites the table and its indexes | add the column empty, backfill in batches |
| change of column type | usually rewrites the table | new column, backfill, switch |
| `ADD CONSTRAINT` CHECK, FOREIGN KEY, NOT NULL | scans the table under the lock | `NOT VALID`, then `VALIDATE CONSTRAINT` in a later transaction (`SHARE UPDATE EXCLUSIVE`) |
| `CREATE INDEX CONCURRENTLY` | not inside a transaction block; waits for old transactions; a failure leaves an `INVALID` index | check `pg_index.indisvalid`; drop an invalid index before the retry |
| the same on a partitioned parent | not supported | build per partition, then the parent |

`NOT VALID` for NOT NULL is documented for version 18. Check the target version before you use it.

## SQL Server and Azure SQL
- `ALTER TABLE` takes a schema modification lock (Sch-M). It blocks every session, also those that read only metadata.
- Online index work still needs a short lock at the start and a Sch-M lock at the end. The last one waits for all
  blockers, and new requests queue behind it. `WAIT_AT_LOW_PRIORITY (MAX_DURATION = 1 MINUTES, ABORT_AFTER_WAIT = SELF)`
  avoids that queue for index rebuilds and partition switches. It is not available for online `ALTER COLUMN`.
- Online operations depend on the edition. A developer sandbox can accept what a production Standard edition refuses.
  Print `SERVERPROPERTY('Edition')` in the sandbox and list any difference from production in the handoff.
- Adding a NOT NULL column with a run-time constant default is instant on Enterprise. With `NEWID()`, or on some other
  editions, it updates every row.
- `WITH NOCHECK` leaves old rows unchecked, and it is the default when a disabled constraint is enabled again. Use
  `ALTER TABLE t WITH CHECK CHECK CONSTRAINT c`.
- `XACT_ABORT` is off by default, so one failed statement can roll back alone while the rest commits. Start each
  migration with `SET XACT_ABORT ON;` and test with a failing statement in the middle.
- `LOCK_TIMEOUT` waits forever by default. Set it in the migration session.
- An online index build inside an explicit transaction holds its locks until commit.

## MySQL 8.4 (InnoDB)
- DDL commits the current transaction before it runs, and `ROLLBACK` cannot undo it. One DDL statement is atomic; two are
  not. Put one DDL statement in each migration.
- Always write the algorithm and the lock: `ALGORITHM=INSTANT`, or `ALGORITHM=INPLACE, LOCK=NONE`. The server then fails
  instead of silently choosing a slower way.

| Change | Best algorithm | Concurrent writes |
|---|---|---|
| add or drop a column, set a default, add ENUM members at the end | INSTANT, with limits on row versions and size | yes |
| add a secondary index | INPLACE | yes |
| make a column NOT NULL | INPLACE with a rebuild; needs a strict SQL mode | yes |
| add a foreign key | INPLACE only with `foreign_key_checks=OFF`, otherwise COPY | yes with INPLACE |
| change a column's type, drop the primary key | COPY | **no** |
| convert the character set, add a FULLTEXT index | INPLACE | **no** |

- Online DDL still needs an exclusive metadata lock at the end. One idle transaction that read the table blocks it, and
  the waiting DDL then blocks every new query. Set `lock_wait_timeout` low in the migration session.
- `LOCK=NONE` is refused when the table has `ON ... CASCADE` or `ON ... SET NULL` constraints.
- After you add a foreign key with checks off, search for orphan rows with a LEFT JOIN.
- gh-ost (v1.1.11, 2026-08-17) does not support foreign keys or triggers. Propose it to the human; never run it yourself.

## SQLite
- Foreign keys are off by default and per connection. Run `PRAGMA foreign_keys = ON` and read it back. Inside a
  transaction the pragma does nothing.
- `PRAGMA integrity_check` does not find foreign key errors. Run `PRAGMA foreign_key_check` too.
- For a change that `ALTER TABLE` cannot do: create the new table, copy, drop the old one, rename the new one. The reverse
  order can redirect references. Turn foreign keys off before the transaction and check them before the commit.
- Adding NOT NULL with `ALTER COLUMN` exists only from 3.53.0 (2026-04-09). Check `sqlite_version()` inside the application.

## Row-level security
1. PostgreSQL: superusers and `BYPASSRLS` roles always bypass policies. The table owner does too, unless `FORCE ROW LEVEL
   SECURITY` is set. The test role must be the application role and must not own the table.
2. SQL Server: policies also apply to `dbo` and the owner, but a privileged user can alter or switch off the policy. Check
   `is_enabled = 1` in `sys.security_policies`. A filter predicate does not stop writes. Test block predicates separately.
3. For tenants A and B test: A reads A (rows), A reads B (none), A inserts as B, A moves its row to B, A updates a row of
   B, A deletes a row of B.
4. Test with no tenant set. It must return nothing or fail.
5. Permissive PostgreSQL policies combine with OR, so a new one can open what another closed. Rerun all cases.
6. Constraint checks bypass PostgreSQL row security. A UNIQUE error can reveal that another tenant has a value.
7. With a connection pool, test two tenants one after the other on the same connection.

## Lock test with sessions
1. Session 1: begin, read one row of the table, stay open.
2. Session 2: set the lock timeout to 2 seconds and run the migration. It must fail quickly and leave nothing behind.
3. Session 3: a plain read during step 2 must not wait longer than that timeout.
4. Close session 1 and run the migration again. It must succeed.

## Rerun after a stop
Stop after each statement (end the session, or insert a failing statement), then run the tool again. It must finish, or name
the exact manual step. Record what the migration history table says. A row marked failed is a reason to stop, never to `repair`.

## Mutants worth planting
- Remove `FORCE ROW LEVEL SECURITY` or the `WITH CHECK` part of a policy. One of the tenant cases must fail.
- Drop the `VALIDATE CONSTRAINT` step, or change `WITH CHECK` to `WITH NOCHECK`. The constraint test must fail.

## Tools
| Tool | Version, date | Note |
|---|---|---|
| squawk | v2.77.0, 2026-12-24 | PostgreSQL only; pass `--pg-version`, and `--assume-in-transaction` when the tool wraps files |
| sqlfluff | 4.6.1, 2026-12-17 | exit 0 clean, 1 findings, 2 error; style and parse errors, not lock safety |
| Flyway | 13.15.0, 2026-12-16 | the open source edition has fewer features than the Redgate editions |
| pgTAP | v1.3.4, 2025-10-04 | over a year old; recheck |
| tSQLt | no GitHub release; last push 2026-05-07 | recheck before you propose it |
| testcontainers (npm) | 12.2.3, 2026-12-14 | needs a container runtime on every system |

## Sources
- https://www.postgresql.org/docs/18/sql-altertable.html, `sql-createindex.html`, `ddl-rowsecurity.html`
- https://learn.microsoft.com/sql/t-sql/statements/alter-table-transact-sql, `set-xact-abort-transact-sql`, and
  https://learn.microsoft.com/sql/relational-databases/security/row-level-security
- https://docs.oracle.com/cd/E17952_01/mysql-8.4-en/innodb-online-ddl-operations.html, `innodb-online-ddl-performance.html`,
  `implicit-commit.html`, `atomic-ddl.html`
- https://www.sqlite.org/lang_altertable.html, `foreignkeys.html`, `pragma.html`
- https://github.com/sbdchd/squawk, https://github.com/theory/pgtap, https://github.com/github/gh-ost
