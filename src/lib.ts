import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

export function truncate(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n...[truncated ${text.length - max} chars]`
}

export function stringifyValue(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Return only the calling session's tracked files when a sessionID is known. */
export function scopedTrackedFiles(
  tracked: ReadonlyMap<string, ReadonlySet<string>>,
  sessionID?: string,
): { files: string[]; scoped: boolean } {
  if (sessionID) {
    return { files: [...(tracked.get(sessionID) ?? [])], scoped: true }
  }
  const all = new Set<string>()
  for (const set of tracked.values()) for (const file of set) all.add(file)
  return { files: [...all], scoped: false }
}

function messageList(messages: unknown): any[] {
  const list: any[] = Array.isArray(messages)
    ? messages
    : ((messages as any)?.data ?? [])
  return Array.isArray(list) ? list : []
}

// Only genuine text parts count: reasoning and tool parts must never leak
// into extracted assistant/user text.
function collectTextParts(value: any, out: string[]): void {
  if (typeof value === "string") {
    out.push(value)
    return
  }
  if (!Array.isArray(value)) return
  for (const part of value) {
    if (typeof part === "string") {
      out.push(part)
    } else if (
      part &&
      typeof part === "object" &&
      (part.type === "text" || part.type === undefined)
    ) {
      if (typeof part.text === "string") out.push(part.text)
      else if (typeof part.content === "string") out.push(part.content)
    }
  }
}

function extractLastMessageText(messages: unknown, kind: "assistant" | "user"): string {
  const list = messageList(messages)
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i]
    if (message?.role !== kind && message?.type !== kind) continue
    const out: string[] = []
    collectTextParts(message.parts ?? message.content, out)
    if (!out.length && typeof message.text === "string") out.push(message.text)
    const text = out.join("\n").trim()
    if (text) return text
  }
  return ""
}

/** Extract the last assistant text from a session context message list. */
export function extractAssistantText(messages: unknown): string {
  return extractLastMessageText(messages, "assistant")
}

/** Extract the last user text from a session context message list. */
export function extractLastUserText(messages: unknown): string {
  return extractLastMessageText(messages, "user")
}

const REPORT_HEADINGS = [
  "## Files edited",
  "## Tracked file contents",
  "## VCS status",
  "## Working diff",
  "## Targeted checks",
  "## Verifier findings",
  "## Orchestration error",
  "## Skeptic verdict",
  "## Next steps",
]

/**
 * Return the body of a known report section, trimmed. Stops only at the next
 * known report heading (by prefix), so free-form model output containing its
 * own `## ` headings inside a section is preserved intact.
 */
export function extractSection(text: string, heading: string): string {
  const start = text.indexOf(heading)
  if (start < 0) return ""
  const rest = text.slice(start + heading.length)
  let end = rest.length
  for (const known of REPORT_HEADINGS) {
    if (heading.startsWith(known) || known.startsWith(heading)) continue
    const at = rest.indexOf(`\n${known}`)
    if (at >= 0 && at < end) end = at
  }
  return rest.slice(0, end).trim()
}

/** A skeptic verdict is clean only when it starts with the clean marker. */
export function isCleanVerdict(verdict: string): boolean {
  return /^(NO CONFIRMED ISSUES|VERIFIED)\b/i.test(verdict.trim())
}

/** Existing lint/typecheck scripts; test only when asked or clearly relevant. */
export function autoPackageScripts(
  scripts: Record<string, unknown> | undefined,
  includeTest: boolean,
): string[] {
  if (!scripts || typeof scripts !== "object") return []
  const wanted = includeTest
    ? ["typecheck", "lint", "test"]
    : ["typecheck", "lint"]
  return wanted.filter(
    (name) => typeof scripts[name] === "string" && scripts[name].trim() !== "",
  )
}

const TEST_PATH_PATTERN =
  /(^|[\\/])(test|tests|__tests__|spec)([\\/]|_)|(_test|_spec|\.test|\.spec)\.[^\\/]+$/i

export function hasTestLikePath(files: string[]): boolean {
  return files.some((file) => TEST_PATH_PATTERN.test(file))
}

const TEXT_EXTENSIONS = new Set([
  "",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".json", ".md", ".txt", ".py", ".rs", ".go", ".java",
  ".c", ".h", ".cpp", ".hpp", ".cs", ".rb", ".sh", ".ps1",
  ".yml", ".yaml", ".toml", ".html", ".css", ".scss", ".xml", ".csv",
])

export function isTextExtension(filePath: string): boolean {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath
  const dot = base.lastIndexOf(".")
  const ext = dot <= 0 ? "" : base.slice(dot).toLowerCase()
  return TEXT_EXTENSIONS.has(ext)
}

export function isProbablyText(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8192)
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return false
  }
  return true
}

