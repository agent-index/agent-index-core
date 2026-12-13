---
name: org-setup-setup
type: setup
version: 3.1.0
collection: agent-index-core
description: Setup for the org-setup skill — installs the primary member onboarding and capability management skill
target: org-setup
target_type: skill
upgrade_compatible: true
---

## Setup Overview

This installs the Org Setup skill — the main entry point for installing skills and tasks from your org's collections. During onboarding this skill orchestrates your full member setup. After onboarding it remains available for installing new capabilities and managing upgrades.

---

## Pre-Setup Checks

- **Adapter check (core 4.3.0).** Read the local `mcp-servers/filesystem/adapter.json` (`name`, `version`). Compare versions numerically, one component at a time (2.9.0 is below 2.12.0; 2.10.0 is not below 2.8.0). If `name` is `agent-index-filesystem-gdrive` and `version` is below 2.12.0, or `agent-index-filesystem-onedrive` and below 2.8.0, or the file can't be read, stop before reading anything from the org and say: "This needs a newer filesystem adapter than this computer has ({version}, or "unknown"). Say `@ai:update` to install the one your org has published." This task names org locations by plain path, which older adapters can't resolve for every member.
- `member-bootstrap` has been completed (local `member-index.json` exists and remote filesystem is authenticated via `aifs_auth_status()`) → if not: run member-bootstrap first
- `preferences-management` is installed in member index → if not: install it first
- `org-config.json` is readable from the remote filesystem: `aifs_read("/org-config.json")`, by plain path on every backend (CLAUDE.md § "Addressing") → if not: "Your org hasn't been configured yet. An org admin needs to run 'create org' before members can complete setup."

---

## Parameters

No member-configurable parameters. The skill reads org configuration from `org-config.json` and collection catalogs at runtime.

---

## Setup Completion

1. Write the installed instance to `members/{member_hash}/installed/agent-index-core/skill/org-setup/`
2. Write `manifest.json`
3. Write empty `setup-responses.md`
4. Register entry in `member-index.json` with alias `@ai:setup`
5. Confirm to member: "Org Setup is installed. Say '@ai:setup' to install your org's skills and tasks."

---

## Upgrade Behavior

### Preserved Responses
N/A — no parameters to preserve.

### Reset on Upgrade
N/A.

### Requires Member Attention
None unless the org-setup skill's onboarding flow changes significantly in a future version — in which case members may be prompted to re-run setup for specific capabilities.

### Migration Notes
- v1.0 → future versions: migration notes will be added here as new versions are published.

<!-- AIFS:FILE-END -->
