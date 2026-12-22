import { execFile } from "node:child_process"
import { access, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"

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

/** Extract all user texts, in order, from a session context message list. */
export function extractUserTexts(messages: unknown): string[] {
  const out: string[] = []
  for (const message of messageList(messages)) {
    if (message?.role !== "user" && message?.type !== "user") continue
    const parts: string[] = []
    collectTextParts(message.parts ?? message.content, parts)
    if (!parts.length && typeof message.text === "string") parts.push(message.text)
    const text = parts.join("\n").trim()
    if (text) out.push(text)
  }
  return out
}

/** Extract the last user text from a session context message list. */
export function extractLastUserText(messages: unknown): string {
  const texts = extractUserTexts(messages)
  return texts[texts.length - 1] ?? ""
}

// Report sections are consumed as structured values, never re-parsed from
// the rendered report, so no section-extraction helper is needed here.

/** A skeptic verdict is clean only when it starts with the clean marker. */
export function isCleanVerdict(verdict: string): boolean {
  const normalized = verdict.trim().replace(/^[#>*\s-]+/, "")
  if (/^(NO CONFIRMED ISSUES|VERIFIED)\b/i.test(normalized)) return true
  // Models sometimes explain why they cannot certify against a vague
  // requirement while still stating that no defects were confirmed.
  return /no confirmed (issues?|code defects?|defects?)\b/i.test(normalized)
}

/**
 * Return the text usable as a verification requirement, or "" when it is
 * only a short question/status prompt (e.g. "چی شد؟") rather than a
 * specification of intended behavior.
 */
export function usableRequirement(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  if (/[؟?]\s*$/.test(trimmed) && trimmed.length < 120) return ""
  return trimmed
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
  ".php", ".kt", ".kts", ".swift", ".sql", ".vue", ".svelte", ".lua",
  ".dart", ".ini", ".cfg", ".conf", ".gradle", ".proto", ".graphql", ".gql",
  ".r", ".scala", ".clj", ".ex", ".exs", ".erl", ".hrl", ".hs", ".lhs",
  ".pl", ".pm", ".m", ".mm", ".fs", ".fsx", ".vb", ".zig", ".nim", ".cr",
])

export function isTextExtension(filePath: string): boolean {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath
  const dot = base.lastIndexOf(".")
  const ext = dot <= 0 ? "" : base.slice(dot).toLowerCase()
  return TEXT_EXTENSIONS.has(ext)
}

const CODE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rs", ".go", ".java", ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp",
  ".cs", ".rb", ".sh", ".ps1", ".php", ".kt", ".kts", ".swift", ".sql",
  ".vue", ".svelte", ".lua", ".dart", ".scala", ".clj", ".ex", ".exs",
  ".erl", ".hrl", ".hs", ".lhs", ".pl", ".pm", ".m", ".mm", ".fs", ".fsx",
  ".vb", ".zig", ".nim", ".cr", ".r", ".jl", ".asm", ".s",
  ".json", ".toml", ".yml", ".yaml", ".xml", ".proto", ".graphql", ".gql",
  ".gradle", ".ini", ".cfg", ".conf", ".properties",
  ".html", ".css", ".scss",
])

const CODE_BASENAMES = new Set([
  "Makefile",
  "Dockerfile",
  "CMakeLists.txt",
  "BUILD",
  "WORKSPACE",
])

/** True for source/config files whose changes warrant verification. */
export function isCodeFile(filePath: string): boolean {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"))
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath
  if (CODE_BASENAMES.has(base)) return true
  const dot = base.lastIndexOf(".")
  const ext = dot <= 0 ? "" : base.slice(dot).toLowerCase()
  return CODE_EXTENSIONS.has(ext)
}

const IGNORABLE_BASENAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock",
  "composer.lock",
])

const IGNORABLE_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  "__pycache__",
  ".git",
  ".next",
  ".cache",
])

/** Lockfiles and generated/output paths are not worth auto-verifying. */
export function isIgnorableForAutoVerify(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/")
  const segments = normalized.split("/")
  const base = segments[segments.length - 1] ?? normalized
  if (IGNORABLE_BASENAMES.has(base)) return true
  return segments.some((segment) => IGNORABLE_SEGMENTS.has(segment))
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
  /** True only when the process was killed by timeout/abort signal. */
  timedOut: boolean
}

const NOT_RECOGNIZED = /is not recognized as an internal or external command/i

