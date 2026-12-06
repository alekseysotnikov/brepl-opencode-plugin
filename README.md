# brepl opencode plugin

[Brepl](https://github.com/licht1stein/brepl) integration for OpenCode - automatic Clojure syntax validation, auto-fix, and REPL evaluation.

Supports both plugin APIs from one file:

- **OpenCode 2.x** - `{ id, setup }` definition (`@opencode/plugin` API)
- **OpenCode 1.18.29+** - `server()` V1 hooks

Detailed `brepl` features [here](https://github.com/licht1stein/brepl?tab=readme-ov-file#what-is-brepl).

## Features

- **Pre-edit Validation** - validates the file that will result from an Edit/Write
- **Auto-Correction** - applies brepl's bracket fixes to Write (`content`) and Edit (`newString`)
- **Post-edit Evaluation** - evaluates changed Clojure files in the running nREPL and appends brepl's warnings/errors to the tool result (`content` and `metadata.brepl`)
- **Clojure-only** - edits to non-Clojure files are skipped without spawning brepl

## Installation

### 1. Install brepl

#### Shortcut

```shell
bbin install io.github.licht1stein/brepl
brepl --help
```

#### or

Follow [instruction](https://github.com/licht1stein/brepl?tab=readme-ov-file#installation)

### 2. Install Plugin

#### Global (default)

```bash
# to `~/.config/opencode/plugins/brepl.ts`
./install.sh
```

#### Local project

```bash
./install.sh /path/to/project
```

#### Manually

Copy `brepl.ts` to either:

- Global plugin directory (`~/.config/opencode/plugins/`)
- Project plugin directory (`.opencode/plugins/`)

### 3. Enable it

Files in `.opencode/plugins/` (and `~/.config/opencode/plugins/`) are discovered
automatically. Do **not** add a bare `"brepl"` entry to the `plugins` array:
that name resolves to the unrelated `brepl` npm package (a Node REPL).

```jsonc
// ~/.config/opencode/opencode.json (OpenCode 2.x)
{
  "plugins": [] // local plugins are auto-discovered
}
```

On OpenCode 1.x the config key is `plugin` (singular). Either way, the file in
the plugins directory is loaded on its own.

## Usage

```bash
# Just run in your project dir
opencode
```

The plugin validates and fixes Clojure files on Edit/Write, then evaluates the
changed files in the nREPL server that `brepl` discovers.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `BREPL_PATH` | `brepl` | Path (or PATH name) of the brepl executable |
| `BREPL_ARGS` | - | Extra arguments passed to brepl before `hooks` |
| `BREPL_DEBUG` | off | Write `brepl-debug.log` in the project directory |
| `BREPL_VERBOSE` | off | Print hook activity to the OpenCode console |
| `BREPL_QUIET` | off | Suppress console output even when debug/verbose is on |

`BREPL_DEBUG=1` and `BREPL_VERBOSE=1` also enable console output. The plugin is
silent by default.

## Architecture

### V2

```
OpenCode Starts
       ↓
plugin.setup(ctx)
       ↓
┌────────────────────────────────────┐
│  Edit/Write Clojure File           │
├────────────────────────────────────┤
│  ctx.tool.hook("execute.before")   │
│       ↓                            │
│  brepl hooks validate (stdin)      │
│       ↓                            │
│  allow + Write.content /           │
│  Edit.newString corrected          │
└────────────────────────────────────┘
       ↓
File Written
       ↓
┌────────────────────────────────────┐
│  ctx.tool.hook("execute.after")    │
│       ↓                            │
│  brepl hooks eval (sessionID)      │
│       ↓                            │
│  append report to tool result      │
└────────────────────────────────────┘
       ↓
event "session.deleted" → cleanup backups/tracker
```

The `session_id` is sent with `hooks validate`, so brepl snapshots the project
before the edit; `hooks eval` can then detect and evaluate the changed files.

### V1

`server()` uses `tool.execute.before` / `tool.execute.after` (tool args live on
`input.args`, session id on `input.sessionID`) and the generic `event` hook for
`session.deleted`. It shares the same validation, auto-fix, evaluation and
cleanup code as V2.

## Testing

```bash
npm install
npm test          # node brepl.test.ts (Node >= 22.18 strips TS types)
npm run typecheck # tsc --noEmit
```

The test suite uses a stub `brepl` executable, so no nREPL is required.

## Development

`brepl.ts` is the source of truth. `.opencode/plugins/brepl.ts` is a one-line
re-export used only for local dogfooding in this repository, so there is no
second copy to keep in sync.

## License

Public domain - see [LICENSE](LICENSE).
