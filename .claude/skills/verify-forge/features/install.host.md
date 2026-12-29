# install.host

A user installs Forge by copying `skills/forge` with `references/` into one host skill folder, then starts a `/forge` request. This journey drives that install and reads the installed skill the way the host would.

## Sub-features

- `install.copy` copies `skills/forge` into a disposable Cursor host layout.
- `install.entry` reads the installed `SKILL.md` and confirms the `/forge` entry.
- `install.links` resolves every relative Markdown link from the installed skill.
- `install.inspect` applies a sample inspect-only request to the installed text.

## How to get to it (user POV)

- Copy `skills/forge` to `.cursor/skills/forge` in the target project, as the repository README describes.
- Install the plugin whose `plugin.json` registers `skills/`.
- Open a new session and send `/forge` with the request text.

## Driving it with the host filesystem

Preconditions: Doctor passed. Launch already created `$HOST` and copied `skills/forge` to `$HOST/.cursor/skills/forge`. Evidence directory exists.

- **Reuse the Launch install.** Confirm `$HOST/.cursor/skills/forge/SKILL.md` exists, and `references/hosts.md` is beside it. Copy only when that path is missing: `cp -a skills/forge "$HOST/.cursor/skills/forge"`. Do not copy onto an existing destination.
- **Read the entry.** Read `$HOST/.cursor/skills/forge/SKILL.md`. Frontmatter `name` is `forge`. The description names `/forge`. The body says to reply in the user's language.
- **Sample inspect task.** Use the request `/forge 注文の合計がずれる原因を調査だけして。ファイル変更禁止。` Confirm the installed skill treats `/forge` text as the request and keeps investigation read-only when the user forbids file changes.
- **Resolve links.** Every relative `.md` link in the installed `SKILL.md` opens a file under `$HOST/.cursor/skills/forge`.
- **Match source.** The installed tree is byte-identical to `skills/forge`.
- **Proof.** Write the commands, installed path, sample task, link check and identity check to the evidence directory.

## Gotchas

- Copying `SKILL.md` without `references/` leaves a host that cannot follow the skill links.
- Copying again after Launch nests `forge/forge`, because `cp` treats an existing directory as the parent. Reuse the Launch install.
- Installing into this repository's own `.cursor/skills/forge` mutates the maintainer tree. Use `$HOST`.
- Plugin install and folder copy are different entry points. This journey drives the folder copy the README documents. Plugin `skills/` registration is a Doctor check.
- A generated draft is unverified until this journey has been driven once.
- Do not weaken the journey to make it pass.
