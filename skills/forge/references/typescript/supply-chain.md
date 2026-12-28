# npm supply chain checks

Read on 2026-12-23 with npm 12.2.3 documentation. Recheck after a major npm release or six months. For pnpm, Yarn or Bun, use that tool's own documentation. These flags do not transfer.

## When

Run this when `package.json`, a lockfile, `.npmrc`, a CI install step or an `overrides` block changed. A new dependency is a proposal to the human before it is a change.

## Order

1. Review the lockfile diff: `git diff BASE...HEAD -- package-lock.json`. List every added package, version change, `resolved` host and `hasInstallScript`. A small `package.json` change with a large lockfile diff needs an explanation.
2. `npm ci`. It fails when the lockfile and `package.json` disagree, and it never writes the lockfile. It deletes `node_modules` first, so do not run it while another process uses that folder.
3. `npm approve-scripts --allow-scripts-pending`. It is read-only and lists packages whose install scripts are not approved.
4. `npm audit signatures`. It verifies registry signatures and provenance attestations of the installed packages.
5. `npm audit --audit-level=high`, or the level the project uses. It needs the lockfile and network access.
6. Knip, if the project has it, to prove that the new package is used and that a removed one is gone.
7. Repeat the [TypeScript checks](../typescript.md) including type checking, lint and package tests. A dependency change can alter types.

## What each check does not say

| Check | Exit 0 means | It does not mean |
|---|---|---|
| `npm ci` | The lockfile matches and every tarball matched its hash | The packages are safe |
| `npm audit` | No known advisory at or above the level | No vulnerability, and no malware. `--omit=dev` leaves out build tools |
| `npm audit signatures` | Signatures and attestations that exist are valid | Every package has provenance. Read the two counts in the output |
| Provenance | The package was built by the stated workflow from the stated source | The source is good |
| `npm approve-scripts --all` | You accepted every script unread | Anything |

## False passes

- npm 12 blocks dependency install scripts by default and skips them silently, then prints a list. A native module can be left unbuilt while `npm ci` exits 0. Load the module in a test.
- `--dangerously-allow-all-scripts` and a name-only `allowScripts` entry approve future versions too. Prefer the pinned entry that `npm approve-scripts PACKAGE` writes.
- With `ignore-scripts`, `npm test` does not run `pretest` or `posttest`. A build in `pretest` is then stale.
- `npm audit` with an `overrides` entry can be green while the package fails at runtime with the forced version. Run the full tests.
- A cached CI install can skip `npm ci`. Read the log for the install step.

## Before you propose a new package

Give the human these facts, each with a source: the exact name (check for a look-alike), the latest version and its release date, the number of new transitive packages, install scripts, licence, provenance, and what the platform or the existing dependencies already offer.

`min-release-age=DAYS` in `.npmrc` refuses versions younger than the given number of days. It is a policy choice. Propose it, and do not remove it to make an install succeed.

## Sources

- https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-ci.md
- https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-audit.md
- https://github.com/npm/cli/blob/latest/docs/lib/content/commands/npm-approve-scripts.md
- https://github.com/npm/cli/blob/latest/docs/lib/content/using-npm/scripts.md
- https://docs.npmjs.com/cli/using-npm/config
