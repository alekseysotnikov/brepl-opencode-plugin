# Plugin development notes

OpenCode-specific notes for maintaining this plugin. User-facing installation
and usage live in [README.md](README.md).

## Entrypoints

`brepl.ts` exports one default object with both entrypoints. OpenCode 2.x calls
`setup(ctx)`; OpenCode 1.18.29+ calls `server(input)`.

```ts
import type { Plugin } from "@opencode/plugin"

const definition: Plugin.Plugin = {
  id: "brepl",
  async setup(ctx) {
    const directory = ctx.location.directory
    await ctx.tool.hook("execute.before", (event) =>
      validateBefore(directory, event.tool, event.input, event.sessionID),
    )
    await ctx.tool.hook("execute.after", (event) =>
      evaluateAfter(directory, event.tool, event.input, event.sessionID),
    )
    // session cleanup: ctx.event.subscribe({ types: ["session.deleted"] })
    return () => controller.abort()
  },
}

export default {
  ...definition,
  async server(input) {
    return {
      event: async ({ event }) => {
        if (event.type === "session.deleted") {
          await sessionEnd(directory, event.properties.info.id)
        }
      },
      "tool.execute.before": async (toolInput, output) => {
        await validateBefore(directory, toolInput.tool, output.args, toolInput.sessionID)
      },
      "tool.execute.after": async (toolInput) => {
        await evaluateAfter(directory, toolInput.tool, toolInput.args, toolInput.sessionID)
      },
    }
  },
}
```

V1 differences that matter:

- Tool args are on **`input.args`** for `tool.execute.after` (the output object
  holds `title`/`output`/`metadata`).
- The session id is on **`input.sessionID`** for both tool hooks.
- There are no `session.created`/`session.deleted` hooks. Use the generic
  **`event`** hook and read `event.properties.info.id`.
- The plugin input includes `directory`; fall back to `process.cwd()` only if it
  is absent.

## brepl hook contract

All hook calls are `brepl hooks <command>` with a JSON payload on stdin. The
plugin uses `spawn` (no shell) and writes the payload directly to the child's
stdin.

### validate

```json
{
  "tool_name": "Write",
  "tool_input": { "file_path": "/abs/a.clj", "content": "(defn foo []" },
  "session_id": "ses_123"
}
```

For Edit, send `old_string` and `new_string` instead of `content`. Sending only
`content` makes brepl validate the fragment in isolation, and brepl cannot
return an Edit fix (`adjust-new-string-for-fix` needs the original string).

`session_id` is required for `hooks validate` to snapshot the project. Without
it, `hooks eval` sees no baseline, `detect-changes` returns `nil`, and nothing is
ever evaluated.

The plugin skips files whose extension is not Clojure/Babashka. Extensionless
files are validated only when their content starts with a `bb` shebang.

### eval

```json
{
  "tool_name": "Write",
  "tool_input": { "file_path": "/abs/a.clj" },
  "session_id": "ses_123"
}
```

`brepl` detects files changed since the last snapshot, balances and reloads
them, and returns `hookSpecificOutput.permissionDecisionReason` with any fixes
or evaluation errors. The plugin runs this only for completed calls and appends
the message to `result.content` (as a text block for array content) plus
`result.metadata.brepl`.

### session-end

```json
{ "session_id": "ses_123" }
```

Removes brepl's per-session backups and tracker state.

### Auto-fix response

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "updatedInput": {
      "file_path": "/abs/a.clj",
      "content": "(defn foo [])"
    }
  }
}
```

`updatedInput` uses Claude-Code-style keys: `content` for Write and `new_string`
for Edit. Map `new_string` back to OpenCode's `newString` when applying it.

For a syntax error that cannot be fixed, brepl exits 1 with
`permissionDecision: "deny"` and a `permissionDecisionReason`; throw that reason
so the model sees it.

## Local development

- `brepl.ts` is the source of truth.
- `.opencode/plugins/brepl.ts` is a one-line re-export used only for local
  dogfooding in this repository.
- `install.sh` copies `brepl.ts` into a project or the global plugin directory.

## Debugging

```bash
BREPL_DEBUG=1 opencode          # writes brepl-debug.log in the project
BREPL_VERBOSE=1 opencode        # prints hook activity to the console
BREPL_PATH=/path/to/brepl opencode
```

The plugin is silent by default and never blocks an edit when brepl is missing
or fails; check the debug log when a hook appears not to run.

## Tests

```bash
npm test          # node brepl.test.ts
npm run typecheck # tsc --noEmit
```

The stub `brepl` executable parses stdin as JSON and records the argv/payload.
It covers Write and Edit auto-fix, session ids, multi-line content, deny
reasons, evaluation reports, V1 hook wiring, cleanup, and fail-open behavior.
