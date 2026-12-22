import { Plugin } from "@opencode/plugin"
import { readFile, stat } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import {
  errorText,
  extractAssistantText,
  extractUserTexts,
  findProjectRoots,
  formatVcsData,
  hasTestLikePath,
  isCleanVerdict,
  isCodeFile,
  isIgnorableForAutoVerify,
  isProbablyText,
  isTextExtension,
  runTargetedChecks,
  scopedTrackedFiles,
  stringifyValue,
  truncate,
  usableRequirement,
} from "./lib"

const MAX_STATUS_CHARS = 2000
const MAX_DIFF_CHARS = 6000
const MAX_TRACKED_FILES = 200
const MAX_CONTENT_FILES = 12
const MAX_CONTENT_CHARS_PER_FILE = 3000
const MAX_CONTENT_CHARS_TOTAL = 10000

const VERIFIER_SYSTEM = [
  "You are an independent, read-only verifier for an OpenCode coding session.",
  "Never edit files, write code, or run destructive commands.",
  "Review the supplied requirement, changed files, and diff evidence exactly as given.",
  "Report only confirmed issues: severity, file and line when known, evidence, and the smallest suggested fix.",
  "Distinguish confirmed defects from suspicions, and never invent file contents or line numbers.",
  "If you find no confirmed issue, reply VERIFIED and list the areas you actually checked.",
].join("\n")

const SKEPTIC_SYSTEM = [
  "You are a skeptical filter for verification findings.",
  "For each finding, try to refute it using only the supplied evidence.",
  "Drop findings that are unsupported, duplicated, style-only, or contradicted by the evidence.",
  "Return only confirmed, actionable issues with their evidence intact.",
  "If every finding fails scrutiny, reply NO CONFIRMED ISSUES.",
].join("\n")

const VERIFY_WORKFLOW = [
  "Run the verification workflow now, without making unrelated changes:",
  "1. Call verifier_check with the original requirement for this work. It gathers evidence, runs targeted checks, and runs the verifier and skeptic subagents, returning only confirmed findings. (Auto-verify may already have run on session idle; calling again is still allowed.)",
  "2. If verifier_check reports orchestration unavailable, spawn the verifier subagent yourself (or a general-purpose subagent acting as verifier) with the requirement and evidence, keep it read-only, then pass findings to the skeptic subagent.",
  "3. Only if the original task asked for fixes, fix confirmed issues and re-verify once; otherwise report findings and make no edits.",
  "Final report: checks run and results, confirmed issues fixed or unresolved, and residual risk. Do not claim verified for anything you did not actually check.",
].join("\n")

