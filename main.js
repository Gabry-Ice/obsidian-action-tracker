"use strict";

/*
 * Action Tracker - Obsidian plugin
 *
 * Records two kinds of events in the vault, organized by context:
 *  1. Actions sent by the OpenCode bridge over local HTTP (POST /log)
 *  2. Vault file changes (create/modify/rename/delete)
 *
 * Each entry also contains:
 *  - the "why" (rationale provided by the bridge)
 *  - #topic/... tags to link similar tasks in the graph
 *
 * It also generates an index note "00 - Index.md" that links all contexts
 * and groups shared topics.
 *
 * Local endpoint (loopback only):
 *   GET  http://127.0.0.1:27371/health
 *   POST http://127.0.0.1:27371/log
 *        JSON body: { context, action, detail?, why?, tags?, session?, ts? }
 */

const { Plugin, PluginSettingTab, Setting, Notice, Modal } = require("obsidian");
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_SETTINGS = {
  logFolder: "Action Log",
  port: 27371,
  trackVaultChanges: true,
  vaultContext: "Vault",
  debounceMs: 1500,
  maxFileKB: 150,
  rotate: true,
  autoCloseWithOpenCode: true,
  watchdogMs: 5000,
};

const INDEX_FILE = "00 - Index.md";

function ownerFilePath() {
  return path.join(os.tmpdir(), "opencode-obsidian-action-tracker.owner.json");
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !e || e.code !== "ESRCH";
  }
}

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
    "> Index: [[00 - Index]]\n\n"
  );
}

