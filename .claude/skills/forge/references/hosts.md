# Host paths

Forge ships Markdown. Hosts differ by folder name, not by a runtime.

| Role | Cursor | Claude Code | Codex / Antigravity | Copilot |
| --- | --- | --- | --- | --- |
| Project skills | `.cursor/skills/` | `.claude/skills/` | `.agents/skills/` | `.github/skills/` or `.agents/skills/` |
| User skills | `~/.cursor/skills/` | `~/.claude/skills/` | `~/.agents/skills/` | host skill folder |
| Plugin manifest | `.cursor-plugin/plugin.json` | `.claude-plugin/plugin.json` | `plugin.json` / `.codex-plugin/plugin.json` / `.antigravity-plugin/plugin.json` | Agent Plugins `plugin.json` |
| Always-on rules | `.cursor/rules/*.mdc` | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` (or `AGENTS.md` when none exists); `.claude/rules/*.md` | `AGENTS.md` | `AGENTS.md`, `.github/copilot-instructions.md` |

Install `skills/forge` with its `references/` into one project skill folder.
This repository keeps `skills/forge` identical on `.cursor/skills/forge`,
`.claude/skills/forge`, `.agents/skills/forge` and `.github/skills/forge`.

Generated verification skills use `verify-<app>/SKILL.md` plus `features/` under
the host skill folder. Cursor writes `.cursor/skills/verify-<app>/`. Other hosts
use the matching row above. Playbooks may also keep versioned JSON under
`.forge-pb/skills/<app>/`; agents discover the host skill, not that store.

Personal mode skills use `<handle>-mode/SKILL.md` under the same host skill
folder, or `<handle>/<handle>-mode/` when that personal category already exists.
Search recursively, including category folders.

When editing a skill that currently lives in a plugin cache, copy the folder to
the project or user skill path above, then edit the copy. Show the destination
before writing.

When a Cursor-only step cannot run, write one line `Skipped on this host: <step>. <reason>.` and continue.
