"use strict";

/*
 * Action Tracker — plugin Obsidian
 *
 * Registra nel vault, organizzate per contesto, due tipi di eventi:
 *  1. Le azioni inviate dal bridge OpenCode via HTTP locale  (POST /log)
 *  2. Le modifiche ai file del vault (create/modify/rename/delete)
 *
 * Ogni voce contiene anche:
 *  - il "perché" (spiegazione fornita dal bridge)
 *  - tag #topic/... per collegare nel grafo i compiti simili
 *
 * Viene inoltre generata una nota indice "00 - Index.md" che collega tutti i
 * contesti e raggruppa gli argomenti condivisi.
 *
 * Endpoint locale (solo loopback):
 *   GET  http://127.0.0.1:27371/health
 *   POST http://127.0.0.1:27371/log
 *        body JSON: { context, action, detail?, why?, tags?, session?, ts? }
 */

const { Plugin, PluginSettingTab, Setting, Notice, Modal } = require("obsidian");
const http = require("http");
const fs = require("fs");
const path = require("path");

const DEFAULT_SETTINGS = {
  logFolder: "Action Log",
  port: 27371,
  trackVaultChanges: true,
  vaultContext: "Vault",
  debounceMs: 1500,
  maxFileKB: 150,
  rotate: true,
};

const INDEX_FILE = "00 - Index.md";

function pad(n) {
  return String(n).padStart(2, "0");
}

