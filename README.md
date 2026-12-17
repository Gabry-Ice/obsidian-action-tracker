# obsidian-action-tracker

Tieni traccia di **ogni azione dell'agente [OpenCode](https://opencode.ai)** e delle **modifiche al tuo vault Obsidian**, salvando tutto in note Markdown organizzate per contesto — con la spiegazione del *perché* e con i nodi collegati per compiti simili.

Il progetto è composto da due parti che lavorano insieme:

| Parte | Dove gira | Ruolo |
| --- | --- | --- |
| **Action Tracker** | Obsidian (plugin, desktop) | Espone un endpoint HTTP locale, annota le modifiche del vault e genera l'indice |
| **obsidian-action-log** | OpenCode (plugin server) | Intercetta i tool call dell'agente e li invia al vault |

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## Cosa fa

- **Traccia le azioni dell'agente**: ogni tool call (shell, write, edit, MCP, …) finisce nel vault.
- **Traccia le modifiche del vault**: file creati / modificati / rinominati / eliminati.
- **Organizza per contesto**: nome del repo git → nome della cartella → `Generale`; le modifiche del vault vanno in `Vault`.
- **Spiega il perché**: cattura il testo/ragionamento dell'assistente che precede il tool call e lo salva come `**Perché:**`.
- **Collega i compiti simili**: tag `#topic/...` (es. `#topic/git`, `#topic/unity`) che nel **grafo** di Obsidian uniscono le note con argomenti condivisi.
- **Indice automatico**: `Action Log/00 - Index.md` collega tutti i contesti e raggruppa gli argomenti condivisi.
- **Log leggibili**: rotazione automatica oltre 150 KB in `Action Log/_archive/`; indice senza tag generici.
- **Voci essenziali**: i tool di sola lettura non sono registrati, il "Perché" è breve e non ripetuto, max 2 tag per voce.
- **Fallback**: se Obsidian è chiuso, il bridge scrive direttamente il Markdown nel vault — il tracciamento non si interrompe mai.
- **Auto-start**: all'apertura del plugin, se Obsidian non è attivo viene avviato automaticamente **in background senza finestra visibile** e si attende che l'endpoint risponda — nessun furto di focus, nessun problema di connettività.

## Architettura

```text
OpenCode (agente)
   │  ogni tool call + testo "perché"
   ▼
Plugin OpenCode "obsidian-action-log"
   │  HTTP POST /log
   ▼
Plugin Obsidian "Action Tracker"  ──▶  Action Log/<contesto>.md
   ▲                                         │
   └── watcher vault (create/modify/…) ──────┘
                                             ▼
                                    Action Log/00 - Index.md
```

---

## Installazione

### 1. Plugin Obsidian

Il plugin è **solo desktop** (usa Node `http`/`fs`).

**Manuale:**
1. Copia `main.js` e `manifest.json` in `<Vault>/.obsidian/plugins/action-tracker/`.
2. Obsidian → **Impostazioni → Plugin della community** → disattiva la *Modalità limitata* e attiva **Action Tracker**.
3. In basso deve comparire `Action Tracker :27371`.

**Con [BRAT](https://github.com/TfTHacker/obsidian42-brat):** aggiungi il repository
`Gabry-Ice/obsidian-action-tracker` (usa l'ultima release).

### 2. Bridge OpenCode

```sh
opencode plugin add github:Gabry-Ice/obsidian-action-tracker#main::path:opencode-bridge
```

Oppure copia la cartella `opencode-bridge/` in `~/.config/opencode/plugins/obsidian-action-log/`.

Avvia OpenCode e verifica:

```sh
opencode mcp list      # oppure apri /mcps
```

---

## Formato del log

```markdown
- `19:53:22` **tool `shell`** — command: npm test · `d853b6d8`
  - **Perché:** eseguo i test per verificare che la modifica non abbia rotto nulla.
  - #topic/node #topic/git
```

- `Perché`: spiegazione catturata dall'assistente (fallback all'ultima spiegazione della sessione).
- Tag `#topic/...`: alimentano i collegamenti nel grafo di Obsidian.

## Indice e compiti simili

`Action Log/00 - Index.md` viene rigenerato automaticamente:

```markdown
## Contesti
- [[Generale]] — 44 voci
- [[Vault]] — 10 voci

## Compiti simili (argomenti condivisi)
### #topic/git
- [[Generale]]
- [[ProgettoA]]
```

Nel **grafo** di Obsidian: il nodo `00 - Index` collega tutti i contesti, e i nodi `#topic/...` collegano le note con compiti simili.

---

## Configurazione

### Plugin Obsidian (Impostazioni → Action Tracker)

| Impostazione | Default | Descrizione |
| --- | --- | --- |
| Cartella log | `Action Log` | Sottocartella del vault |
| Porta HTTP | `27371` | Endpoint locale (`127.0.0.1`) |
| Contesto modifiche vault | `Vault` | Nome del log per le modifiche |
| Traccia modifiche del vault | on | Watcher create/modify/rename/delete |
| Dimensione massima log | `150` KB | Soglia di rotazione |
| Rotazione automatica | on | Archivia i log grandi in `_archive/` |

### Bridge OpenCode (opzioni)

| Campo | Default | Descrizione |
| --- | --- | --- |
| `enabled` | `true` | Disattiva il bridge |
| `url` | `http://127.0.0.1:27371/log` | Endpoint del plugin Obsidian |
| `vaultPath` | `F:\Obsidian_Vaults\Vault1\Vault1` | Vault per il fallback (o env `OBSIDIAN_VAULT_PATH`) |
| `logFolder` | `Action Log` | Sottocartella dei log |
| `context` | – | Contesto fisso (salta la deduzione) |
| `includeInputDetail` | `true` | Includi il dettaglio dell'input |
| `autoStartObsidian` | `true` | Avvia Obsidian se non è in esecuzione |
| `obsidianPath` | – | Percorso eseguibile di Obsidian (o env `OBSIDIAN_EXE`) |
| `obsidianVaultName` | nome cartella vault | Vault da aprire via URI |
| `obsidianUri` | `obsidian://open?vault=<nome>` | URI esplicito di avvio |
| `startupTimeoutMs` | `30000` | Attesa massima avvio Obsidian (ms) |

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

## Endpoint locale

```text
GET  http://127.0.0.1:27371/health
POST http://127.0.0.1:27371/log
     { context, action, detail?, why?, tags?, session?, ts? }
```

Ascolta **solo** su `127.0.0.1`.

## Note

- Solo desktop: il plugin Obsidian richiede Node (`http`, `fs`).
- I log includono i comandi eseguiti dall'agente: possono contenere dati sensibili.
- Le voci create prima dell'attivazione della cattura del "perché" non hanno la spiegazione (non recuperabile).

## Licenza

[MIT](LICENSE) © Gabry-Ice