export default Plugin.define({
  id: "verifier",
  async setup(ctx) {
    const editedFiles = new Map<string, Set<string>>()
    const autoRunning = new Set<string>()
    const lastAutoSignature = new Map<string, string>()
    const lastAutoRunAt = new Map<string, number>()
    const lastQuotaFailureAt = new Map<string, number>()

    async function resolveSessionDirectory(
      sessionID?: string,
      contextDir?: unknown,
    ): Promise<string> {
      if (sessionID) {
        try {
          const session: any = await ctx.session.get({ sessionID })
          const dir = session?.location?.directory ?? session?.directory
          if (typeof dir === "string" && dir) return dir
        } catch {
          // Fall through to context/location defaults.
        }
      }
      if (typeof contextDir === "string" && contextDir) return contextDir
      return ctx.location.directory
    }

    async function trackedSignature(
      files: string[],
      directory: string,
    ): Promise<string> {
      const parts: string[] = []
      for (const file of files.slice(0, MAX_TRACKED_FILES)) {
        const absolute = isAbsolute(file) ? file : join(directory, file)
        try {
          const info = await stat(absolute)
          parts.push(`${file}:${info.size}:${Math.floor(info.mtimeMs)}`)
        } catch {
          parts.push(`${file}:missing`)
        }
      }
      return parts.join("\n")
    }

    async function inferRequirement(sessionID: string): Promise<string> {
      try {
        const messages = await ctx.session.context({ sessionID })
        const texts = extractUserTexts(messages)
        const text =
          [...texts]
            .reverse()
            .filter((t) => !t.startsWith("[opencode-verifier auto-check]"))
            .map((t) => usableRequirement(t))
            .find((t) => t !== "") ?? ""
        if (text) return truncate(text, 2000)
      } catch {
        // No usable requirement text found.
      }
      return ""
    }

    async function loadTracked(sessionID?: string): Promise<void> {
      if (!sessionID || editedFiles.has(sessionID)) return
      try {
        const saved: any = await ctx.storage.get(`edited:${sessionID}`)
        if (Array.isArray(saved)) {
          editedFiles.set(
            sessionID,
            new Set(saved.filter((f) => typeof f === "string")),
          )
        }
      } catch {
        // Storage is best-effort; in-memory tracking still works.
      }
    }

    async function persistTracked(sessionID: string): Promise<void> {
      const set = editedFiles.get(sessionID)
      if (!set) return
      try {
        await ctx.storage.set(`edited:${sessionID}`, [...set].slice(-MAX_TRACKED_FILES))
      } catch {
        // Storage is best-effort; in-memory tracking still works.
      }
    }

    async function readTrackedContents(
      files: string[],
      directory: string,
      budgets: { maxFiles: number; perFile: number; total: number } = {
        maxFiles: MAX_CONTENT_FILES,
        perFile: MAX_CONTENT_CHARS_PER_FILE,
        total: MAX_CONTENT_CHARS_TOTAL,
      },
    ): Promise<string> {
      const sections: string[] = []
      let budget = budgets.total
      for (const file of files.slice(0, budgets.maxFiles)) {
        if (budget <= 0) break
        if (!isTextExtension(file)) continue
        const absolute = isAbsolute(file) ? file : join(directory, file)
        try {
          const buffer = await readFile(absolute)
          if (buffer.byteLength > 200_000) continue
          const bytes = new Uint8Array(buffer)
          if (!isProbablyText(bytes)) continue
          const text = truncate(
            new TextDecoder().decode(bytes),
            Math.min(budgets.perFile, budget),
          )
          if (!text.trim()) continue
          sections.push(`### ${file}\n${text}`)
          budget -= text.length
        } catch {
          // Missing/binary/unreadable tracked files are skipped.
        }
      }
      return sections.join("\n\n")
    }

    async function runReviewAgent(
      agentID: string,
      title: string,
      prompt: string,
      parentSessionID?: string,
      directory?: string,
      signal?: AbortSignal,
    ): Promise<string> {
      let childID: string | undefined
      try {
        // Linked child when we have a parent: it inherits the parent
        // session's model and execution context. A standalone session
        // falls back to the configured default model, which may be a
        // different (possibly quota-exhausted) free model, and its
        // create-time model field is not reliably honored.
        const created: any = await ctx.session.create(
          parentSessionID
            ? { parentID: parentSessionID, agent: agentID, title }
            : {
                agent: agentID,
                title,
                location: { directory: directory ?? ctx.location.directory },
              },
        )
        childID = created?.id ?? created?.sessionID
        if (!childID) throw new Error(`${agentID} session create returned no id`)
        await ctx.session.prompt({ sessionID: childID, text: prompt })
        // Poll the child context until its assistant text lands AND the
        // child has actually finished. A single wait() can return before
        // a standalone session starts executing, and interim commentary
        // ("I'll examine...") must not be mistaken for the final verdict.
        const deadline = Date.now() + 180_000
        let text = ""
        let lastText = ""
        let lastCount = -1
        let stablePolls = 0
        while (Date.now() < deadline) {
          if (signal?.aborted) throw new Error(`${agentID} review aborted`)
          const messages = await ctx.session.context({ sessionID: childID })
          const candidate = extractAssistantText(messages)
          if (candidate && candidate === lastText && messages.length === lastCount) {
            stablePolls++
          } else {
            lastText = candidate
            lastCount = messages.length
            stablePolls = 0
          }
          let finished = false
          let failed = false
          let statusKnown = false
          try {
            const child: any = await ctx.session.get({ sessionID: childID })
            failed = child?.outcome === "failed"
            statusKnown =
              Boolean(child?.outcome) || typeof child?.time?.idle === "number"
            finished =
              Boolean(child?.outcome) ||
              (typeof child?.time?.idle === "number" &&
                child.time.idle >= (child.time.busy ?? 0))
          } catch {
            // Status unknown: fall back to the stability check below.
          }
          if (failed) {
            throw new Error(`${agentID} session failed (outcome=failed)`)
          }
          if (candidate && (finished || (!statusKnown && stablePolls >= 15))) {
            text = candidate
            break
          }
          if (/Free usage limit reached|QuotaExceeded/i.test(stringifyValue(messages))) {
            throw new Error(`${agentID} session failed: free usage limit reached`)
          }
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error(`${agentID} review aborted`))
              return
            }
            let t: ReturnType<typeof setTimeout>
            const onAbort = () => {
              clearTimeout(t)
              reject(new Error(`${agentID} review aborted`))
            }
            t = setTimeout(() => {
              signal?.removeEventListener("abort", onAbort)
              resolve()
            }, 2000)
            signal?.addEventListener("abort", onAbort, { once: true })
          })
        }
        if (!text) {
          throw new Error(
            `${agentID} session returned no text within 180s (session=${childID})`,
          )
        }
        return text
      } catch (error) {
        if (childID) {
          try {
            await ctx.session.interrupt({ sessionID: childID, resume: false })
          } catch {
            // Best-effort cleanup on failure.
          }
        }
        throw error
      } finally {
        if (childID) {
          try {
            await ctx.session.remove({ sessionID: childID })
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    }

    await ctx.agent.transform((editor) => {
      const denyMutations = (agent: any) => {
        agent.permissions = [
          ...(agent.permissions ?? []),
          { action: "edit", resource: "*", effect: "deny" },
          { action: "shell", resource: "*", effect: "deny" },
        ]
      }
      editor.update("verifier", (agent) => {
        agent.description =
          "Independent read-only reviewer that checks changes against the requirement and reports only confirmed issues"
        agent.mode = "subagent"
        agent.system = VERIFIER_SYSTEM
        denyMutations(agent)
      })
      editor.update("skeptic", (agent) => {
        agent.description =
          "Skeptical filter that tries to refute verifier findings and drops false positives"
        agent.mode = "subagent"
        agent.system = SKEPTIC_SYSTEM
        denyMutations(agent)
      })
    })

    async function runVerification(
      input: any,
      context: any,
      options?: { skipSkeptic?: boolean; lightweight?: boolean },
    ): Promise<{
      report: string
      verifierText: string
      skepticText: string
      orchestrationError: string
    }> {
          const sessionID: string | undefined = context?.sessionID
          const sessionDir = await resolveSessionDirectory(
            sessionID,
            context?.directory ?? context?.cwd ?? context?.location?.directory,
          )
          await loadTracked(sessionID)
          const { files } = scopedTrackedFiles(editedFiles, sessionID)
          const codeFiles = files.filter(
            (f) => isCodeFile(f) && !isIgnorableForAutoVerify(f),
          )
          const signature = sessionID
            ? await trackedSignature(codeFiles, sessionDir)
            : ""

          const roots = await findProjectRoots(sessionDir, files)
          const vcsDir = roots[0] ?? sessionDir
          const normalizeDir = (p: string) =>
            p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
          const vcsText = async (kind: "status" | "diff"): Promise<string> => {
            let raw: any
            let usedDir = vcsDir
            try {
              raw =
                kind === "status"
                  ? await (ctx.vcs.status as any)({ directory: vcsDir })
                  : await (ctx.vcs.diff as any)({
                      mode: "working",
                      context: 3,
                      directory: vcsDir,
                    })
            } catch {
              try {
                raw =
                  kind === "status"
                    ? await ctx.vcs.status()
                    : await ctx.vcs.diff({ mode: "working", context: 3 })
                usedDir = ctx.location.directory
              } catch (error) {
                return `unavailable: ${errorText(error)}`
              }
            }
            const returnedDir = raw?.location?.directory
            if (
              typeof returnedDir === "string" &&
              normalizeDir(returnedDir) !== normalizeDir(usedDir)
            ) {
              return `unavailable: VCS directory mismatch (expected ${usedDir}, got ${returnedDir})`
            }
            let text = truncate(
              formatVcsData(raw, kind),
              kind === "status"
                ? options?.lightweight
                  ? 1000
                  : MAX_STATUS_CHARS
                : options?.lightweight
                  ? 3000
                  : MAX_DIFF_CHARS,
            )
            if (Array.isArray(raw?.data) && raw.data.length === 0) {
              text += `\nNote: VCS reported no changes for ${usedDir}; if tracked files live in a nested repository, this may be the wrong directory.`
            }
            return text
          }
          const status = await vcsText("status")
          const diff = await vcsText("diff")

          const trackedContents = await readTrackedContents(
            files,
            sessionDir,
            options?.lightweight
              ? { maxFiles: 6, perFile: 2000, total: 5000 }
              : {
                  maxFiles: MAX_CONTENT_FILES,
                  perFile: MAX_CONTENT_CHARS_PER_FILE,
                  total: MAX_CONTENT_CHARS_TOTAL,
                },
          )

          const checksSummary =
            input?.checks === "none"
              ? "Skipped by request (checks: none)."
              : await runTargetedChecks({
                  directory: sessionDir,
                  changedFiles: files,
                  includeTests:
                    options?.lightweight !== true &&
                    (input?.includeTests === true || hasTestLikePath(files)),
                  signal: context?.signal,
                })

          const requirement =
            typeof input?.requirement === "string" && input.requirement.trim()
              ? input.requirement.trim()
              : "(not provided — state the original requirement when you spawn the verifier)"

          try {
            await context?.progress?.({ status: "verifier evidence and checks gathered" })
          } catch {
            // Progress reporting is best-effort only.
          }

          const evidence = [
            `Requirement: ${requirement}`,
            "",
            sessionID
              ? "## Files edited in this session (plugin-tracked)"
              : "## Files edited in tracked sessions (calling session unknown; plugin-tracked)",
            files.length ? files.map((f) => `- ${f}`).join("\n") : "(none tracked)",
            trackedContents
              ? `\n## Tracked file contents (bounded)\n${trackedContents}`
              : "",
            "",
            "## VCS status",
            status,
            "",
            "## Working diff (truncated)",
            diff,
            "",
            "Note: the working diff may omit contents of untracked files; tracked file contents above cover newly created tracked files.",
            "",
            "## Targeted checks",
            checksSummary,
          ].join("\n")

          let verifierText = ""
          let skepticText = ""
          let orchestrationError = ""
          if (input?.orchestrate !== false) {
            try {
              verifierText = await runReviewAgent(
                "verifier",
                "Verifier review",
                [
                  "Review the changes below against the requirement. Do not call verifier_check or spawn subagents. Use read tools only if a tracked file needs a closer look. Return VERIFIED or confirmed issues only.",
                  "",
                  evidence,
                ].join("\n"),
                sessionID,
                sessionDir,
                context?.signal,
              )
            } catch (error) {
              orchestrationError = `verifier unavailable: ${errorText(error)}`
            }
            if (verifierText && options?.skipSkeptic !== true) {
              try {
                skepticText = await runReviewAgent(
                  "skeptic",
                  "Skeptic review",
                  [
                    "Try to refute each verifier finding below using only the evidence. Return only confirmed, actionable issues, or NO CONFIRMED ISSUES.",
                    "",
                    evidence,
                    "",
                    "## Verifier findings",
                    verifierText,
                  ].join("\n"),
                  sessionID,
                  sessionDir,
                  context?.signal,
                )
              } catch (error) {
                orchestrationError = `skeptic unavailable: ${errorText(error)}`
              }
            }
          }

          const sections = [`# Verification evidence`, "", evidence, ""]
          if (input?.orchestrate !== false) {
            sections.push(
              "## Verifier findings",
              verifierText || "not run",
              "",
            )
            if (orchestrationError) {
              sections.push("## Orchestration error", orchestrationError, "")
            }
            if (options?.skipSkeptic !== true) {
              sections.push(
                "## Skeptic verdict (confirmed issues only)",
                skepticText || "not run",
                "",
              )
            }
          }
          sections.push("## Next steps", VERIFY_WORKFLOW)

          if (
            sessionID &&
            input?.orchestrate !== false &&
            verifierText &&
            (skepticText || options?.skipSkeptic === true) &&
            !orchestrationError
          ) {
            lastAutoSignature.set(sessionID, signature)
          }
          return {
            report: sections.join("\n"),
            verifierText,
            skepticText,
            orchestrationError,
          }
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "verifier",
        description: "Read-only verification of recent changes",
      })
      editor.add({
        name: "check",
        description:
          "Verify recent changes end-to-end: gather read-only evidence (session-tracked edited files and their contents, VCS status, working diff), run targeted project checks (existing typecheck/lint scripts, test when relevant, py_compile for changed Python files), then run the verifier and skeptic subagents and return the evidence, check results, and both verdicts. Set orchestrate=false for evidence only, or checks='none' to skip deterministic checks. Never edits files.",
        input: {
          type: "object",
          properties: {
            requirement: {
              type: "string",
              description:
                "The original user requirement/task these changes must satisfy",
            },
            checks: {
              type: "string",
              enum: ["auto", "none"],
              description:
                "auto (default): run targeted checks detected in the project. none: skip deterministic checks.",
            },
            includeTests: {
              type: "boolean",
              description:
                "Also run the package test script when present (default: only when changed files look test-related).",
            },
            orchestrate: {
              type: "boolean",
              description:
                "Run verifier and skeptic child sessions (default true). Set false to return evidence and checks only.",
            },
          },
          required: [],
          additionalProperties: false,
        },
        options: { namespace: "verifier", codemode: true },
        execute: async (input: any, context: any) => ({
          content: (await runVerification(input, context)).report,
        }),
      })
    })

    await ctx.tool.hook("execute.after", async (event: any) => {
      if (event?.status !== "completed") return
      if (event?.tool !== "edit" && event?.tool !== "write") return
      const file =
        event?.input?.path ?? event?.input?.filePath ?? event?.input?.file
      if (typeof file !== "string" || !file) return
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : "default"
      await loadTracked(sessionID)
      if (!editedFiles.has(sessionID)) editedFiles.set(sessionID, new Set())
      const set = editedFiles.get(sessionID)!
      set.add(file)
      if (set.size > MAX_TRACKED_FILES) {
        for (const oldest of [...set].slice(0, set.size - MAX_TRACKED_FILES)) {
          set.delete(oldest)
        }
      }
      await persistTracked(sessionID)
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "verify",
        description:
          "Verify recent changes: gather evidence, run targeted checks, and review with verifier + skeptic subagents",
        execute: async ({ sessionID, prompt, delivery }) => {
          const focus = typeof prompt?.text === "string" ? prompt.text.trim() : ""
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: focus ? `${VERIFY_WORKFLOW}\n\nFocus: ${focus}` : VERIFY_WORKFLOW,
            delivery,
          })
        },
      })
    })

    const autoOptions: any = (ctx as any).options ?? {}
    const autoEnabled = autoOptions.autoVerify !== false
    const cooldownMs =
      typeof autoOptions.autoVerifyCooldownMs === "number" &&
      autoOptions.autoVerifyCooldownMs > 0
        ? autoOptions.autoVerifyCooldownMs
        : 1_200_000
    const controller = new AbortController()
    const debugLog = (msg: string) => {
      if (autoOptions.debug === true) console.log(`[verifier] ${msg}`)
    }

    if (autoEnabled) {
      void (async () => {
        try {
          debugLog("auto-verify subscription started")
          for await (const event of ctx.event.subscribe({
            types: ["session.idle", "session.execution.succeeded"],
            signal: controller.signal,
          } as any)) {
            const sid: string | undefined = (event as any)?.data?.sessionID
            if (!sid || autoRunning.has(sid)) continue
            await loadTracked(sid)
            const { files } = scopedTrackedFiles(editedFiles, sid)
            if (!files.length) continue
            const codeFiles = files.filter(
            (f) => isCodeFile(f) && !isIgnorableForAutoVerify(f),
          )
            if (!codeFiles.length) {
              debugLog(`auto-verify skip session=${sid}: no code files changed`)
              continue
            }
            const sessionDir = await resolveSessionDirectory(sid)
            if (codeFiles.length === 1) {
              let totalBytes = 0
              try {
                const info = await stat(
                  isAbsolute(codeFiles[0])
                    ? codeFiles[0]
                    : join(sessionDir, codeFiles[0]),
                )
                totalBytes = info.size
              } catch {
                totalBytes = 0
              }
              if (totalBytes < 300) {
                debugLog(
                  `auto-verify skip session=${sid}: tiny change (${totalBytes} bytes)`,
                )
                continue
              }
            }
            const signature = await trackedSignature(codeFiles, sessionDir)
            debugLog(
              `auto-verify event session=${sid} files=${files.length} sigMatch=${lastAutoSignature.get(sid) === signature} cooldownLeftMs=${Math.max(0, (lastAutoRunAt.get(sid) ?? 0) + cooldownMs - Date.now())}`,
            )
            if (lastAutoSignature.get(sid) === signature) continue
            if (Date.now() - (lastAutoRunAt.get(sid) ?? 0) < cooldownMs) continue
            if (Date.now() - (lastQuotaFailureAt.get(sid) ?? 0) < 3600_000) continue
            const requirementText = await inferRequirement(sid)
            if (!requirementText) {
              debugLog(`auto-verify skip session=${sid}: no specifiable requirement`)
              continue
            }

            autoRunning.add(sid)
            lastAutoRunAt.set(sid, Date.now())
            debugLog(`auto-verify started session=${sid} codeFiles=${codeFiles.length}`)
            try {
              const { verifierText, skepticText, orchestrationError } =
                await runVerification(
                  { requirement: requirementText },
                  { sessionID: sid },
                  {
                    skipSkeptic: autoOptions.autoVerifySkeptic !== true,
                    lightweight: true,
                  },
                )
              const verdictText = skepticText || verifierText
              const quotaFailure = /free usage limit|quota/i.test(orchestrationError)
              if (quotaFailure) lastQuotaFailureAt.set(sid, Date.now())
              const clean =
                quotaFailure || (!orchestrationError && isCleanVerdict(verdictText))
              debugLog(`auto-verify done session=${sid} clean=${clean}`)
              if (!clean) {
                const findings = orchestrationError
                  ? `Orchestration error:\n${orchestrationError}\n\nVerifier findings (unfiltered):\n${verifierText}`
                  : verdictText
                if (findings) {
                  await ctx.session
                    .synthetic({
                      sessionID: sid,
                      text: [
                        "[opencode-verifier auto-check] Auto-verification after your last turn found confirmed issues or an orchestration failure in the recent changes. Address only these findings; if the original task did not ask for fixes, report them to the user instead of changing code. Do not call verifier_check again unless you change more files.",
                        "",
                        findings,
                      ].join("\n"),
                    })
                    .catch(() => {})
                }
              }
            } catch (error) {
              console.error(`[verifier] auto-verify failed session=${sid}: ${errorText(error)}`)
            } finally {
              autoRunning.delete(sid)
            }
          }
        } catch (error) {
          console.error(`[verifier] auto-verify subscription failed: ${errorText(error)}`)
          // Aborted on unload, or event stream unavailable: manual /verify still works.
        }
      })()
    }

    return () => {
      controller.abort()
      editedFiles.clear()
      autoRunning.clear()
      lastAutoSignature.clear()
      lastAutoRunAt.clear()
      lastQuotaFailureAt.clear()
    }
  },
})
