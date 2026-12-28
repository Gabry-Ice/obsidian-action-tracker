# obsidian-action-log (OpenCode plugin)

A bridge that writes one entry to an Obsidian vault for every **tool call** made by the OpenCode agent.

- Sends entries to the Obsidian **Action Tracker** plugin over local HTTP: `POST http://127.0.0.1:27371/log`.
- If the endpoint is unreachable, it writes the Markdown file **directly** into the vault.
- **Auto-start**: when the plugin loads, if Obsidian is not running it starts it on its own and waits for the endpoint, so connectivity is never an issue.

## Background startup

When OpenCode opens, the bridge starts Obsidian **without stealing focus**:
- **Windows**: the executable is started as a background process with `windowsHide` — **no visible window**, no focus stolen, no window placed in front of other apps;
- **macOS**: `open -g` (opens without activating the app);
- **Linux**: `xdg-open`.

The executable is looked up in `obsidianPath` / env `OBSIDIAN_EXE`, in the `obsidian://` protocol registry, and then in common paths. If it is not found, the `obsidian://` URI is used.
To disable: `autoStartObsidian: false`.

When you want to use Obsidian, open it normally (icon or `obsidian://open?vault=Vault1`): the existing background process is reused and the window appears.

The bridge writes an ownership file in `%TEMP%` (`opencode-obsidian-action-tracker.owner.json`) containing the OpenCode server PID and the started Obsidian PID. The Obsidian plugin checks that PID every 5 seconds and quits Obsidian when OpenCode exits — only if that file exists, so a manually opened Obsidian is never closed. Disable with the **Close Obsidian with OpenCode** setting.

## Auto-start

On plugin `setup`:

1. if `/health` responds → do nothing;
2. if an Obsidian process is already running → only wait for the endpoint to be ready;
3. otherwise start Obsidian:
   - with `obsidianPath` (or env `OBSIDIAN_EXE`) if configured;
   - otherwise via the `obsidian://open?vault=<name>` URI (Windows/macOS/Linux);
   - a lock file in `%TEMP%` prevents double launches when the plugin is loaded from multiple directories;
   - wait up to `startupTimeoutMs` (default 30s).
4. Record the result in the log, in the `System` context.

## Context

Every entry is grouped by **context**:

1. `options.context` if set;
2. otherwise the **git repo name** (`git remote get-url origin`) of the session directory;
3. otherwise the **folder name**;
4. the user's home directory becomes `General`.

Examples: `Action Log/opencode-unity-unreal-mcp.md`, `Action Log/phonebox-panel.md`,
`Action Log/General.md`, `Action Log/System.md`.

## Why and tags

Every entry also contains:
- **Why**: the assistant's text/reasoning preceding the tool call (falls back to the last explanation in the session);
- **`#topic/...` tags**: derived from technical keywords, to link similar tasks in the graph.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | `false` disables the bridge. |
| `url` | `http://127.0.0.1:27371/log` | Obsidian plugin endpoint. |
| `vaultPath` | `F:\Obsidian_Vaults\Vault1\Vault1` | Vault for the fallback (or env `OBSIDIAN_VAULT_PATH`). |
| `logFolder` | `Action Log` | Log subfolder. |
| `context` | – | Fixed context (skips detection). |
| `includeInputDetail` | `true` | `false` to omit the tool input. |
| `excludeTools` | `read, glob, grep, list` | Tools that are not logged (noise). |
| `whyMaxChars` | `220` | Maximum length of the rationale. |
| `maxTags` | `2` | Maximum number of tags per entry. |
| `autoStartObsidian` | `true` | Start Obsidian if it is not running. |
| `obsidianPath` | – | Explicit executable path (or env `OBSIDIAN_EXE`). |
| `obsidianVaultName` | vault folder name | Vault to open via URI. |
| `obsidianUri` | `obsidian://open?vault=<name>` | Explicit launch URI. |
| `healthUrl` | derived from `url` | Health-check URL. |
| `startupTimeoutMs` | `30000` | Maximum wait for Obsidian startup. |

Example:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:Gabry-Ice/obsidian-action-tracker#main::path:opencode-bridge",
      "options": {
        "context": "phonebox",
        "autoStartObsidian": true,
        "startupTimeoutMs": 30000
      }
    }
  ]
}
```

## Log quality

- Read-only tools (`read`, `glob`, `grep`, `list`) are not logged by default.
- The **Why** text is stripped of markdown, reduced to the first meaningful sentence, and not repeated for every tool call in the same turn.
- Only "project" tags are used (max 2 per entry): generic tags such as `config`/`json`/`log` would flatten the graph.
- The Obsidian plugin automatically archives logs larger than 150 KB in `Action Log/_archive/`.

## Entry format

```markdown
- `HH:mm:ss` **tool `name`** — <input detail> · `session`
  - **Why:** <explanation>
  - #topic/git #topic/obsidian
```
