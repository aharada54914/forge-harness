# Ruby

## Detect
Inspect Gemfile.lock, .ruby-version, spec and test directories.

## Static checks
Use ruby -c on changed files and configured RuboCop.

## Exercise
Run bundle exec rspec with a recorded seed or the existing Minitest task. Replay the seed and check a request through the application router.

## Failure example
A leaked global timezone makes a date test depend on order. Reverse the pair and compare.

## Boundary
Check the test database target before booting Rails or running tasks.

## Test design
Follow [verification](verification.md) for coverage planning. Inventory routes with `rails routes`.
Smoke request specs and system specs for each in-scope route or screen.
Use an installed property-based tool when present. Never install a missing tool.
