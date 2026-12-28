# Specialist notes

## DDD
Use the project's language. Identify the aggregate that owns each invariant,
check transitions at its public boundary and test rejection without partial writes.
Check event ordering, duplicate delivery and compatibility across bounded contexts.

## SQL
Check types, nulls, constraints and indexes against real query predicates.
Use disposable fixtures to compare row counts, execution plans and concurrent
transactions. Check repeatability, lock duration, backfill and recovery before
destructive DDL. Never run migrations on shared data without explicit permission.

## Cloud
Confirm target account, region and ownership without printing credentials.
Inspect least privilege, network exposure, cost, drift and replacement risk.
For read-only work inspect existing files only. For authorized offline checks
follow the [Bicep](azure.md) or [CDK](aws.md) instructions. Review authorized previews for deletes and rollback. A plan
does not prove deployment success or authorize apply.

[Detailed checks and failure modes](domains-risks.md)
