# verify-forge features

Read this index before driving the repository, then use the matching feature file.

## Baseline preconditions

- Work from the repository root of forge-harness.
- Node 24 is on `PATH`.
- `skills/forge/SKILL.md` and `plugin.json` are readable.
- Each Drive uses a disposable host directory created with `mktemp -d` and stored in `FORGE_VERIFY_HOST`.
- Evidence goes to `.forge/evidence/verify-forge/` or `/opt/cursor/artifacts/verify-forge/`.

## Features

- [install.host](./install.host.md) covers copying `skills/forge` into a host skill folder and reading it on a sample inspect task.
- [skill.bundle](./skill.bundle.md) covers maintainer Node checks for the `/forge` bundle.
- [playbooks.suite](./playbooks.suite.md) covers Playbooks unit checks.
