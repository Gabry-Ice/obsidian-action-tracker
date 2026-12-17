# obsidian-action-log (plugin OpenCode)

Bridge che invia al vault Obsidian una voce per ogni **tool call** dell'agente OpenCode.

- Invia via HTTP locale al plugin Obsidian **Action Tracker**: `POST http://127.0.0.1:27371/log`.
- Se l'endpoint non risponde, scrive **direttamente** il file Markdown nel vault.
- **Auto-start di Obsidian**: all'apertura del plugin, se Obsidian non è attivo lo avvia da solo
  e attende che l'endpoint risponda, così non ci sono problemi di connettività.

## Avvio in background

All'apertura di OpenCode il bridge avvia Obsidian **senza rubare il focus**:
- **Windows**: l'eseguibile viene avviato come processo in background con `windowsHide` — **nessuna finestra visibile**, nessun furto di focus e nessuna finestra che si mette davanti alle altre app;
- **macOS**: `open -g` (apre senza attivare l'app);
- **Linux**: `xdg-open`.

L'eseguibile viene cercato in `obsidianPath` / env `OBSIDIAN_EXE`, nel registro del protocollo
`obsidian://`, poi nei percorsi comuni. Se non lo trova, usa l'URI `obsidian://`.
Per disattivare: `autoStartObsidian: false`.

Quando vuoi usare Obsidian, aprilo normalmente (icona o `obsidian://open?vault=Vault1`):
il processo già in background verrà riutilizzato e comparirà la finestra.

## Auto-start

All'avvio del plugin (`setup`):

1. se `/health` risponde → non fa nulla;
2. se un processo Obsidian è già attivo → attende solo che l'endpoint sia pronto;
3. altrimenti avvia Obsidian:
   - con `obsidianPath` (o env `OBSIDIAN_EXE`) se configurato;
   - altrimenti via URI `obsidian://open?vault=<nome>` (Windows/macOS/Linux);
   - un lock in `%TEMP%` evita avvii doppi quando il plugin è caricato in più directory;
   - attende fino a `startupTimeoutMs` (default 30s).
4. Registra l'esito nel log, nel contesto `Sistema`.

## Contesto

Ogni voce viene raggruppata per **contesto**:

1. `options.context` se impostato;
2. altrimenti il nome del **repo git** (`git remote get-url origin`) della directory della sessione;
3. altrimenti il nome della **cartella**;
4. la home utente diventa `Generale`.

Esempi: `Action Log/opencode-unity-unreal-mcp.md`, `Action Log/phonebox-panel.md`,
`Action Log/Generale.md`, `Action Log/Sistema.md`.

## Perché e tag

Ogni voce contiene anche:
- **Perché**: il testo/ragionamento dell'assistente che precede il tool call (fallback
  all'ultima spiegazione della sessione);
- **tag `#topic/...`**: ricavati da parole chiave tecniche, per collegare nel grafo i compiti simili.

## Opzioni

| Campo | Default | Descrizione |
| --- | --- | --- |
| `enabled` | `true` | `false` disattiva il bridge. |
| `url` | `http://127.0.0.1:27371/log` | Endpoint del plugin Obsidian. |
| `vaultPath` | `F:\Obsidian_Vaults\Vault1\Vault1` | Vault per il fallback (o env `OBSIDIAN_VAULT_PATH`). |
| `logFolder` | `Action Log` | Sottocartella dei log. |
| `context` | – | Contesto fisso (salta la deduzione). |
| `includeInputDetail` | `true` | `false` per non includere l'input del tool. |
| `excludeTools` | `read, glob, grep, list` | Tool da non registrare (rumore). |
| `whyMaxChars` | `220` | Lunghezza massima del "Perché". |
| `maxTags` | `2` | Numero massimo di tag per voce. |
| `autoStartObsidian` | `true` | Avvia Obsidian se non è in esecuzione. |
| `obsidianPath` | – | Percorso esplicito dell'eseguibile (o env `OBSIDIAN_EXE`). |
| `obsidianVaultName` | nome cartella vault | Vault da aprire via URI. |
| `obsidianUri` | `obsidian://open?vault=<nome>` | URI esplicito di avvio. |
| `healthUrl` | derivato da `url` | URL di health check. |
| `startupTimeoutMs` | `30000` | Attesa massima dell'avvio di Obsidian. |

Esempio:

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

## Qualità del log

- I tool di sola lettura (`read`, `glob`, `grep`, `list`) non sono registrati di default.
- Il **Perché** è ripulito dal markdown, ridotto alla prima frase significativa e non ripetuto per ogni tool call dello stesso turno.
- I tag sono solo quelli "di progetto" (max 2 per voce): evitano di appiattire il grafo con tag generici come `config`/`json`/`log`.
- Il plugin Obsidian archivia automaticamente i log che superano 150 KB in `Action Log/_archive/`.

## Formato voce

```markdown
- `HH:mm:ss` **tool `nome`** — <dettaglio input> · `sessione`
  - **Perché:** <spiegazione>
  - #topic/git #topic/obsidian
```