export interface ExecResult {
  code: number | null
  stdout: string
  stderr: string
  error?: string
  /** True only when the command itself could not be found (ENOENT / not recognized). */
  missing: boolean
}

const NOT_RECOGNIZED = /is not recognized as an internal or external command/i

function execCommand(
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; shell?: boolean; signal?: AbortSignal },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 1024 * 1024,
        shell: options.shell ?? false,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            code: 0,
            stdout: String(stdout),
            stderr: String(stderr),
            missing: false,
          })
          return
        }
        const anyError = error as any
        const message = errorText(error)
        const missing =
          anyError.code === "ENOENT" ||
          NOT_RECOGNIZED.test(`${stdout ?? ""}\n${stderr ?? ""}\n${message}`)
        resolve({
          code: typeof anyError.code === "number" ? anyError.code : null,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          error: message,
          missing,
        })
      },
    )
  })
}

export function formatResult(label: string, result: ExecResult): string {
  const output = truncate(`${result.stdout}\n${result.stderr}`.trim(), 3000)
  const status =
    result.code === 0
      ? "PASS"
      : result.missing
        ? `UNAVAILABLE (${result.error ?? "command not found"})`
        : result.code === null
          ? `FAIL (timeout/aborted${result.error ? `: ${result.error}` : ""})`
          : `FAIL (exit ${result.code})`
  return output
    ? `- ${label}: ${status}\n\`\`\`\n${output}\n\`\`\``
    : `- ${label}: ${status}`
}

/**
 * Run targeted, project-local checks only: existing typecheck/lint (and test
 * when relevant/requested) scripts from package.json, plus py_compile for
 * changed Python files. Never throws; unavailable tools are reported.
 */
export async function runTargetedChecks(input: {
  directory: string
  changedFiles: string[]
  includeTests: boolean
  signal?: AbortSignal
}): Promise<string> {
  const lines: string[] = []
  const timeoutMs = 120_000

  try {
    const raw = await readFile(join(input.directory, "package.json"), "utf8")
    const parsed = JSON.parse(raw)
    const names = autoPackageScripts(parsed?.scripts, input.includeTests)
    const npm = process.platform === "win32" ? "npm.cmd" : "npm"
    for (const name of names) {
      const result = await execCommand(npm, ["run", name], {
        cwd: input.directory,
        timeoutMs,
        shell: process.platform === "win32",
        signal: input.signal,
      })
      lines.push(formatResult(`npm run ${name}`, result))
    }
  } catch {
    // No readable package.json: not an error, just no package checks.
  }

  const pythonFiles = input.changedFiles.filter((f) =>
    f.toLowerCase().endsWith(".py"),
  )
  if (pythonFiles.length > 0) {
    const candidates: Array<[string, string[]]> = [
      ["python", ["-m", "py_compile", ...pythonFiles]],
      ["py", ["-3", "-m", "py_compile", ...pythonFiles]],
    ]
    let done = false
    for (const [exe, args] of candidates) {
      const result = await execCommand(exe, args, {
        cwd: input.directory,
        timeoutMs,
        signal: input.signal,
      })
      if (!result.missing) {
        lines.push(
          formatResult(`py_compile (${pythonFiles.length} file(s))`, result),
        )
        done = true
        break
      }
    }
    if (!done) {
      lines.push(
        "- py_compile (changed .py files): UNAVAILABLE (python not found)",
      )
    }
  }

  return lines.length
    ? lines.join("\n")
    : "No targeted checks detected (no matching package.json scripts and no changed Python files)."
}
