import { Plugin } from "@opencode/plugin"
import { promises as fs } from "node:fs"
import { basename, join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

/**
 * obsidian-action-log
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
const TOPIC_KEYWORDS = [
  "git",
  "github",
  "npm",
  "node",
  "bun",
  "deno",
  "python",
  "pip",
  "unity",
  "unreal",
  "docker",
  "kubernetes",
  "build",
  "compile",
  "test",
  "lint",
  "deploy",
  "release",
  "phonebox",
  "obsidian",
  "opencode",
  "mcp",
  "powershell",
  "bash",
  "registry",
  "uninstall",
  "install",
  "fusion",
  "autodesk",
  "plugin",
  "vault",
  "html",
  "css",
  "javascript",
  "typescript",
  "json",
  "yaml",
  "markdown",
  "database",
  "sql",
  "api",
  "http",
  "server",
  "client",
  "config",
  "log",
  "backup",
  "sync",
  "archive",
  "secret",
  "token",
  "auth",
  "pdf",
  "excel",
  "android",
  "ios",
  "windows",
  "linux",
  "macos",
  "gpu",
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

function buildTags(detail: string, why: string): string[] {
  let topics = detectTopics(detail)
  if (topics.length === 0) topics = detectTopics(why)
  const tags = new Set<string>()
  for (const t of topics) {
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

    const names = new Map<string, string>()
    const textByMsg = new Map<string, string>()
    const reasonByMsg = new Map<string, string>()
    const lastTextBySession = new Map<string, string>()
    const lastReasonBySession = new Map<string, string>()
    const seen = new Set<string>()
    const contextCache = new Map<string, string>()
    const repoCache = new Map<string, string | undefined>()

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
            const why = oneLine(
              textByMsg.get(key) ||
                reasonByMsg.get(key) ||
                lastTextBySession.get(String(data.sessionID || "")) ||
                lastReasonBySession.get(String(data.sessionID || "")) ||
                "",
              600,
            )

            if (e.type === "session.tool.called") {
              const detail = includeDetail ? summarize(data.input) : ""
              enqueue({
                context: await resolveContext(eventDir),
                action: `tool \`${name}\``,
                detail,
                why,
                tags: buildTags(detail, why),
                session: shortSession(data.sessionID),
                ts: Date.now(),
              })
            } else if (e.type === "session.tool.failed") {
              const message = data?.error?.message ? trunc(String(data.error.message)) : summarize(data.error)
              enqueue({
                context: await resolveContext(eventDir),
                action: `tool \`${name}\` (errore)`,
                detail: message,
                why,
                tags: buildTags(message, why),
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

    return () => {
      controller.abort()
    }
  },
})