import { Plugin } from "@opencode/plugin"
import { existsSync, promises as fs } from "node:fs"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"

/**
 * obsidian-action-log (auto-start Obsidian in background)
 *
 * Bridge OpenCode -> vault Obsidian. Per ogni tool call dell'agente invia una voce al
 * plugin Obsidian "Action Tracker" via HTTP locale (POST /log). Se l'endpoint non è
 * raggiungibile scrive direttamente il file Markdown nel vault.
 *
 * Ogni voce contiene:
 *  - l'azione e il dettaglio (comando/percorso)
 *  - il "perché": il testo/ragionamento dell'assistente che precede il tool call
 *  - tag `#topic/...` per collegare nel grafo i compiti simili
 */

interface Options {
  enabled?: boolean
  url?: string
  vaultPath?: string
  logFolder?: string
  context?: string
  includeInputDetail?: boolean
  /** Tool da non registrare (default: read, glob, grep, list). */
  excludeTools?: string[]
  /** Lunghezza massima del "Perché" (default 220). */
  whyMaxChars?: number
  /** Numero massimo di tag per voce (default 2). */
  maxTags?: number
  /** Avvia Obsidian automaticamente se non è in esecuzione (default true). */
  autoStartObsidian?: boolean
  /** Percorso esplicito dell'eseguibile di Obsidian (opzionale). */
  obsidianPath?: string
  /** Nome del vault da aprire via URI (default: nome cartella del vault). */
  obsidianVaultName?: string
  /** URI esplicito per avviare Obsidian (opzionale). */
  obsidianUri?: string
  /** URL di health check (default derivato da `url`). */
  healthUrl?: string
  /** Tempo massimo di attesa dell'avvio di Obsidian in ms (default 30000). */
  startupTimeoutMs?: number
}

interface Entry {
  context: string
  action: string
  detail?: string
  why?: string
  tags?: string[]
  session?: string
  ts: number
}

const PLUGIN_ID = "obsidian-action-log"
const DEFAULT_URL = "http://127.0.0.1:27371/log"
const DEFAULT_VAULT = process.env.OBSIDIAN_VAULT_PATH ?? "F:\\Obsidian_Vaults\\Vault1\\Vault1"
const IS_WINDOWS = process.platform === "win32"

const execFileAsync = promisify(execFile)

// Parole chiave usate per ricavare i tag degli argomenti (compiti simili).
// Solo argomenti "di progetto": evita tag generici che appiattiscono il grafo.
const TOPIC_KEYWORDS = [
  "unity",
  "unreal",
  "obsidian",
  "opencode",
  "phonebox",
  "mcp",
  "git",
  "github",
  "plugin",
  "release",
  "deploy",
  "android",
  "ios",
  "docker",
  "python",
  "autodesk",
]

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

function norm(p: string): string {
  const s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "")
  return IS_WINDOWS ? s.toLowerCase() : s
}

