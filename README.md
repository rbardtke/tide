# Sidian — Obsidian Plugin

Sync your Obsidian vault to [sidian.app](https://sidian.app) and publish it as a private, password-protected website. No Git, no CLI, no Cloudflare account required.

## What it does

- Syncs your vault to Sidian on save or on demand
- Detects and pushes only changed files (incremental sync)
- Handles renames, deletions, and binary files
- Shows merge conflicts inline with a visual diff resolver
- Works on desktop and mobile

## Installation

### Manual (until listed in the community plugin store)

1. Download `sidian-0.1.1.zip` from the [latest release](https://github.com/rbardtke/sidian-obsidian/releases/latest)
2. Extract it — you'll get a `sidian/` folder
3. Move that folder into your vault's `.obsidian/plugins/` directory
4. In Obsidian: **Settings → Community plugins → reload** then enable **sidian.app**

### BRAT (beta testing)

1. Install the [BRAT plugin](https://github.com/TfTHacker/obsidian42-brat)
2. Add `rbardtke/sidian-obsidian` as a beta plugin
3. Enable it in Community plugins

## Setup

1. Create a free account at [sidian.app](https://sidian.app)
2. Create a site in your dashboard
3. Go to **Settings → API** and copy your API key
4. In Obsidian: **Settings → sidian.app** → paste the key and select your site
5. Hit **Sync now** or let it sync automatically on file changes

## Settings

| Setting | Description |
|---|---|
| API key | Found in your Sidian dashboard under Settings → API |
| Site | Which site to sync this vault to |
| Auto-sync | Sync automatically when files change |
| Sync interval | How often to check for changes (seconds) |

## Requirements

- Obsidian 1.0.0 or later
- A [sidian.app](https://sidian.app) account (free tier available; paid plans for additional features)

## Privacy & data

- This plugin connects to **sidian.app** (a third-party service) to sync and publish your vault.
- Your vault files are transmitted to and stored on sidian.app servers.
- No data is collected or transmitted beyond what is necessary to provide the sync and publishing service.
- See the [sidian.app privacy policy](https://sidian.app) for details.

## License

MIT