function formatLine(entry, d) {
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const action = entry.action || "action";
  const detail = entry.detail ? ` — ${entry.detail}` : "";
  const session = entry.session ? ` · \`${entry.session}\`` : "";
  let out = `- \`${time}\` **${action}**${detail}${session}\n`;
  if (entry.why) out += `  - **Why:** ${entry.why}\n`;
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
    contentEl.createEl("h3", { text: "Record an action" });

    new Setting(contentEl)
      .setName("Context")
      .setDesc("E.g. phonebox, a GitHub repo name, General")
      .addText((t) => t.setPlaceholder("General").onChange((v) => (this.context = v)));

    new Setting(contentEl)
      .setName("What was done")
      .addTextArea((t) => t.setPlaceholder("Action / command").onChange((v) => (this.detail = v)));

    new Setting(contentEl)
      .setName("Why")
      .setDesc("Reason for the action")
      .addTextArea((t) => t.setPlaceholder("Why it was done").onChange((v) => (this.why = v)));

    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("Save")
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

    this.addRibbonIcon("list-plus", "Record an action", () => this.openRecordModal());
    this.addCommand({
      id: "record-action",
      name: "Record an action in the log",
      callback: () => this.openRecordModal(),
    });
    this.addCommand({
      id: "refresh-index",
      name: "Refresh the log index",
      callback: () => this.refreshIndex(),
    });
    this.addCommand({
      id: "rotate-logs",
      name: "Rotate large logs now",
      callback: () => {
        const dir = this.logDir();
        if (!dir) return;
        try {
          for (const f of fs.readdirSync(dir)) {
            if (!f.toLowerCase().endsWith(".md") || f === INDEX_FILE) continue;
            this.rotateIfNeeded(f.replace(/\.md$/i, ""), path.join(dir, f));
          }
          this.refreshIndex();
          new Notice("Rotation complete");
        } catch (e) {
          console.error("[action-tracker] rotate command", e);
        }
      },
    });

    this.addSettingTab(new ActionTrackerSettingTab(this.app, this));

    if (this.settings.trackVaultChanges) this.registerVaultEvents();

    this.ensureFolder();
    this.startServer();
    this.startWatchdog();

    setTimeout(() => this.refreshIndex(), 1200);

    new Notice(`Action Tracker active (port ${this.settings.port})`);
  }

  onunload() {
    this.stopWatchdog();
    this.stopServer();
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  // Quit Obsidian when the OpenCode process that started it exits.
  startWatchdog() {
    this.stopWatchdog();
    const interval = Number(this.settings.watchdogMs) || 5000;
    this.watchdogTimer = setInterval(() => {
      if (!this.settings.autoCloseWithOpenCode) return;
      let owner;
      try {
        owner = JSON.parse(fs.readFileSync(ownerFilePath(), "utf8").replace(/^\uFEFF/, ""));
      } catch {
        return;
      }
      if (!owner || typeof owner.ownerPid !== "number") return;
      if (pidAlive(owner.ownerPid)) return;
      console.log("[action-tracker] OpenCode exited: closing Obsidian");
      this.stopWatchdog();
      this.quitObsidian();
    }, interval);
  }

  stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  quitObsidian() {
    try {
      const electron = require("electron");
      if (electron && electron.remote && electron.remote.app) {
        electron.remote.app.quit();
        return;
      }
    } catch (e) {
      /* fall back to window.close() */
    }
    try {
      window.close();
    } catch (e) {
      console.error("[action-tracker] quit", e);
    }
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
    // Ignore events from the first 3s (initial vault scan on startup).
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
      why: "Vault change detected automatically by the watcher.",
      tags: ["vault"],
    });
  }

  openRecordModal() {
    new RecordActionModal(this.app, ({ context, detail, why }) => {
      this.appendEntry({ context: context || "Generale", action: "manuale", detail, why });
      new Notice("Action recorded");
    }).open();
  }

  // Rotate oversized logs into Action Log/_archive to keep notes readable.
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
      console.log(`[action-tracker] log rotated: ${context} -> _archive/${path.basename(target)}`);
    } catch (e) {
      console.error("[action-tracker] rotate", e);
    }
  }

  appendEntry(entry) {
    const dir = this.logDir();
    if (!dir) {
      console.error("[action-tracker] basePath unavailable");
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
        action: entry.action || "action",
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

  // Regenerate the index note that links all contexts and groups shared topics.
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
      lines.push("# Action Log — Index");
      lines.push("");
      lines.push(
        "Hub for logs by context. Notes are linked through `#topic/...` tags " +
          "that indicate similar tasks.",
      );
      lines.push("");
      lines.push("## Contexts");
      lines.push("");
      if (contexts.length === 0) {
        lines.push("_No logs yet._");
      } else {
        for (const c of contexts) lines.push(`- [[${c.name}]] — ${c.count} entries`);
      }

      const shared = [...topicMap.entries()]
        .filter(([, set]) => set.size >= 2)
        .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));

      lines.push("");
      lines.push("## Similar tasks (shared topics)");
      lines.push("");
      if (shared.length === 0) {
        lines.push("_No topic shared by multiple contexts (yet)._");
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
      new Notice(`Action Tracker: port ${port} unavailable`);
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
      .setName("Log folder")
      .setDesc("Vault subfolder where logs are saved (one note per context).")
      .addText((t) =>
        t.setValue(this.plugin.settings.logFolder).onChange(async (v) => {
          this.plugin.settings.logFolder = v || "Action Log";
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("HTTP port")
      .setDesc("Local endpoint for the OpenCode bridge (127.0.0.1).")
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
      .setName("Vault changes context")
      .setDesc("Log file name for create/modify/rename/delete events.")
      .addText((t) =>
        t.setValue(this.plugin.settings.vaultContext).onChange(async (v) => {
          this.plugin.settings.vaultContext = v || "Vault";
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Track vault changes")
      .setDesc("Record create/modify/rename/delete of vault files.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.trackVaultChanges).onChange(async (v) => {
          this.plugin.settings.trackVaultChanges = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Max log size (KB)")
      .setDesc("Above this size the note is archived in _archive and a fresh log is created.")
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
      .setName("Automatic rotation")
      .setDesc("Automatically archive logs that exceed the maximum size.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.rotate).onChange(async (v) => {
          this.plugin.settings.rotate = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Close Obsidian with OpenCode")
      .setDesc("Automatically quit Obsidian when the OpenCode instance that started it exits.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoCloseWithOpenCode).onChange(async (v) => {
          this.plugin.settings.autoCloseWithOpenCode = v;
          await this.plugin.saveSettings();
        }),
      );
  }
}

module.exports = ActionTracker;