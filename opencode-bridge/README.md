# obsidian-action-log (plugin OpenCode)

Bridge che invia al vault Obsidian una voce per ogni **tool call** dell'agente OpenCode.

- Invia via HTTP locale al plugin Obsidian **Action Tracker**: `POST http://127.0.0.1:27371/log`.
- Se l'endpoint non risponde (Obsidian chiuso o plugin non caricato), scrive **direttamente** il
  file Markdown nel vault, così il tracciamento non si interrompe mai.

## Contesto

Ogni voce viene raggruppata per **contesto**:

1. `options.context` se impostato;
2. altrimenti il nome del **repo git** (`git remote get-url origin`) della directory della sessione;
3. altrimenti il nome della **cartella**;
4. la home utente diventa `Generale`.

Esempi di file: `Action Log/opencode-unity-unreal-mcp.md`, `Action Log/phonebox-panel.md`,
`Action Log/Generale.md`.

## Opzioni

| Campo | Default | Descrizione |
| --- | --- | --- |
| `enabled` | `true` | `false` disattiva il bridge. |
| `url` | `http://127.0.0.1:27371/log` | Endpoint del plugin Obsidian. |
| `vaultPath` | `F:\Obsidian_Vaults\Vault1\Vault1` | Vault per il fallback (o env `OBSIDIAN_VAULT_PATH`). |
| `logFolder` | `Action Log` | Sottocartella dei log. |
| `context` | – | Contesto fisso (salta la deduzione). |
| `includeInputDetail` | `true` | `false` per non includere l'input del tool. |

Esempio:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./plugins/obsidian-action-log",
      "options": { "context": "phonebox", "includeInputDetail": true }
    }
  ]
}
```

## Formato voce

```
- `HH:mm:ss` **tool `nome`** — <dettaglio input> · `sessione`
- `HH:mm:ss` **vault creato** — path/nel/vault.md
```