function safeName(value) {
  const cleaned = String(value || "Generale")
    .replace(/[\\/:*?"<>|#\[\]^]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || "Generale";
}

function sanitizeTag(value) {
  return String(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "")
    .slice(0, 48);
}

function oneLine(value, size) {
  const s = String(value || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const limit = size || 600;
  return s.length > limit ? s.slice(0, limit - 1) + "…" : s;
}

function formatDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatHeader(context, date) {
  return (
    "---\n" +
    "type: action-log\n" +
    `context: ${JSON.stringify(context)}\n` +
    `created: ${date}\n` +
    "tags:\n  - action-log\n" +
    "---\n\n" +
    `# Action Log — ${context}\n\n` +
    "> Indice: [[00 - Index]]\n\n"
  );
}

function formatLine(entry, d) {
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const action = entry.action || "azione";
  const detail = entry.detail ? ` — ${entry.detail}` : "";
  const session = entry.session ? ` · \`${entry.session}\`` : "";
  let out = `- \`${time}\` **${action}**${detail}${session}\n`;
  if (entry.why) out += `  - **Perché:** ${entry.why}\n`;
  if (entry.tags && entry.tags.length > 0) {
    const tags = entry.tags.map((t) => "#" + sanitizeTag(t)).filter((t) => t !== "#");
    if (tags.length > 0) out += `  - ${tags.join(" ")}\n`;
  }
  return out;
}

class RecordActionModal extends Modal {
  constructor(app, onSubmit) {
    super(app);
    this.onSubmit = onSubmit;
    this.context = "";
    this.detail = "";
    this.why = "";
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Registra azione" });

    new Setting(contentEl)
      .setName("Contesto")
      .setDesc("Es. phonebox, nome repo GitHub, Generale")
      .addText((t) => t.setPlaceholder("Generale").onChange((v) => (this.context = v)));

    new Setting(contentEl)
      .setName("Cosa è stato fatto")
      .addTextArea((t) => t.setPlaceholder("Azione / comando").onChange((v) => (this.detail = v)));

    new Setting(contentEl)
      .setName("Perché")
      .setDesc("Motivazione dell'azione")
      .addTextArea((t) => t.setPlaceholder("Perché è stato fatto").onChange((v) => (this.why = v)));

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Salva")
        .setCta()
        .onClick(() => {
          this.onSubmit({ context: this.context, detail: this.detail, why: this.why });
          this.close();
        }),
    );
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ActionTracker extends Plugin {
  async onload() {
    await this.loadSettings();
    this.loadedAt = Date.now();

    this.pending = new Map();
    this.createdAt = new Map();
    this.server = null;

    this.statusEl = this.addStatusBarItem();
    this.statusEl.setText("Action Tracker");

    this.addRibbonIcon("list-plus", "Registra azione", () => this.openRecordModal());
    this.addCommand({
      id: "record-action",
      name: "Registra azione nel log",
      callback: () => this.openRecordModal(),
    });
    this.addCommand({
      id: "refresh-index",
      name: "Aggiorna indice dei log",
      callback: () => this.refreshIndex(),
    });
    this.addCommand({
      id: "rotate-logs",
      name: "Ruota i log grandi ora",
      callback: () => {
        const dir = this.logDir();
        if (!dir) return;
        try {
          for (const f of fs.readdirSync(dir)) {
            if (!f.toLowerCase().endsWith(".md") || f === INDEX_FILE) continue;
            this.rotateIfNeeded(f.replace(/\.md$/i, ""), path.join(dir, f));
          }
          this.refreshIndex();
          new Notice("Rotazione completata");
        } catch (e) {
          console.error("[action-tracker] rotate command", e);
        }
      },
    });

    this.addSettingTab(new ActionTrackerSettingTab(this.app, this));

    if (this.settings.trackVaultChanges) this.registerVaultEvents();

    this.ensureFolder();
    this.startServer();

    setTimeout(() => this.refreshIndex(), 1200);

    new Notice(`Action Tracker attivo (porta ${this.settings.port})`);
  }

  onunload() {
    this.stopServer();
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  getBasePath() {
    const adapter = this.app.vault && this.app.vault.adapter;
    return adapter && adapter.basePath ? adapter.basePath : null;
  }

  logDir() {
    const base = this.getBasePath();
    if (!base) return null;
    return path.join(base, this.settings.logFolder);
  }

  ensureFolder() {
    const dir = this.logDir();
    if (!dir) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      console.error("[action-tracker] mkdir", e);
    }
  }

  isInLogFolder(p) {
    const folder = this.settings.logFolder.replace(/\\/g, "/").replace(/\/+$/, "");
    const norm = String(p || "").replace(/\\/g, "/");
    return norm === folder || norm.startsWith(folder + "/") || norm.startsWith(".obsidian/");
  }

  registerVaultEvents() {
    // Ignora gli eventi dei primi 3s (scansione iniziale del vault all'avvio).
    const skip = (file) => !file || this.isInLogFolder(file.path) || Date.now() - this.loadedAt < 3000;

    this.registerEvent(
      this.app.vault.on("create", (f) => {
        if (skip(f)) return;
        this.createdAt.set(f.path, Date.now());
        this.log("creato", f.path);
      }),
    );

    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (skip(f)) return;
        const at = this.createdAt.get(f.path);
        if (at && Date.now() - at < 10000) return;
        this.schedule("modify:" + f.path, 800, () => this.log("modificato", f.path));
      }),
    );

    this.registerEvent(
      this.app.vault.on("delete", (f) => {
        if (skip(f)) return;
        this.log("eliminato", f.path);
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        if (skip(f)) return;
        this.log("rinominato", `${oldPath} → ${f.path}`);
      }),
    );
  }

  schedule(key, ms, fn) {
    const prev = this.pending.get(key);
    if (prev) clearTimeout(prev);
    this.pending.set(
      key,
      setTimeout(() => {
        this.pending.delete(key);
        fn();
      }, ms),
    );
  }

  log(action, detail) {
    this.appendEntry({
      context: this.settings.vaultContext,
      action: `vault ${action}`,
      detail,
      why: "Modifica del vault rilevata automaticamente dal watcher.",
      tags: ["vault"],
    });
  }

  openRecordModal() {
    new RecordActionModal(this.app, ({ context, detail, why }) => {
      this.appendEntry({ context: context || "Generale", action: "manuale", detail, why });
      new Notice("Azione registrata");
    }).open();
  }

  // Ruota i log troppo grandi in Action Log/_archive per tenere le note leggibili.
  rotateIfNeeded(context, file) {
    if (!this.settings.rotate) return;
    try {
      if (!fs.existsSync(file)) return;
      const stat = fs.statSync(file);
      const max = (Number(this.settings.maxFileKB) || 150) * 1024;
      if (stat.size <= max) return;
      const archive = path.join(path.dirname(file), "_archive");
      fs.mkdirSync(archive, { recursive: true });
      const d = new Date();
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
      const target = path.join(archive, `${context}-${stamp}.md`);
      fs.renameSync(file, target);
      console.log(`[action-tracker] log ruotato: ${context} -> _archive/${path.basename(target)}`);
    } catch (e) {
      console.error("[action-tracker] rotate", e);
    }
  }

  appendEntry(entry) {
    const dir = this.logDir();
    if (!dir) {
      console.error("[action-tracker] basePath non disponibile");
      return;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      const context = safeName(entry.context || "Generale");
      const file = path.join(dir, context + ".md");
      const d = entry.ts ? new Date(entry.ts) : new Date();

      this.rotateIfNeeded(context, file);
      if (!fs.existsSync(file)) {
        fs.writeFileSync(file, formatHeader(context, formatDate(d)), "utf8");
      }

      const full = {
        action: entry.action || "azione",
        detail: entry.detail ? oneLine(entry.detail, 300) : "",
        why: entry.why ? oneLine(entry.why, 600) : "",
        session: entry.session || "",
        tags: Array.isArray(entry.tags) ? entry.tags : [],
      };
      fs.appendFileSync(file, formatLine(full, d), "utf8");

      this.schedule("index", 2500, () => this.refreshIndex());
    } catch (e) {
      console.error("[action-tracker] append", e);
    }
  }

  // Rigenera la nota indice che collega tutti i contesti e raggruppa i topic condivisi.
  refreshIndex() {
    const dir = this.logDir();
    if (!dir) return;
    try {
      if (!fs.existsSync(dir)) return;
      const files = fs
        .readdirSync(dir)
        .filter((f) => f.toLowerCase().endsWith(".md") && f !== INDEX_FILE)
        .filter((f) => {
          try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; }
        });

      const contexts = [];
      const topicMap = new Map();

      for (const f of files) {
        const name = f.replace(/\.md$/i, "");
        let content = "";
        try {
          content = fs.readFileSync(path.join(dir, f), "utf8");
        } catch {
          continue;
        }
        const count = (content.match(/^- `/gm) || []).length;
        const tags = new Set((content.match(/#topic\/[a-z0-9_-]+/g) || []).map((t) => t.slice(1)));
        contexts.push({ name, count, tags });
        for (const tag of tags) {
          if (!topicMap.has(tag)) topicMap.set(tag, new Set());
          topicMap.get(tag).add(name);
        }
      }

      contexts.sort((a, b) => a.name.localeCompare(b.name));

      const lines = [];
      lines.push("---");
      lines.push("type: action-log-index");
      lines.push(`created: ${formatDate(new Date())}`);
      lines.push("tags:");
      lines.push("  - action-log");
      lines.push("  - index");
      lines.push("---");
      lines.push("");
      lines.push("# Action Log — Indice");
      lines.push("");
      lines.push(
        "Hub dei log per contesto. Le note sono collegate tra loro dai tag `#topic/...` " +
          "che indicano i compiti simili.",
      );
      lines.push("");
      lines.push("## Contesti");
      lines.push("");
      if (contexts.length === 0) {
        lines.push("_Nessun log ancora._");
      } else {
        for (const c of contexts) lines.push(`- [[${c.name}]] — ${c.count} voci`);
      }

      const shared = [...topicMap.entries()]
        .filter(([, set]) => set.size >= 2)
        .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));

      lines.push("");
      lines.push("## Compiti simili (argomenti condivisi)");
      lines.push("");
      if (shared.length === 0) {
        lines.push("_Nessun argomento condiviso tra più contesti (ancora)._");
      } else {
        for (const [tag, set] of shared) {
          lines.push(`### #${tag}`);
          for (const name of [...set].sort()) lines.push(`- [[${name}]]`);
          lines.push("");
        }
      }

      const next = lines.join("\n") + "\n";
      const indexFile = path.join(dir, INDEX_FILE);
      const prev = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, "utf8") : "";
      if (prev !== next) fs.writeFileSync(indexFile, next, "utf8");
    } catch (e) {
      console.error("[action-tracker] refreshIndex", e);
    }
  }

  startServer() {
    const port = Number(this.settings.port) || 27371;

    this.server = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "content-type");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if ((req.method === "GET" && req.url && req.url.split("?")[0] === "/health") || (req.method === "GET" && req.url === "/")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, plugin: "action-tracker" }));
        return;
      }

      if (req.method === "POST" && req.url && req.url.split("?")[0] === "/log") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
          if (body.length > 2000000) req.destroy();
        });
        req.on("end", () => {
          try {
            const data = JSON.parse(body || "{}");
            this.appendEntry({
              context: data.context,
              action: data.action,
              detail: data.detail,
              why: data.why,
              tags: data.tags,
              session: data.session,
              ts: data.ts,
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          } catch (e) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(e) }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    this.server.on("error", (e) => {
      console.error("[action-tracker] server", e);
      new Notice(`Action Tracker: porta ${port} non disponibile`);
    });

    try {
      this.server.listen(port, "127.0.0.1", () => {
        if (this.statusEl) this.statusEl.setText(`Action Tracker :${port}`);
      });
    } catch (e) {
      console.error("[action-tracker] listen", e);
    }
  }

  stopServer() {
    if (this.server) {
      try {
        this.server.close();
      } catch (e) {
        /* ignore */
      }
      this.server = null;
    }
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class ActionTrackerSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Cartella log")
      .setDesc("Cartella nel vault in cui salvare i log (una nota per contesto).")
      .addText((t) =>
        t.setValue(this.plugin.settings.logFolder).onChange(async (v) => {
          this.plugin.settings.logFolder = v || "Action Log";
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Porta HTTP")
      .setDesc("Endpoint locale per il bridge OpenCode (127.0.0.1).")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.port)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (n > 0) {
            this.plugin.settings.port = n;
            await this.plugin.saveSettings();
          }
        }),
      );

    new Setting(containerEl)
      .setName("Contesto modifiche vault")
      .setDesc("Nome del file di log per create/modify/rename/delete.")
      .addText((t) =>
        t.setValue(this.plugin.settings.vaultContext).onChange(async (v) => {
          this.plugin.settings.vaultContext = v || "Vault";
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Traccia modifiche del vault")
      .setDesc("Registra create/modify/rename/delete dei file del vault.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.trackVaultChanges).onChange(async (v) => {
          this.plugin.settings.trackVaultChanges = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Dimensione massima log (KB)")
      .setDesc("Oltre questa dimensione la nota viene archiviata in _archive e ricreato un log pulito.")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.maxFileKB)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (n > 0) {
            this.plugin.settings.maxFileKB = n;
            await this.plugin.saveSettings();
          }
        }),
      );

    new Setting(containerEl)
      .setName("Rotazione automatica")
      .setDesc("Archivia automaticamente i log che superano la dimensione massima.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.rotate).onChange(async (v) => {
          this.plugin.settings.rotate = v;
          await this.plugin.saveSettings();
        }),
      );
  }
}

module.exports = ActionTracker;