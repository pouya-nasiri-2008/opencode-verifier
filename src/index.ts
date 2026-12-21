import { Plugin } from "@opencode/plugin"

const MAX_STATUS_CHARS = 4000
const MAX_DIFF_CHARS = 12000

function truncate(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n...[truncated ${text.length - max} chars]`
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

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
  "1. Call verifier_check with the original requirement for this work.",
  "2. Spawn the verifier subagent (or a general-purpose subagent acting as verifier if custom agents are unavailable) with the requirement and evidence. Keep it read-only.",
  "3. Run targeted checks relevant to the changed files (existing test/lint/typecheck scripts; avoid heavy full local suites when a targeted or CI check exists).",
  "4. Pass confirmed findings to the skeptic subagent to filter false positives.",
  "5. Only if the original task asked for fixes, fix confirmed issues and re-verify once; otherwise report findings and make no edits.",
  "Final report: checks run and results, confirmed issues fixed or unresolved, and residual risk. Do not claim verified for anything you did not actually check.",
].join("\n")

export default Plugin.define({
  id: "verifier",
  async setup(ctx) {
    const editedFiles = new Map<string, Set<string>>()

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

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "verifier",
        description: "Read-only verification evidence for recent changes",
      })
      editor.add({
        name: "check",
        description:
          "Gather read-only verification evidence for recent changes: files edited in this session (tracked by the plugin), VCS status, and the working diff (truncated). Use before final delivery, then spawn the verifier and skeptic subagents with this evidence and run targeted project checks. Never edits files.",
        input: {
          type: "object",
          properties: {
            requirement: {
              type: "string",
              description:
                "The original user requirement/task these changes must satisfy",
            },
          },
          required: [],
          additionalProperties: false,
        },
        options: { namespace: "verifier", codemode: true },
        execute: async (input: any, context: any) => {
          const sessionID: string | undefined = context?.sessionID
          const files = sessionID
            ? [...(editedFiles.get(sessionID) ?? [])]
            : [...new Set([...editedFiles.values()].flatMap((s) => [...s]))]

          let status = "unavailable"
          try {
            status = truncate(stringify(await ctx.vcs.status()), MAX_STATUS_CHARS)
          } catch (error) {
            status = `unavailable: ${errorText(error)}`
          }

          let diff = "unavailable"
          try {
            diff = truncate(
              stringify(await ctx.vcs.diff({ mode: "working", context: 3 })),
              MAX_DIFF_CHARS,
            )
          } catch (error) {
            diff = `unavailable: ${errorText(error)}`
          }

          try {
            await context?.progress?.({ status: "verifier evidence gathered" })
          } catch {
            // Progress reporting is best-effort only.
          }

          const requirement =
            typeof input?.requirement === "string" && input.requirement.trim()
              ? input.requirement.trim()
              : "(not provided — state the original requirement when you spawn the verifier)"

          const content = [
            "# Verification evidence",
            "",
            `Requirement: ${requirement}`,
            "",
            sessionID
              ? "## Files edited in this session (plugin-tracked)"
              : "## Files edited in tracked sessions (calling session unknown; plugin-tracked)",
            files.length ? files.map((f) => `- ${f}`).join("\n") : "(none tracked)",
            "",
            "## VCS status",
            status,
            "",
            "## Working diff (truncated)",
            diff,
            "",
            "Note: the working diff may omit contents of untracked files; read tracked paths above directly when needed.",
            "",
            "## Next steps",
            VERIFY_WORKFLOW,
          ].join("\n")

          return { content }
        },
      })
    })

    await ctx.tool.hook("execute.after", (event: any) => {
      if (event?.status !== "completed") return
      if (event?.tool !== "edit" && event?.tool !== "write") return
      const file =
        event?.input?.path ?? event?.input?.filePath ?? event?.input?.file
      if (typeof file !== "string" || !file) return
      const sessionID = typeof event?.sessionID === "string" ? event.sessionID : "default"
      if (!editedFiles.has(sessionID)) editedFiles.set(sessionID, new Set())
      editedFiles.get(sessionID)!.add(file)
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

    return () => editedFiles.clear()
  },
})
