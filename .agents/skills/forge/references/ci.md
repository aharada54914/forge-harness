# CI workflows

## Detect
Locate .github/workflows, composite actions, GitLab pipeline files and trigger filters.

## Static checks
Use actionlint for GitHub Actions and configured zizmor. Inspect pinned actions, job permissions, expression interpolation and fork inputs.

## Exercise
Exercise scripts with a successful fixture and a failing child process. On an authorized PR inspect job names, matrix results and logs for the exact SHA. Confirm required jobs actually ran.

## Failure example
A skipped matrix leg or a pipe through tee hides a failed test. Check the upstream exit and required status.

## Boundary
Keep untrusted code away from secrets, write tokens and privileged runners. Never execute PR code under pull_request_target or rerun deployments without permission.

For workflow risks see [workflow checks](scripts/workflows.md).
