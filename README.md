# opencode-verifier

Independent, read-only verification for OpenCode sessions. One call gathers
evidence about the recent changes, runs targeted project checks, then runs
the changes past two specialized subagents: a **verifier** that hunts for
confirmed defects, and a **skeptic** that tries to refute each finding so
only real, actionable issues survive.

## Install

Add it to the `plugins` list in your `opencode.json(c)`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:pouya-nasiri-2008/opencode-verifier#main"
  ]
}
```

For local development, copy `src/` into your project's
`.opencode/plugins/verifier/` — project-local plugins load automatically.

## Usage

- Run `/verify` (optionally with a focus, e.g. `/verify the auth changes`) in
  a session, or ask the agent to verify its recent changes.
- Or call the `verifier_check` tool directly. By default it orchestrates the
  whole pass: evidence → targeted checks → verifier → skeptic → confirmed
  findings. Set `orchestrate: false` for evidence only, or `checks: "none"`
  to skip deterministic checks.
- Fixes are made only when the original task asked for them; otherwise the
  pass reports confirmed issues and makes no edits.

## What you get

- **`verifier` agent** — independent, read-only reviewer. Reports only
  confirmed issues with severity, file/line evidence, and the smallest fix.
- **`skeptic` agent** — re-checks every finding against the evidence and
  drops unsupported or contradicted ones.
- **`verifier_check` tool** — read-only evidence packet (session-tracked
  edited files and their bounded contents, VCS status, working diff),
  built-in targeted checks, and the orchestrated verifier/skeptic verdict.
- **`/verify` command** — runs the full workflow in the current session.

Both agents have `edit` and `shell` permissions denied, so read-only is
enforced by the permission system, not just by prompt instructions.

## Auto-verify (default on)

When the plugin tracks edit/write changes in a session, it automatically
verifies them when the session goes idle — no manual call needed. It stays
silent when clean; if confirmed issues (or an orchestration failure) are
found, it injects a synthetic message into the session so the agent can fix
or report them. Anti-loop guards: a signature of the tracked files
(path + size + mtime) and a per-session cooldown (default 20 minutes) prevent
repeat runs on unchanged work. Auto-verify is intentionally lightweight: it
runs only the verifier (the skeptic stays in the manual `/verify` path,
unless `autoVerifySkeptic: true`), uses a smaller evidence budget, and skips
the package test script (lint/typecheck only). It triggers only when
meaningful source/config files changed — docs/text-only edits, lockfiles,
and generated/output paths are skipped, and turns with no specifiable
requirement (question/status-only prompts) are skipped entirely. Tiny
single-file edits (under 300 bytes) are also skipped in auto mode. Free-quota
failures back off for an hour and stay silent in auto mode instead of
injecting a message.

Disable or tune it with plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "github:pouya-nasiri-2008/opencode-verifier#main",
      "options": { "autoVerify": false, "autoVerifyCooldownMs": 60000 }
    }
  ]
}
```

Set `"debug": true` in the options above for verbose auto-verify logs
(default false; subscription/verification failures are always logged).

## Targeted checks

Detected from the project itself, with per-check timeouts:

- `package.json` scripts: `typecheck` and `lint` when present, plus `test`
  when requested or when changed files look test-related.
- Changed Python files: `python -m py_compile` (falls back to `py -3`).
- Changed Go files: `go vet ./...` in the owning `go.mod` module.
- Changed Rust files: `cargo check` in the owning `Cargo.toml` crate.
- Checks and VCS evidence are resolved against the edited project root (the
  nearest `package.json`/repository above the changed files), not just the
  session directory, so nested repos in a parent workspace still verify.

Unavailable tools are reported as such, never silently skipped.

## Limitations (MVP)

- Tracked edited files persist in plugin storage per session, but reset if
  the plugin storage is cleared or the server profile is reset.
- The working diff may omit contents of untracked files; tracked file
  contents are included (bounded) so newly created files are still reviewed.
- Orchestration creates short-lived child sessions for the verifier and
  skeptic and removes them afterwards. If child sessions are unavailable in
  a given OpenCode build, the tool degrades to evidence + checks with
  manual-review instructions.
- Go/Rust checks are module-level (`go vet ./...`, `cargo check`), not
  per-file.
- Auto-verify runs only while the server is running and the session goes
  idle; its cooldown may skip an immediate re-verify after fixes (manual
  `/verify` is always available).

## License

MIT
