# obsidian-action-tracker

Track **every action of the [OpenCode](https://opencode.ai) agent** and **changes to your Obsidian vault**, saving everything into Markdown notes organized by context — with the rationale behind each action and topic links that connect similar tasks.

The project consists of two parts that work together:

| Part | Runs in | Role |
| --- | --- | --- |
| **Action Tracker** | Obsidian (desktop plugin) | Exposes a local HTTP endpoint, records vault changes, and generates the index |
| **obsidian-action-log** | OpenCode (server plugin) | Intercepts the agent's tool calls and sends them to the vault |

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## Features

- **Agent action logging**: every tool call (shell, write, edit, MCP, ...) is written to the vault.
- **Vault change logging**: files created / modified / renamed / deleted.
- **Organized by context**: git repo name → folder name → `General`; vault changes go to `Vault`.
- **Rationale**: captures the assistant's text/reasoning preceding the tool call and stores it as `**Why:**`.
- **Similar tasks linked**: `#topic/...` tags (for example `#topic/git`, `#topic/unity`) connect notes about the same subject in the Obsidian **graph**.
- **Automatic index**: `Action Log/00 - Index.md` links all contexts and groups shared topics.
- **Readable logs**: automatic rotation above 150 KB into `Action Log/_archive/`; the index omits generic tags.
- **Concise entries**: read-only tools are skipped, the rationale is short and not repeated, at most 2 tags per entry.
- **Fallback**: if Obsidian is closed, the bridge writes the Markdown directly to the vault — tracking never stops.
- **Auto-start**: when the plugin loads, if Obsidian is not running it is started **in the background with no visible window** — no focus stealing, no connectivity issues.
- **Auto-close**: Obsidian quits automatically when OpenCode exits (only if it was started by the bridge; configurable in settings).

## Architecture

```text
OpenCode (agent)
   |  every tool call + "why" text
   v
OpenCode plugin "obsidian-action-log"
   |  HTTP POST /log
   v
Obsidian plugin "Action Tracker"  --->  Action Log/<context>.md
   ^                                           |
   +---- vault watcher (create/modify/...) ----+
                                               v
                                      Action Log/00 - Index.md
```

---

## Installation

### 1. Obsidian plugin

The plugin is **desktop-only** (it uses Node `http`/`fs`).

**Manual:**
1. Copy `main.js` and `manifest.json` into `<Vault>/.obsidian/plugins/action-tracker/`.
2. Obsidian → **Settings → Community plugins** → turn off *Restricted Mode* and enable **Action Tracker**.
3. The status bar should show `Action Tracker :27371`.

**With [BRAT](https://github.com/TfTHacker/obsidian42-brat):** add the repository
`Gabry-Ice/obsidian-action-tracker` (uses the latest release).

### 2. OpenCode bridge

```sh
opencode plugin add github:Gabry-Ice/obsidian-action-tracker#main::path:opencode-bridge
```

Or copy the `opencode-bridge/` folder into `~/.config/opencode/plugins/obsidian-action-log/`.

Start OpenCode and verify:

```sh
opencode mcp list      # or open /mcps in the TUI
```

---

## Log format

```markdown
- `19:53:22` **tool `shell`** — command: npm test · `d853b6d8`
  - **Why:** Running the tests to make sure the change did not break anything.
  - #topic/git #topic/mcp
```

- `Why`: the rationale captured from the assistant (falls back to the last explanation in the session).
- `#topic/...` tags: feed the links in the Obsidian graph.

## Index and similar tasks

`Action Log/00 - Index.md` is regenerated automatically:

```markdown
## Contexts
- [[General]] — 44 entries
- [[Vault]] — 10 entries

## Similar tasks (shared topics)
### #topic/git
- [[General]]
- [[ProjectA]]
```

In the Obsidian **graph**, the `00 - Index` node connects all contexts and the `#topic/...` nodes connect notes about similar tasks.

---

## Configuration

### Obsidian plugin (Settings → Action Tracker)

| Setting | Default | Description |
| --- | --- | --- |
| Log folder | `Action Log` | Subfolder inside the vault |
| HTTP port | `27371` | Local endpoint (`127.0.0.1`) |
| Vault changes context | `Vault` | Log file name for vault changes |
| Track vault changes | on | Watcher for create/modify/rename/delete |
| Max log size (KB) | `150` | Rotation threshold |
| Automatic rotation | on | Archive large logs in `_archive/` |
| Close Obsidian with OpenCode | on | Quit Obsidian when the OpenCode instance that started it exits |

### OpenCode bridge (options)

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Disable the bridge |
| `url` | `http://127.0.0.1:27371/log` | Obsidian plugin endpoint |
| `vaultPath` | `F:\Obsidian_Vaults\Vault1\Vault1` | Vault for the fallback (or env `OBSIDIAN_VAULT_PATH`) |
| `logFolder` | `Action Log` | Log subfolder |
| `context` | – | Fixed context (skips detection) |
| `includeInputDetail` | `true` | Include the tool input detail |
| `excludeTools` | `read, glob, grep, list` | Tools that are not logged (noise) |
| `whyMaxChars` | `220` | Maximum length of the rationale |
| `maxTags` | `2` | Maximum tags per entry |
| `autoStartObsidian` | `true` | Start Obsidian if it is not running |
| `obsidianPath` | – | Obsidian executable path (or env `OBSIDIAN_EXE`) |
| `obsidianVaultName` | vault folder name | Vault to open via URI |
| `obsidianUri` | `obsidian://open?vault=<name>` | Explicit launch URI |
| `healthUrl` | derived from `url` | Health-check URL |
| `startupTimeoutMs` | `30000` | Maximum wait for Obsidian startup (ms) |

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:Gabry-Ice/obsidian-action-tracker#main::path:opencode-bridge",
      "options": { "context": "phonebox" }
    }
  ]
}
```

---

## Local endpoint

```text
GET  http://127.0.0.1:27371/health
POST http://127.0.0.1:27371/log
     { context, action, detail?, why?, tags?, session?, ts? }
```

It listens **only** on `127.0.0.1`.

## Notes

- Desktop only: the Obsidian plugin requires Node (`http`, `fs`).
- Logs include commands executed by the agent; they may contain sensitive data.
- Entries created before rationale capturing was enabled have no explanation (it cannot be recovered).

## License

[MIT](LICENSE) © Gabry-Ice
