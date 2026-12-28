# Browser UI

## Detect
Find Playwright config, frontend routes and HTML entry points.

## Static checks
Check the existing accessibility lint and production build.

## Exercise
Use Playwright to submit twice, delay an earlier response and check persisted state after reload. Include keyboard and narrow viewport checks.

## Failure example
A stale response overwrites a newer search. Force reversed completion and assert the visible result.

## Boundary
Use local synthetic accounts and redact traces. Never capture a real user session.

## Coverage
Follow [verification](verification.md). Inventory the route table as the denominator.
Keep the Browser test order. Pin or stub images, external assets, animations and dev overlays before visual or E2E runs.
Keep existing UI property tests. Run `npx --no-install playwright test` when that harness is already present.

## Further recipes
- [accessibility](web/accessibility.md)
- [recipes](web/recipes.md)
- [tools](web/tools.md)

## Browser test order

1. List routes by role. Run a smoke check on every in-scope page for load errors
   and the primary control. Use visual comparison with stable data, fonts and
   viewport. Inspect differences before updating a baseline.
2. Drive critical cross-page journeys through completion, failure and recovery.
   Label local mocked API runs separately from authorized live integration.
3. Add detailed browser checks for focus, rendering and navigation. Test API
   behavior at the integration layer and pure logic with boundary inputs.
   Keep the first failure trace, rerun in isolation and report flaky results
   even if a retry succeeds. Remove secrets from saved evidence.
