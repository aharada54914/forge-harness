# playbooks.suite

Playbooks unit checks and host-skill publication.

## Sub-features

- playbooks.suite: Playbooks tests pass and `--write` publishes host `verify-<app>` skills

## How to get to it (user POV)

- From `extensions/forge-playbooks`, run the package test script.

## Driving it with npm test

Preconditions: Playbooks dependencies installed with `npm ci --ignore-scripts`.

- Run `npm test` and observe the pass count and exit status.

## Gotchas

- A generated draft is unverified until this journey has been driven once.
- Do not weaken the journey to make it pass.
- This journey checks Playbooks tests. It does not replace `install.host`.
