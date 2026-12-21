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

## Targeted checks

Detected from the project itself, with per-check timeouts:

- `package.json` scripts: `typecheck` and `lint` when present, plus `test`
  when requested or when changed files look test-related.
- Changed Python files: `python -m py_compile` (falls back to `py -3`).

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
- Go/Rust-specific check detection is not built in yet.

## License

MIT
