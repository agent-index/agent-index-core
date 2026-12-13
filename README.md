# Agent-Index Core

The foundational collection for the agent-index system. Agent-index is an organizational knowledge and workflow layer built on top of Claude Cowork. It lets orgs define, share, and personalize AI-powered workflows — and lets members install those workflows into their own Cowork environment.

This repository is the starting point for every agent-index deployment.

---

## What's Included

**Infrastructure skills and tasks** (pre-installed for all members):
- **Session Start** — runs automatically at the start of every session to load member context
- **Member Bootstrap** — authenticates to the org's remote filesystem and creates the local member workspace
- **Org Setup** — installs skills and tasks from the org's collections into a member's workspace
- **Preferences Management** — manages session preferences and invocation aliases
- **System Tutorial** — explains how agent-index works

**Update management tasks**:
- **Publish Updates** — (admin) generates update instructions from org changes and publishes them for members
- **Apply Updates** — (member) reads pending update instructions and applies them locally; also offers to move a private space that sits on the org's Shared Drive (or SharePoint library) to the member's own My Drive (or OneDrive), using the move script in `lib/member-space-move/` (core 4.3.0)

**Org management tasks**:
- **Create Org** — first-time org configuration
- **Edit Org** — manage admins, roles, adapter bundle, and launch the marketplace
- **Upload Install Log** — uploads local install state to the remote filesystem for admin visibility

**Member management tasks** (v3.1.0+, admin-only unless noted):
- **Invite Member** — onboards a new member; creates their member directory, applies per-folder ACLs, sends install instructions
- **Remove Member** — removes a member from the registry (Workspace IT handles Drive offboarding)
- **View Permissions** *(member-facing)* — shows who has access to a resource on the remote filesystem
- **View Audit Trail** — surfaces the audit trail for a resource (v1.0 navigates to Drive Activity; v2.0 will wrap the Activity API directly)
- **Verify Workspace Policy** — diagnostic that confirms Workspace settings support the access-control model

**Collection authoring tools**:
- **Author Collection** — guided workflow for building a new marketplace-eligible collection
- **Validate Collection** — checks a collection against the marketplace standards and reports compliance issues

---

## Prerequisites

- Claude Cowork (Teams plan or higher)
- A remote storage backend for shared org files — Google Drive, Microsoft OneDrive, or Amazon S3
- Git installed on the machine of the person doing org setup

---

## Getting Started: First-Time Org Setup

This process is done once by an org admin. It takes about 10–15 minutes.

### Step 1: Clone this repository

Clone agent-index-core to a local directory (e.g., `~/agent-index/`). This single clone is all you bootstrap by hand — setup generates everything else for you.

```bash
mkdir ~/agent-index && cd ~/agent-index
git clone https://github.com/agent-index/agent-index-core
```

After cloning, your local directory should look like this:

```
~/agent-index/
  /agent-index-core/          ← just cloned
    templates/
      agent-index.template.json  ← setup copies this to ~/agent-index/agent-index.json
    README.md                  ← this file
```

To test an unreleased candidate on a distribution channel, clone that branch instead, e.g. `git clone -b channel/dev-1 https://github.com/agent-index/agent-index-core`, and answer the channel name when setup asks.

### Step 2: Open Cowork and run org setup

Open Claude Cowork. Set your working directory to `~/agent-index/`.

Then say exactly this to Claude:

> **"Read the README, then set up my agent-index org"**

Claude will read this README, create `agent-index.json` from the core template, and guide you through the rest of the setup — including naming your org, choosing your remote storage backend (Google Drive, OneDrive, or S3), authenticating, uploading org files to remote, and generating a bootstrap zip for members. As part of setup, Claude writes `CLAUDE.md` and `.claude/settings.json` locally, and uploads all shared files to the remote filesystem.

Setup also generates a **clone script** (PowerShell on Windows, bash on macOS/Linux) tailored to your machine and pins it to the published release tags. Running it is a one-shot step: it clones the adapter, marketplace, resource-listings, and the collections you selected. Setup then publishes everything to your backend's `/shared/dist/` and builds the member bootstrap zip.

That's it. Claude takes it from there.

> **Distribution model (Release C):** Your org's backend *is* the distribution layer. After setup, members read the adapter, marketplace, resource-listings, and installed collections from `/shared/dist/` on your backend — never from github.com. `/shared/dist/manifest.json` is the authoritative record of what version your org is on. Only the admin touches GitHub, and only when bridging a new release into the org via the clone script (re-run on every add/update).

