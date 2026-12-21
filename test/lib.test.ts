import { describe, expect, test } from "bun:test"
import {
  autoPackageScripts,
  extractAssistantText,
  extractLastUserText,
  extractSection,
  formatResult,
  hasTestLikePath,
  isCleanVerdict,
  isProbablyText,
  isTextExtension,
  scopedTrackedFiles,
  truncate,
} from "../src/lib.ts"

describe("truncate", () => {
  test("keeps short text unchanged", () => {
    expect(truncate("abc", 10)).toBe("abc")
  })

  test("truncates long text with a marker", () => {
    const out = truncate("x".repeat(50), 10)
    expect(out.startsWith("x".repeat(10))).toBe(true)
    expect(out).toContain("[truncated 40 chars]")
  })
})

describe("scopedTrackedFiles", () => {
  const tracked = new Map<string, Set<string>>([
    ["s1", new Set(["a.ts", "b.ts"])],
    ["s2", new Set(["c.ts"])],
  ])

  test("returns only the calling session's files", () => {
    expect(scopedTrackedFiles(tracked, "s1")).toEqual({
      files: ["a.ts", "b.ts"],
      scoped: true,
    })
  })

  test("unknown session gets an empty scoped list, not other sessions' files", () => {
    expect(scopedTrackedFiles(tracked, "fresh-session")).toEqual({
      files: [],
      scoped: true,
    })
  })

  test("unions all sessions when the session is unknown", () => {
    const result = scopedTrackedFiles(tracked, undefined)
    expect(result.scoped).toBe(false)
    expect(result.files.sort()).toEqual(["a.ts", "b.ts", "c.ts"])
  })
})

describe("extractAssistantText", () => {
  test("returns the last assistant message text", () => {
    const messages = [
      { role: "user", parts: [{ type: "text", text: "review this" }] },
      { role: "assistant", parts: [{ type: "text", text: "VERIFIED" }] },
    ]
    expect(extractAssistantText(messages)).toBe("VERIFIED")
  })

  test("ignores reasoning and tool parts, keeping only text parts", () => {
    const messages = [
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "secret reasoning" },
          { type: "tool", name: "read", state: { input: { path: "x.ts" } } },
          { type: "text", text: "VERIFIED clean" },
        ],
      },
    ]
    expect(extractAssistantText(messages)).toBe("VERIFIED clean")
  })

  test("extractLastUserText returns the last user text only", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { type: "user", parts: [{ type: "text", text: "second" }] },
    ]
    expect(extractLastUserText(messages)).toBe("second")
  })

  test("extractSection returns one known report section body", () => {
    const text = "# H\n\n## Verifier findings\nfoo\n## Next steps\nbar\n"
    expect(extractSection(text, "## Verifier findings")).toBe("foo")
    expect(extractSection(text, "## Missing")).toBe("")
  })

  test("extractSection preserves embedded ## headings from model output", () => {
    const text =
      "## Skeptic verdict (confirmed issues only)\n## Confirmed issues\n1. bad\n## Next steps\nx\n"
    expect(
      extractSection(text, "## Skeptic verdict (confirmed issues only)"),
    ).toBe("## Confirmed issues\n1. bad")
  })

  test("isCleanVerdict requires an anchored clean marker", () => {
    expect(isCleanVerdict("No confirmed issues.")).toBe(true)
    expect(isCleanVerdict("VERIFIED - checked the diff")).toBe(true)
    expect(isCleanVerdict("not VERIFIED - found issues")).toBe(false)
    expect(isCleanVerdict("CONFIRMED ISSUES\n1. bad")).toBe(false)
    expect(isCleanVerdict("")).toBe(false)
  })

  test("returns empty string when there is no assistant text", () => {
    expect(extractAssistantText([{ role: "user", content: "hi" }])).toBe("")
    expect(extractAssistantText(null)).toBe("")
  })
})

describe("autoPackageScripts", () => {
  test("picks typecheck then lint, skips test unless requested", () => {
    const scripts = { test: "bun test", lint: "eslint .", typecheck: "tsc" }
    expect(autoPackageScripts(scripts, false)).toEqual(["typecheck", "lint"])
    expect(autoPackageScripts(scripts, true)).toEqual([
      "typecheck",
      "lint",
      "test",
    ])
  })

  test("ignores missing and empty scripts", () => {
    expect(autoPackageScripts({ lint: "  " }, true)).toEqual([])
    expect(autoPackageScripts(undefined, true)).toEqual([])
  })
})

describe("path helpers", () => {
  test("hasTestLikePath detects test files", () => {
    expect(hasTestLikePath(["src/index.ts"])).toBe(false)
    expect(hasTestLikePath(["src/foo.test.ts"])).toBe(true)
    expect(hasTestLikePath(["tests/test_thing.py"])).toBe(true)
  })

  test("isTextExtension allows source/text and rejects binaries", () => {
    expect(isTextExtension("a/b.ts")).toBe(true)
    expect(isTextExtension("a/b")).toBe(true)
    expect(isTextExtension("a/b.exe")).toBe(false)
    expect(isTextExtension("a/b.png")).toBe(false)
  })

  test("isTextExtension uses the basename, not dotted directories", () => {
    expect(isTextExtension(".github/CODEOWNERS")).toBe(true)
    expect(isTextExtension("src/v1.2/Makefile")).toBe(true)
    expect(isTextExtension("dir.with.dots/file.exe")).toBe(false)
  })

  test("isProbablyText rejects NUL bytes", () => {
    expect(isProbablyText(new TextEncoder().encode("hello"))).toBe(true)
    expect(isProbablyText(new Uint8Array([104, 105, 0, 33]))).toBe(false)
  })
})

describe("formatResult", () => {
  test("missing command is UNAVAILABLE, timeout is FAIL", () => {
    const missing = formatResult("npm run test", {
      code: 1,
      stdout: "",
      stderr: "'npm.cmd' is not recognized as an internal or external command",
      missing: true,
    })
    expect(missing).toContain("- npm run test: UNAVAILABLE")

    const timedOut = formatResult("npm run test", {
      code: null,
      stdout: "",
      stderr: "",
      error: "ETIMEDOUT",
      missing: false,
    })
    expect(timedOut).toContain("- npm run test: FAIL (timeout/aborted: ETIMEDOUT)")

    const passed = formatResult("npm run lint", {
      code: 0,
      stdout: "ok",
      stderr: "",
      missing: false,
    })
    expect(passed).toContain("- npm run lint: PASS")
  })
})
