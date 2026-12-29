# skill.bundle

Maintainer checks for the `/forge` skill bundle.

## Sub-features

- skill.bundle: distribution, host paths, gardening and OS-independence checks stay green

## How to get to it (user POV)

- From the repository root, run the documented Node test command.

## Driving it with node --test

Preconditions: Node 24 and a clean checkout of this repository.

- Run `node --test tests/*.test.mjs .github/workflows/scripts/rerun-unassigned.test.mjs` and observe the pass count and exit status.

## Gotchas

- A generated draft is unverified until this journey has been driven once.
- Do not weaken the journey to make it pass.
- This journey checks maintainer tests. It does not replace `install.host`.
