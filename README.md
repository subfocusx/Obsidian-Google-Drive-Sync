<h1 align="center">Google Drive Sync Plus</h1>

<p align="center">
  <a href="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/actions/workflows/check-ts-type.yml">
    <img src="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/actions/workflows/check-ts-type.yml/badge.svg" alt="TypeScript Type Check and Tests" />
  </a>
  <a href="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/actions/workflows/check-code-quality.yml">
    <img src="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/actions/workflows/check-code-quality.yml/badge.svg" alt="Code Quality and Lint Checks" />
  </a>
  <a href="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/actions/workflows/release.yml">
    <img src="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/actions/workflows/release.yml/badge.svg" alt="Release Obsidian plugin" />
  </a>
  <a href="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/releases/latest">
    <img src="https://img.shields.io/github/v/release/tanguykonan/Obsidian-Google-Drive-Sync" alt="Latest Release" />
  </a>
  <a href="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/releases">
    <img src="https://img.shields.io/github/downloads/tanguykonan/Obsidian-Google-Drive-Sync/total" alt="Total Downloads" />
  </a>
  <a href="https://github.com/tanguykonan/Obsidian-Google-Drive-Sync/blob/main/LICENSE">
    <img src="https://img.shields.io/github/license/tanguykonan/Obsidian-Google-Drive-Sync" alt="License" />
  </a>
</p>

![Google Drive Sync Command Palette](examples/command-palette.png)

Google Drive Sync Plus provides secure, frictionless, and zero-server synchronization between your local Obsidian vault and Google Drive across desktop and mobile devices.

Designed around a local-first philosophy, the plugin establishes a direct connection between your device and Google Drive without routing your notes through any proprietary intermediate backend or proxy servers. Your files, revision metadata, and authentication tokens remain strictly between your Obsidian client and your personal Google account.

For users demanding complete confidentiality, Google Drive Sync Plus includes optional zero-knowledge end-to-end encryption. Vault files are encrypted locally using AES-256-GCM and PBKDF2-SHA256 before upload, ensuring that neither Google nor anyone else can inspect your notes without your master passphrase.

Built-in safety features protect against data loss in multi-device workflows: conflict detection preserves competing edits and same-path creations without silent overwrites, exact Google Drive change checkpointing prevents missed updates, Google Drive revision history lets you restore older snapshots on demand, and resilient per-file retry logic keeps syncing reliable even on unstable mobile connections.

## Features

- **One-click connect**: Sign in with your Google account in seconds.
- **Automatic sync**: Sync notes in the background, or manually on demand.
- **Conflict resolution**: Detect concurrent edits and same-path creations, avoid duplicate conflict copies, and compare changes side by side without losing notes.
- **Version history**: Browse and restore past revisions from Google Drive with a responsive desktop and mobile layout.
- **Activity log**: View real-time sync actions in a dedicated sidebar view.
- **Bi-directional exclusion rules**: Ignore specific files or folders during both push and pull so excluded paths are never uploaded, downloaded, or deleted remotely. Local junk (`.trash/`, `.git/`, `node_modules/`, OS metadata) is ignored out of the box.
- **Optional end-to-end encryption**: Encrypt notes locally before uploading to Google Drive, with automatic and one-click bulk local decryption.
- **Recoverable deletions**: Files deleted from the vault are moved to the Google Drive trash, where they stay recoverable for 30 days, instead of being destroyed remotely.
- **Resilient sync engine**: Tracks exact Google Drive feed checkpoints, retries failed uploads individually, handles files trashed in the Google Drive web UI, and protects local-only notes inside remotely deleted folders.
- **Credential-safe config sync**: Only the manifest and UI files of your other plugins are synced by default, never their `data.json`, which holds their API keys and access tokens. Syncing plugin settings is available as an explicit opt-in.
- **Direct and private**: Direct transfer to Google Drive. No third-party servers, no tracking.

## Getting started

1. Install and enable **Google Drive Sync Plus** in **Settings → Community plugins**.
2. Open **Settings → Google Drive Sync Plus** and select **Connect with Google Drive**.
3. Approve access in your browser.

Your vault is connected and ready to sync.

