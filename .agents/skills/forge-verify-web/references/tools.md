# Tools for web UI verification

Versions and behaviour were read on 2026-12-23 from the npm registry and the linked official documentation. Recheck any row when that date is more than six months old, and prefer the version in the project's lockfile.

A tool in this table is not permission to install it. Use what the project has. Propose the rest.

| Tool | Version (released) | Command | Finds | Misses | Status |
|---|---|---|---|---|---|
| @playwright/test | 1.66.1 (2026-12-17) | `npx --no-install playwright test` | Behaviour, layout and pictures in Chromium, Firefox and WebKit | Real devices, real assistive technology, anything not asserted | Active |
| axe-core | 4.14.1 (2026-11-16) | Through a wrapper | Missing names, roles, contrast, target size | Meaning, focus order, most keyboard faults | Active |
| @axe-core/playwright | 4.14.1 (2026-11-24) | In a test, see `accessibility.md` | As axe-core, in the current page state | States you did not open | Active |
| lighthouse | 13.9.1 | `npx --no-install lighthouse URL` | Heavy scripts, slow render, some page faults | Field behaviour, INP from real use | Active |
| @lhci/cli | 0.18.0 (2026-12-17) | `npx --no-install lhci autorun` | A budget that was crossed | Audits without an assertion | Active |
| Vitest browser mode | 5.1.2 (2026-11-25) | The project's Vitest script | Component behaviour in a real browser | Routing, server and full page effects | Active |
| forge ui-pbt | The installed Forge version | `forge ui-pbt --url URL --runs N --seed N` | Page errors, console and HTTP errors, overflow, broken images, unnamed controls, empty render | Whether the feature is right | Needs Chrome |

## Playwright facts that change results

- `retries` is 0 by default, but many projects raise it in CI. A test that passes on retry is `flaky` and the run exits 0, unless `--fail-on-flaky-tests` is set.
- Screenshot modes are `all`, `changed`, `missing`, `none` and `default`. With no flag, a missing reference is written, and the test fails without a retry. `-u` means `changed`. From 1.64, `missing` writes and passes. In 1.58.2 it wrote and failed.
- `--forbid-only` fails the run on `test.only`. `--pass-with-no-tests` hides an empty selection. Without it, an empty selection exits 1.
- `--only-changed` compares with Git and runs only changed test files and what depends on them.
- From 1.64, elements inside a hidden iframe count as hidden. An upgrade can turn a passing `toBeHidden()` meaningless.
- The `@playwright/experimental-ct-*` component packages are no longer updated. A project that still uses them needs a migration decision from the human.
- `page.accessibility` was removed in 1.57. Use aria snapshots or axe.
- Component tests in jsdom or happy-dom have no layout. They cannot prove visibility, overflow, focus rings or size.

## Platform differences

| Topic | Windows | macOS | Linux |
|---|---|---|---|
| Screenshot suffix | `win32` | `darwin` | `linux` |
| Fonts and antialiasing | Differ, so references do not transfer | Same | Same |
| WebKit | A Playwright build, not Safari | A Playwright build, not Safari. macOS 14 support ended in 1.59 | A Playwright build |
| Keyboard | `ControlOrMeta` maps to Control | Maps to Meta. Safari may skip links on Tab, by a user setting | Maps to Control |
| Container for references | Needs Docker with Linux containers | Needs Docker | Native or Docker |

- Name the project in the command (`--project=NAME`). Report which browsers you ran. Chromium alone does not cover a change that uses newer CSS or input behaviour.
- Set variables in the configuration file, not with `VAR=value command`. That form fails in cmd and pwsh.
- Quote a `--grep` pattern with double quotes.

## Sources

- https://github.com/microsoft/playwright/blob/main/docs/src/test-snapshots-js.md
- https://github.com/microsoft/playwright/blob/main/docs/src/test-cli-js.md
- https://github.com/microsoft/playwright/blob/main/docs/src/release-notes-js.md
- https://github.com/microsoft/playwright/blob/main/docs/src/docker.md
- https://github.com/GoogleChrome/lighthouse/blob/main/docs/variability.md
- https://github.com/GoogleChrome/lighthouse-ci/blob/main/docs/configuration.md
- https://web.dev/articles/vitals
- https://github.com/vitest-dev/vitest/blob/main/docs/guide/browser/visual-regression-testing.md