---

## Getting Started: Member Setup

After an org admin has completed org setup, new members follow this process:

1. Download the bootstrap zip from your org's shared storage (your org admin will provide download instructions specific to your storage backend)
2. Unpack the zip to `~/agent-index/`
3. Open Claude Cowork and set your working folder to `~/agent-index/`
4. Say: **"set up my agent-index member workspace"**

The bootstrap hook will detect you as a new member and guide you through authenticating to the org's remote storage and setting up your local workspace. Members never download anything from github.com.

---

## Directory Structure

Agent-index uses a two-tier filesystem: member files are local, org/shared files are on remote storage accessed via `aifs_*` tools in exec mode.

**Local (on member's machine at `~/agent-index/`):**
```
~/agent-index/
  CLAUDE.md                           ← Claude context file (from bootstrap zip)
  agent-index.json                    ← root registry (from bootstrap zip)
  .claude/                            ← Cowork session config (from bootstrap zip)
    settings.json
  /agent-index-core/                  ← this repo (from bootstrap zip)
    .claude/
      hooks/
        session-bootstrap.sh          ← bootstrap script (runs at session start)
  /members/
    /a7f3b2c1d4e5f698/               ← member workspace (hash of email)
      member-index.json
      /skills/
      /tasks/
      /profile/
```

**Remote (on org's shared storage, accessed via `aifs_*` tools in exec mode):**
```
/
  org-config.json                     ← org configuration (written by create-org)
  members-registry.json               ← hash-to-identity mapping
  /agent-index-core/                  ← uploaded by create-org
  /agent-index-marketplace/           ← uploaded by marketplace installer
  /projects/                          ← example: installed marketplace collection
  /shared/
    /members/artifacts/               ← per-member shared artifact namespace
      /{member_hash}/
        member-folder.json            ← handshake: where the member's private space is (and any move record)
        space-move-report.json        ← left by a private-space move, for the admin report (no file names)
    /bootstrap/
      member-bootstrap.zip            ← bootstrap zip for new members
    /dist/                            ← distribution layer (Release C) — members read from here, not GitHub
      manifest.json                   ← authoritative org version record (per-artifact sha256)
      /directories/                   ← adapter, marketplace, resource-listings, installed collections
    /updates/
      update-log.json                 ← published update instructions for members
      published-state.json            ← snapshot of org state at last publish
      latest.json                     ← lightweight pointer to latest update ID
```

---

## For Org Admins

### Installing marketplace collections

After org setup, say `@ai:marketplace` or "open marketplace" to browse and install collections for your org's members.

### Managing org admins

Say `@ai:edit-org` or "edit org" to add or remove org admins.

### Managing org roles

Say `@ai:edit-org` or "edit org" to define, edit, or remove org roles. Org roles determine which collections new members are prompted to install during onboarding.

### Publishing updates for members

After installing or upgrading collections, updating the adapter bundle, or making other org-level changes, run `@ai:publish-updates` to generate update instructions. This writes structured instructions to the remote filesystem that members can consume by saying `@ai:update`. Members see an update-available notice at the start of their next session.

### Building your own collections

See the developer collection's `marketplace-eligibility.md` for the full specification for building agent-index collections, and `runtime-reference.md` for the runtime rules they run under. Any collection that meets the standard can be submitted to the marketplace.

---

## For Collection Authors

The agent-index collection standard is open. Anyone can build a marketplace-eligible collection. See the developer collection's `marketplace-eligibility.md` for the full specification.

To submit a collection to the marketplace, open an issue at: https://github.com/agent-index/agent-index-resource-listings

---

## Version History

See CHANGELOG.md.

## License

The Agent Index platform is licensed under the **GNU Affero General Public License v3.0 only**, with the **Agent Index Collection Exception 1.0** (`AGPL-3.0-only WITH LicenseRef-AgentIndex-Collection-Exception-1.0`). In short: if you change the platform, you share your changes, including when you run it as a network service; collections and storage adapters you build on it are yours to license however you choose. See [LICENSE](LICENSE) and [COLLECTION-EXCEPTION.md](COLLECTION-EXCEPTION.md). Releases made before the Agent Index 4.0 release (October 2026) remain under the license they were released with.

<!-- AIFS:FILE-END -->
