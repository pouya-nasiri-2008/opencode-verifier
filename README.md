# opencode-verifier

Independent, read-only verification for OpenCode sessions. Before an agent
delivers its work, this plugin gathers evidence about the recent changes and
runs them past two specialized subagents: a **verifier** that hunts for
confirmed defects, and a **skeptic** that tries to refute each finding so only
real, actionable issues survive.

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

For local development, copy `src/index.ts` into your project's
`.opencode/plugins/verifier/index.ts` — project-local plugins load
automatically.

## Usage

- Run `/verify` (optionally with a focus, e.g. `/verify the auth changes`) in
  a session, or ask the agent to verify its recent changes.
- The workflow calls the `verifier_check` tool, spawns the `verifier`
  subagent with the evidence, runs targeted project checks, then passes
  findings to the `skeptic` subagent.
- Fixes are made only when the original task asked for them; otherwise the
  pass reports confirmed issues and makes no edits.

## What you get

- **`verifier` agent** — independent, read-only reviewer. Reports only
  confirmed issues with severity, file/line evidence, and the smallest fix.
- **`skeptic` agent** — re-checks every finding against the evidence and
  drops unsupported or contradicted ones.
- **`verifier_check` tool** — read-only evidence packet: files edited in the
  calling session (tracked in memory), VCS status, and the working diff
  (truncated).
- **`/verify` command** — runs the full workflow in the current session.

Both agents have `edit` and `shell` permissions denied, so read-only is
enforced by the permission system, not just by prompt instructions.

## Limitations (MVP)

- Tracked edited files are kept in memory per session and reset when the
  plugin reloads or the server restarts.
- The working diff may omit contents of untracked files; tracked paths are
  listed so a reviewer can read them directly.
- Targeted checks are run by the session agent (existing test/lint/typecheck
  scripts relevant to the changed files), not by the plugin itself.

## License

MIT