function safeName(value: string): string {
  const cleaned = String(value || "Generale")
    .replace(/[\\/:*?"<>|#\[\]^]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
  return cleaned || "Generale"
}

function sanitizeTag(value: string): string {
  return String(value)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_/-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "")
    .slice(0, 48)
}

function oneLine(value: string, size = 600): string {
  const s = String(value || "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return s.length > size ? s.slice(0, size - 1) + "…" : s
}

// Trasforma il preambolo dell'assistente in una motivazione breve e leggibile.
function cleanWhy(value: string, size = 220): string {
  let s = String(value || "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[`*_>#]/g, "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  s = s.replace(/^(capisco|ok|bene|certo|va bene|allora|ora|provo|perfetto)[,.;:]?\s+/i, "")
  if (!s) return ""
  const sentences = s.split(/(?<=[.!?])\s+/).filter((x) => x.trim().length >= 25)
  let out = (sentences[0] ?? s).trim()
  if (out.length > size) out = out.slice(0, size - 1) + "…"
  return out
}

function isHome(dir: string): boolean {
  const home = process.env.USERPROFILE ?? process.env.HOME
  return !!home && norm(dir) === norm(home)
}

function trunc(value: string, size = 300): string {
  const s = oneLine(value, size)
  return s
}

function summarize(input: unknown): string {
  if (input == null) return ""
  if (typeof input !== "object") return trunc(String(input))
  const obj = input as Record<string, unknown>
  const priority = [
    "command",
    "filePath",
    "file_path",
    "path",
    "pattern",
    "query",
    "url",
    "agent",
    "description",
    "prompt",
    "text",
  ]
  for (const key of priority) {
    const value = obj[key]
    if (value != null && (typeof value === "string" || typeof value === "number")) {
      return `${key}: ${trunc(String(value))}`
    }
  }
  try {
    return trunc(JSON.stringify(obj))
  } catch {
    return ""
  }
}

function detectTopics(text: string): string[] {
  const lower = " " + String(text || "").toLowerCase() + " "
  const found: string[] = []
  for (const keyword of TOPIC_KEYWORDS) {
    if (found.length >= 4) break
    const re = new RegExp(`(^|[^a-z0-9])${keyword}([^a-z0-9]|$)`)
    if (re.test(lower)) found.push(keyword)
  }
  return found
}

function buildTags(detail: string, why: string, maxTags = 2): string[] {
  let topics = detectTopics(detail)
  if (topics.length === 0) topics = detectTopics(why)
  const tags = new Set<string>()
  for (const t of topics) {
    if (tags.size >= maxTags) break
    const tag = sanitizeTag(`topic/${t}`)
    if (tag) tags.add(tag)
  }
  return [...tags]
}

function shortSession(id: unknown): string {
  const s = String(id || "")
  return s ? s.replace(/^ses_/, "").slice(0, 8) : ""
}

function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function formatHeader(context: string, date: string): string {
  return (
    "---\n" +
    "type: action-log\n" +
    `context: ${JSON.stringify(context)}\n` +
    `created: ${date}\n` +
    "tags:\n  - action-log\n" +
    "---\n\n" +
    `# Action Log — ${context}\n\n` +
    "> Indice: [[00 - Index]]\n\n"
  )
}

function formatLine(entry: Entry, d: Date): string {
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  const detail = entry.detail ? ` — ${entry.detail}` : ""
  const session = entry.session ? ` · \`${entry.session}\`` : ""
  let out = `- \`${time}\` **${entry.action}**${detail}${session}\n`
  if (entry.why) out += `  - **Perché:** ${entry.why}\n`
  if (entry.tags && entry.tags.length > 0) {
    const tags = entry.tags.map((t) => "#" + sanitizeTag(t)).filter((t) => t !== "#")
    if (tags.length > 0) out += `  - ${tags.join(" ")}\n`
  }
  return out
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const options = (ctx.options ?? {}) as unknown as Options
    if (options.enabled === false) return

    const url = options.url ?? DEFAULT_URL
    const vaultPath = options.vaultPath ?? DEFAULT_VAULT
    const logFolder = options.logFolder ?? "Action Log"
    const fixedContext = options.context
    const includeDetail = options.includeInputDetail !== false
    const excludeTools = new Set(
      (options.excludeTools ?? ["read", "glob", "grep", "list"]).map((t) => String(t).toLowerCase()),
    )
    const whyMaxChars = options.whyMaxChars ?? 220
    const maxTags = options.maxTags ?? 2

    const autoStartObsidian = options.autoStartObsidian !== false
    const vaultName = options.obsidianVaultName ?? (basename(vaultPath) || "Vault1")
    const healthUrl = options.healthUrl ?? url.replace(/\/log\/?$/i, "") + "/health"
    const startupTimeoutMs = options.startupTimeoutMs ?? 30000
    const startLockPath = join(tmpdir(), "opencode-obsidian-action-log.start.lock")

    const names = new Map<string, string>()
    const textByMsg = new Map<string, string>()
    const reasonByMsg = new Map<string, string>()
    const lastTextBySession = new Map<string, string>()
    const lastReasonBySession = new Map<string, string>()
    const seen = new Set<string>()
    const contextCache = new Map<string, string>()
    const repoCache = new Map<string, string | undefined>()
    const lastWhyByContext = new Map<string, string>()

    function msgKey(sessionID: unknown, messageID: unknown): string {
      return `${String(sessionID || "")}:${String(messageID || "")}`
    }

    async function gitRepo(dir: string): Promise<string | undefined> {
      const key = norm(dir)
      if (repoCache.has(key)) return repoCache.get(key)
      let result: string | undefined
      try {
        const { stdout } = await execFileAsync("git", ["-C", dir, "remote", "get-url", "origin"], {
          timeout: 2500,
          windowsHide: true,
        })
        const raw = String(stdout).trim()
        if (raw) {
          const seg = raw.replace(/\.git$/i, "").split(/[\\/:]/).filter(Boolean).pop()
          if (seg) result = seg
        }
      } catch {
        result = undefined
      }
      repoCache.set(key, result)
      return result
    }

    async function resolveContext(dir?: string): Promise<string> {
      if (fixedContext) return safeName(fixedContext)
      const target = dir || ctx.location?.directory || ""
      const key = norm(target)
      const cached = contextCache.get(key)
      if (cached) return cached

      let name: string
      if (!target || isHome(target)) {
        name = "Generale"
      } else {
        name = (await gitRepo(target)) || basename(target) || "Generale"
      }
      name = safeName(name)
      contextCache.set(key, name)
      return name
    }

    function sleep(ms: number): Promise<void> {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }

    async function endpointUp(): Promise<boolean> {
      try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(1200) })
        return response.ok
      } catch {
        return false
      }
    }

    async function waitForEndpoint(timeoutMs: number): Promise<boolean> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await endpointUp()) return true
        await sleep(1000)
      }
      return false
    }

    async function isObsidianRunning(): Promise<boolean> {
      try {
        if (IS_WINDOWS) {
          const { stdout } = await execFileAsync("tasklist", ["/FI", "IMAGENAME eq Obsidian.exe", "/NH"], {
            timeout: 3000,
            windowsHide: true,
          })
          return /obsidian\.exe/i.test(String(stdout))
        }
        const binary = process.platform === "darwin" ? "Obsidian" : "obsidian"
        const { stdout } = await execFileAsync("pgrep", ["-x", binary], { timeout: 3000 })
        return String(stdout).trim().length > 0
      } catch {
        return false
      }
    }

    async function acquireStartLock(): Promise<boolean> {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const handle = await fs.open(startLockPath, "wx")
          await handle.writeFile(String(Date.now()))
          await handle.close()
          return true
        } catch {
          const stat = await fs.stat(startLockPath).catch(() => undefined)
          if (stat && Date.now() - stat.mtimeMs > 45000) {
            await fs.unlink(startLockPath).catch(() => {})
            continue
          }
          return false
        }
      }
      return false
    }

    async function releaseStartLock(): Promise<void> {
      await fs.unlink(startLockPath).catch(() => {})
    }

    // Trova l'eseguibile di Obsidian: opzione/esenv, registro del protocollo, percorsi comuni.
    async function findObsidianExe(): Promise<string | undefined> {
      const explicit = options.obsidianPath ?? process.env.OBSIDIAN_EXE
      if (explicit && existsSync(explicit)) return explicit
      if (!IS_WINDOWS) return undefined

      try {
        const { stdout } = await execFileAsync(
          "reg",
          ["query", "HKCR\\obsidian\\shell\\open\\command", "/ve"],
          { timeout: 3000, windowsHide: true },
        )
        const match = String(stdout).match(/"([^"]+\.exe)"/i)
        if (match && existsSync(match[1])) return match[1]
      } catch {
        /* registro non disponibile */
      }

      const local = process.env.LOCALAPPDATA ?? ""
      const candidates = [
        join(local, "Obsidian", "Obsidian.exe"),
        "C:\\Program Files\\Obsidian\\Obsidian.exe",
        "F:\\Obsidian\\Obsidian.exe",
      ]
      return candidates.find((p) => existsSync(p))
    }

    async function launchObsidian(): Promise<boolean> {
      try {
        if (IS_WINDOWS) {
          const exe = await findObsidianExe()
          if (!exe) {
            console.warn(`[${PLUGIN_ID}] eseguibile Obsidian non trovato: usa obsidianPath o OBSIDIAN_EXE`)
            return false
          }
          // windowsHide: true -> nessuna finestra visibile, nessun furto di focus.
          spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: true }).unref()
          return true
        }
        if (process.platform === "darwin") {
          // -g: apre senza portare l'app in primo piano.
          spawn("/usr/bin/open", ["-g", options.obsidianUri ?? `obsidian://open?vault=${encodeURIComponent(vaultName)}`], {
            detached: true,
            stdio: "ignore",
          }).unref()
          return true
        }
        spawn("xdg-open", [options.obsidianUri ?? `obsidian://open?vault=${encodeURIComponent(vaultName)}`], {
          detached: true,
          stdio: "ignore",
        }).unref()
        return true
      } catch (e) {
        console.error(`[${PLUGIN_ID}] avvio Obsidian fallito`, e)
        return false
      }
    }

    // Se Obsidian non è attivo lo avvia, poi attende che l'endpoint risponda.
    async function ensureObsidian(): Promise<void> {
      if (!autoStartObsidian) return
      if (await endpointUp()) return

      if (await isObsidianRunning()) {
        await waitForEndpoint(startupTimeoutMs)
        return
      }

      if (!(await acquireStartLock())) {
        await waitForEndpoint(startupTimeoutMs)
        return
      }

      try {
        if (await endpointUp()) return
        const launched = await launchObsidian()
        const ok = await waitForEndpoint(startupTimeoutMs)
        enqueue({
          context: "Sistema",
          action: ok ? "obsidian avviato (auto-start)" : "obsidian non raggiungibile",
          detail: ok ? `Endpoint ${healthUrl} attivo.` : `Timeout (${startupTimeoutMs} ms) in attesa dell'endpoint.`,
          why: "Avvio automatico di Obsidian all'apertura del plugin per garantire la connettività del log.",
          tags: ["topic/obsidian"],
          ts: Date.now(),
        })
        if (!launched && !ok) {
          console.warn(`[${PLUGIN_ID}] impossibile avviare Obsidian automaticamente`)
        }
      } finally {
        await releaseStartLock()
      }
    }

    async function post(entry: Entry): Promise<boolean> {
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(entry),
          signal: AbortSignal.timeout(1500),
        })
        return response.ok
      } catch {
        return false
      }
    }

    async function directWrite(entry: Entry): Promise<void> {
      try {
        const dir = join(vaultPath, logFolder)
        await fs.mkdir(dir, { recursive: true })
        const context = safeName(entry.context)
        const file = join(dir, context + ".md")
        const d = new Date(entry.ts)

        let exists = true
        try {
          await fs.access(file)
        } catch {
          exists = false
        }
        if (!exists) await fs.writeFile(file, formatHeader(context, formatDate(d)), "utf8")
        await fs.appendFile(file, formatLine(entry, d), "utf8")
      } catch {
        /* silenzioso */
      }
    }

    let queue: Promise<void> = Promise.resolve()
    function enqueue(entry: Entry): void {
      queue = queue
        .then(async () => {
          const ok = await post(entry)
          if (!ok) await directWrite(entry)
        })
        .catch(() => {})
    }

    const controller = new AbortController()

    if (ctx.event?.subscribe) {
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: [
              "session.text.delta",
              "session.text.ended",
              "session.reasoning.delta",
              "session.reasoning.ended",
              "session.tool.input.started",
              "session.tool.called",
              "session.tool.failed",
            ],
            signal: controller.signal,
          })) {
            const e = event as unknown as {
              id?: string
              type: string
              location?: { directory?: string }
              data?: Record<string, any>
            }

            const eventDir = e.location?.directory
            const instanceDir = ctx.location?.directory
            if (eventDir && instanceDir && norm(eventDir) !== norm(instanceDir)) continue

            const data = e.data ?? {}
            const key = msgKey(data.sessionID, data.assistantMessageID)

            // Accumula testo/ragionamento dell'assistente per ricavare il "perché".
            if (e.type === "session.text.delta") {
              textByMsg.set(key, (textByMsg.get(key) ?? "") + String(data.delta ?? ""))
              if (textByMsg.size > 1500) textByMsg.clear()
              continue
            }
            if (e.type === "session.text.ended") {
              const text = String(data.text ?? "")
              textByMsg.set(key, text)
              if (text) lastTextBySession.set(String(data.sessionID || ""), text)
              continue
            }
            if (e.type === "session.reasoning.delta") {
              reasonByMsg.set(key, (reasonByMsg.get(key) ?? "") + String(data.delta ?? ""))
              if (reasonByMsg.size > 1500) reasonByMsg.clear()
              continue
            }
            if (e.type === "session.reasoning.ended") {
              const text = String(data.text ?? "")
              reasonByMsg.set(key, text)
              if (text) lastReasonBySession.set(String(data.sessionID || ""), text)
              continue
            }

            if (e.id) {
              if (seen.has(e.id)) continue
              seen.add(e.id)
              if (seen.size > 5000) seen.clear()
            }

            if (e.type === "session.tool.input.started") {
              if (data.id && data.name) names.set(String(data.id), String(data.name))
              continue
            }

            const name = names.get(String(data.id)) ?? "tool"
            if (excludeTools.has(name.toLowerCase())) continue

            const rawWhy =
              textByMsg.get(key) ||
              reasonByMsg.get(key) ||
              lastTextBySession.get(String(data.sessionID || "")) ||
              lastReasonBySession.get(String(data.sessionID || "")) ||
              ""
            const why = cleanWhy(rawWhy, whyMaxChars)
            const context = await resolveContext(eventDir)

            // Non ripetere la stessa motivazione per ogni tool call dello stesso turno.
            let loggedWhy = why
            if (why && lastWhyByContext.get(context) === why) loggedWhy = ""
            else if (why) {
              lastWhyByContext.set(context, why)
              if (lastWhyByContext.size > 200) lastWhyByContext.clear()
            }

            if (e.type === "session.tool.called") {
              const detail = includeDetail ? summarize(data.input) : ""
              enqueue({
                context,
                action: `tool \`${name}\``,
                detail,
                why: loggedWhy,
                tags: buildTags(detail, loggedWhy || why, maxTags),
                session: shortSession(data.sessionID),
                ts: Date.now(),
              })
            } else if (e.type === "session.tool.failed") {
              const message = data?.error?.message ? trunc(String(data.error.message)) : summarize(data.error)
              enqueue({
                context,
                action: `tool \`${name}\` (errore)`,
                detail: message,
                why: loggedWhy,
                tags: buildTags(message, loggedWhy || why, maxTags),
                session: shortSession(data.sessionID),
                ts: Date.now(),
              })
            }
          }
        } catch {
          /* stream interrotto */
        }
      })()
    }

    // Avvia Obsidian all'apertura del plugin se non è già attivo (fire-and-forget).
    void ensureObsidian().catch(() => {})

    return () => {
      controller.abort()
    }
  },
})