function execCommand(
  file: string,
  args: string[],
  options: {
    cwd: string
    timeoutMs: number
    shell?: boolean
    signal?: AbortSignal
    env?: Record<string, string>
  },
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
        env: { ...process.env, ...options.env },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            code: 0,
            stdout: String(stdout),
            stderr: String(stderr),
            missing: false,
            timedOut: false,
          })
          return
        }
        const anyError = error as any
        const message = errorText(error)
        const missing =
          anyError.code === "ENOENT" ||
          NOT_RECOGNIZED.test(`${stdout ?? ""}\n${stderr ?? ""}\n${message}`)
        const timedOut =
          anyError.killed === true ||
          anyError.signal === "SIGTERM" ||
          anyError.signal === "SIGKILL" ||
          anyError.code === "ETIMEDOUT" ||
          /timed out/i.test(message)
        resolve({
          code: typeof anyError.code === "number" ? anyError.code : null,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          error: message,
          missing,
          timedOut,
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
          ? result.timedOut
            ? `FAIL (timeout/aborted${result.error ? `: ${result.error}` : ""})`
            : `FAIL (${result.error ?? "no exit code"})`
          : `FAIL (exit ${result.code})`
  return output
    ? `- ${label}: ${status}\n\`\`\`\n${output}\n\`\`\``
    : `- ${label}: ${status}`
}

/**
 * Render VCS status/diff data compactly (one line per file / raw patches)
 * instead of JSON-escaping the whole payload into the evidence packet.
 */
export function formatVcsData(raw: unknown, kind: "status" | "diff"): string {
  const data = (raw as any)?.data
  if (!Array.isArray(data)) return stringifyValue(raw)
  if (kind === "status") {
    if (!data.length) return "(no changes)"
    return data
      .map((entry: any) => {
        const counts =
          typeof entry?.additions === "number" || typeof entry?.deletions === "number"
            ? ` +${entry.additions ?? 0}/-${entry.deletions ?? 0}`
            : ""
        return `- ${entry?.file ?? "?"} (${entry?.status ?? "changed"}${counts})`
      })
      .join("\n")
  }
  const patches = data
    .map((entry: any) =>
      typeof entry?.patch === "string" && entry.patch
        ? `--- ${entry.file ?? "?"}\n${entry.patch}`
        : null,
    )
    .filter(Boolean)
  return patches.length ? patches.join("\n") : "(no patch)"
}

/** Parent directories of a path, nearest first. */
export function ancestorDirs(filePath: string, maxLevels = 8): string[] {
  const out: string[] = []
  let dir = dirname(filePath)
  for (let i = 0; i < maxLevels; i++) {
    out.push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return out
}

/**
 * Roots (dirs containing `marker`) for the given base directory and changed
 * files, nearest root per file, deduped in discovery order.
 */
export async function findMarkerRoots(
  directory: string,
  changedFiles: string[],
  marker: string,
): Promise<string[]> {
  const roots: string[] = []
  const seen = new Set<string>()
  const consider = async (dir: string) => {
    if (seen.has(dir)) return
    seen.add(dir)
    try {
      await access(join(dir, marker))
      roots.push(dir)
    } catch {
      // No marker here; keep walking from changed files.
    }
  }
  await consider(directory)
  for (const file of changedFiles) {
    const absolute = isAbsolute(file) ? file : join(directory, file)
    for (const dir of ancestorDirs(absolute)) {
      await consider(dir)
      if (roots.includes(dir)) break
    }
  }
  return roots
}

/** Project roots (dirs containing package.json) for base dir + changed files. */
export async function findProjectRoots(
  directory: string,
  changedFiles: string[],
): Promise<string[]> {
  return findMarkerRoots(directory, changedFiles, "package.json")
}

/**
 * Run targeted, project-local checks only: existing typecheck/lint (and test
 * when relevant/requested) scripts from package.json, plus py_compile for
 * changed Python files, go vet for Go modules, and cargo check for Rust
 * crates. Never throws; unavailable tools are reported.
 */
export async function runTargetedChecks(input: {
  directory: string
  changedFiles: string[]
  includeTests: boolean
  signal?: AbortSignal
}): Promise<string> {
  const lines: string[] = []
  const timeoutMs = 120_000

  const roots = await findProjectRoots(input.directory, input.changedFiles)
  const npm = process.platform === "win32" ? "npm.cmd" : "npm"
  for (const root of roots) {
    let names: string[] = []
    try {
      const raw = await readFile(join(root, "package.json"), "utf8")
      names = autoPackageScripts(JSON.parse(raw)?.scripts, input.includeTests)
    } catch {
      continue
    }
    for (const name of names) {
      const result = await execCommand(npm, ["run", name], {
        cwd: root,
        timeoutMs,
        shell: process.platform === "win32",
        signal: input.signal,
      })
      const label =
        roots.length > 1 ? `npm run ${name} (${root})` : `npm run ${name}`
      lines.push(formatResult(label, result))
    }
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
        cwd: roots[0] ?? input.directory,
        timeoutMs,
        signal: input.signal,
        env: {
          PYTHONPYCACHEPREFIX: join(tmpdir(), "opencode-verifier-pycache"),
        },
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

  if (input.changedFiles.some((f) => f.toLowerCase().endsWith(".go"))) {
    const goRoots = await findMarkerRoots(
      input.directory,
      input.changedFiles,
      "go.mod",
    )
    for (const root of goRoots) {
      const result = await execCommand("go", ["vet", "./..."], {
        cwd: root,
        timeoutMs,
        signal: input.signal,
      })
      const label = goRoots.length > 1 ? `go vet (${root})` : "go vet ./..."
      lines.push(formatResult(label, result))
    }
  }

  if (input.changedFiles.some((f) => f.toLowerCase().endsWith(".rs"))) {
    const cargoRoots = await findMarkerRoots(
      input.directory,
      input.changedFiles,
      "Cargo.toml",
    )
    for (const root of cargoRoots) {
      const result = await execCommand("cargo", ["check"], {
        cwd: root,
        timeoutMs,
        signal: input.signal,
      })
      const label = cargoRoots.length > 1 ? `cargo check (${root})` : "cargo check"
      lines.push(formatResult(label, result))
    }
  }

  return lines.length
    ? lines.join("\n")
    : "No targeted checks detected (no matching package.json scripts and no changed Python/Go/Rust files)."
}