### Setting up another device

1. Create a new empty vault on the second device using the **exact same vault name** as on your first device.
2. Install and enable **Google Drive Sync Plus**, then select **Connect with Google Drive** with the same Google account.
3. If you use encryption, turn on **End-to-End Encryption (E2EE)** and enter the exact same passphrase.
4. Run **Pull from Google Drive** or **Reset local vault to Google Drive** from the command palette to download your vault.

If you manually copied or downloaded an encrypted vault folder directly from Google Drive, enter your passphrase in **Settings → Google Drive Sync Plus** to decrypt local files automatically, or select **Decrypt vault files**.

## Usage

### Daily synchronization

- **Ribbon icon**: Select the sync icon in the left ribbon to upload local changes to Google Drive immediately.
- **Automatic sync**: Enable **Automatically push changes** in plugin settings to sync in the background. The plugin pulls remote updates on startup and uploads local edits, new notes, renames, and deletions after a short pause. Failed operations stay queued for the next retry instead of being dropped.
- **Command palette**: Trigger specific actions on demand:
  - **Push to Google Drive**: Upload local changes.
  - **Pull from Google Drive**: Download remote modifications.
  - **Reset local vault to Google Drive**: Align the local vault with Google Drive.
  - **Decrypt all encrypted files in local vault**: Decrypt any local `GDS_ENC_V1` files in place using your configured passphrase.

### End-to-end encryption

- Enable **End-to-End Encryption (E2EE)** in plugin settings and set a master passphrase.
- Local notes stay in plaintext inside Obsidian so search, links, and plugins work normally, while every uploaded copy is encrypted with AES-256-GCM before leaving your device.
- Use **Decrypt vault files** in settings (or the command **Decrypt all encrypted files in local vault**) whenever you open a vault folder downloaded directly from Google Drive.

### Exclusion patterns

- Add paths or glob patterns under **Excluded patterns** in plugin settings, separated by newlines or commas.
- Supported forms:

  | Pattern | Matches |
  | --- | --- |
  | `temp/` | a folder with that name at any depth, with its content |
  | `private/**` | that folder recursively (the folder itself included) |
  | `*.tmp` | that extension anywhere in the vault |
  | `notes/meeting.md` | one exact path |
  | `*(Conflict *).md` | any wildcard pattern (`*` within a segment, `**` across segments, `?` one character); a pattern without `/` is also matched against the file name |

- Excluded paths are ignored during both push and pull: they are never uploaded, downloaded, or removed from Google Drive.
- Some junk is always excluded and needs no configuration: `.trash/`, `.git/`, `node_modules/`, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*.tmp`, `*.part`, `*.crdownload`. This keeps Obsidian's own trash and build directories from being uploaded as notes.

### Version history and recovery

- Right-click any Markdown note in the file explorer or active editor, then select **Google Drive: Version history**.
- Alternatively, run **Show Google Drive version history for active file**.
- Browse past revisions saved in Google Drive, inspect diffs on desktop or mobile, and restore any version with one click.

### Conflict resolution

- When the same file is edited or created independently on two devices (such as a daily note), the plugin keeps your local copy and saves the remote version to a timestamped conflict file without creating duplicate copies of identical remote versions.
- Select the conflict alert in the status bar or run **Resolve sync conflicts (visual diff)**.
- Review differences side by side and choose which version to keep.

### Activity log

- Run **Open sync activity log** from the command palette.
- A panel opens in the right sidebar showing a chronological record of synced files, uploads, downloads, skipped items, and errors.

### Status bar

The status bar at the bottom right displays real-time connection and sync status:

- Cloud with a checkmark: Vault is up to date.
- Animated icon: Sync is currently running.
- Conflict alert: Unresolved conflicts require review.
- Disconnected: Authentication or network connection needed.

## Privacy

Your files remain exclusively inside your local vault and your personal Google Drive account. The plugin connects directly to the Google Drive API without routing through any intermediate servers, relays, or proxies. It does not collect analytics, telemetry, or user data of any kind. Google Drive Sync Plus is free and open-source software released under the MIT License by Tanguy Konan (<https://tanguykonan.dev>).
