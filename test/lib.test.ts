import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ancestorDirs,
  autoPackageScripts,
  extractAssistantText,
  extractLastUserText,
  extractUserTexts,
  findMarkerRoots,
  findProjectRoots,
  formatResult,
  formatVcsData,
  hasTestLikePath,
  isCleanVerdict,
  isCodeFile,
  isIgnorableForAutoVerify,
  isProbablyText,
  isTextExtension,
  scopedTrackedFiles,
  truncate,
  usableRequirement,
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

  test("extractUserTexts returns all user texts in order", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { type: "user", parts: [{ type: "text", text: "second" }] },
    ]
    expect(extractUserTexts(messages)).toEqual(["first", "second"])
  })

  test("findMarkerRoots finds go.mod/Cargo.toml roots above changed files", async () => {
    const root = await mkdtemp(join(tmpdir(), "ov-marker-"))
    try {
      await writeFile(join(root, "go.mod"), "module example.com/x\n", "utf8")
      await writeFile(join(root, "Cargo.toml"), "[package]\n", "utf8")
      const nestedGo = join(root, "cmd", "app", "main.go")
      const nestedRs = join(root, "src", "lib.rs")
      expect(await findMarkerRoots(root, [nestedGo], "go.mod")).toEqual([root])
      expect(await findMarkerRoots(root, [nestedRs], "Cargo.toml")).toEqual([root])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("ancestorDirs walks nearest-first", () => {
    const dirs = ancestorDirs(join("root", "a", "b", "file.ts"))
    expect(dirs.slice(0, 2)).toEqual([join("root", "a", "b"), join("root", "a")])
  })

  test("findProjectRoots finds nearest package.json above changed files", async () => {
    const root = await mkdtemp(join(tmpdir(), "ov-roots-"))
    try {
      await writeFile(join(root, "package.json"), "{}", "utf8")
      const nested = join(root, "src", "deep", "file.ts")
      expect(await findProjectRoots(root, [nested])).toEqual([root])
      expect(await findProjectRoots(join(root, "nope"), [nested])).toEqual([root])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("isCleanVerdict requires an anchored clean marker", () => {
    expect(isCleanVerdict("No confirmed issues.")).toBe(true)
    expect(isCleanVerdict("VERIFIED - checked the diff")).toBe(true)
    expect(isCleanVerdict("**VERIFIED**")).toBe(true)
    expect(isCleanVerdict("not VERIFIED - found issues")).toBe(false)
    expect(isCleanVerdict("CONFIRMED ISSUES\n1. bad")).toBe(false)
    expect(isCleanVerdict("")).toBe(false)
    expect(
      isCleanVerdict(
        "I can't return VERIFIED here because the requirement is vague. No confirmed code defects found in the inspected content.",
      ),
    ).toBe(true)
  })

  test("usableRequirement rejects short question-only prompts", () => {
    expect(usableRequirement("چی شد؟")).toBe("")
    expect(usableRequirement("What happened?")).toBe("")
    expect(usableRequirement("make auto-verify skip docs-only edits")).toBe(
      "make auto-verify skip docs-only edits",
    )
    expect(usableRequirement("  ")).toBe("")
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
    expect(isTextExtension("a/b.php")).toBe(true)
    expect(isTextExtension("a/b.kt")).toBe(true)
    expect(isTextExtension("a/b.sql")).toBe(true)
    expect(isTextExtension("a/b")).toBe(true)
    expect(isTextExtension("a/b.exe")).toBe(false)
    expect(isTextExtension("a/b.png")).toBe(false)
  })

  test("isTextExtension uses the basename, not dotted directories", () => {
    expect(isTextExtension(".github/CODEOWNERS")).toBe(true)
    expect(isTextExtension("src/v1.2/Makefile")).toBe(true)
    expect(isTextExtension("dir.with.dots/file.exe")).toBe(false)
  })

  test("isCodeFile accepts source/config and rejects docs/text", () => {
    expect(isCodeFile("src/index.ts")).toBe(true)
    expect(isCodeFile("app/main.py")).toBe(true)
    expect(isCodeFile("package.json")).toBe(true)
    expect(isCodeFile("Makefile")).toBe(true)
    expect(isCodeFile("Dockerfile")).toBe(true)
    expect(isCodeFile("README.md")).toBe(false)
    expect(isCodeFile("notes.txt")).toBe(false)
    expect(isCodeFile("a/b.exe")).toBe(false)
    expect(isCodeFile("LICENSE")).toBe(false)
  })

  test("isIgnorableForAutoVerify skips lockfiles and generated paths", () => {
    expect(isIgnorableForAutoVerify("package-lock.json")).toBe(true)
    expect(isIgnorableForAutoVerify("a/node_modules/x.ts")).toBe(true)
    expect(isIgnorableForAutoVerify("dist/bundle.js")).toBe(true)
    expect(isIgnorableForAutoVerify("src/index.ts")).toBe(false)
    expect(isIgnorableForAutoVerify("src/build-guides.md")).toBe(false)
  })

  test("isProbablyText rejects NUL bytes", () => {
    expect(isProbablyText(new TextEncoder().encode("hello"))).toBe(true)
    expect(isProbablyText(new Uint8Array([104, 105, 0, 33]))).toBe(false)
  })
})

describe("formatVcsData", () => {
  test("status renders one compact line per file", () => {
    const raw = {
      location: { directory: "/repo" },
      data: [
        { file: "src/a.ts", status: "modified", additions: 10, deletions: 2 },
        { file: "src/b.ts", status: "added", additions: 5, deletions: 0 },
      ],
    }
    expect(formatVcsData(raw, "status")).toBe(
      "- src/a.ts (modified +10/-2)\n- src/b.ts (added +5/-0)",
    )
    expect(formatVcsData({ data: [] }, "status")).toBe("(no changes)")
  })

  test("diff renders raw patches without JSON escaping", () => {
    const raw = {
      data: [
        {
          file: "src/a.ts",
          patch: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
    }
    const out = formatVcsData(raw, "diff")
    expect(out).toContain("--- src/a.ts")
    expect(out).toContain("+new")
    expect(out).not.toContain("\\n")
  })

  test("falls back to JSON for unknown shapes", () => {
    expect(formatVcsData({ hello: "world" }, "status")).toContain("hello")
  })
})

describe("formatResult", () => {
  test("missing command is UNAVAILABLE, timeout is FAIL", () => {
    const missing = formatResult("npm run test", {
      code: 1,
      stdout: "",
      stderr: "'npm.cmd' is not recognized as an internal or external command",
      missing: true,
      timedOut: false,
    })
    expect(missing).toContain("- npm run test: UNAVAILABLE")

    const timedOut = formatResult("npm run test", {
      code: null,
      stdout: "",
      stderr: "",
      error: "ETIMEDOUT",
      missing: false,
      timedOut: true,
    })
    expect(timedOut).toContain("- npm run test: FAIL (timeout/aborted: ETIMEDOUT)")

    const ioFailure = formatResult("npm run test", {
      code: null,
      stdout: "",
      stderr: "",
      error: "spawn EACCES",
      missing: false,
      timedOut: false,
    })
    expect(ioFailure).toContain("- npm run test: FAIL (spawn EACCES)")
    expect(ioFailure).not.toContain("timeout/aborted")

    const passed = formatResult("npm run lint", {
      code: 0,
      stdout: "ok",
      stderr: "",
      missing: false,
      timedOut: false,
    })
    expect(passed).toContain("- npm run lint: PASS")
  })
})
