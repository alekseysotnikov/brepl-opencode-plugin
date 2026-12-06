// Test suite for brepl-opencode-plugin (V1 + V2 entrypoints)
// Run: node brepl.test.ts   (Node >= 22.18 strips TypeScript types natively)
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// ---------------------------------------------------------------------------
// Tiny test runner
// ---------------------------------------------------------------------------
let passed = 0
let failed = 0

const test = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn()
    console.log(`✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`✗ ${name}\n  ${(e as Error).message}`)
    failed++
  }
}

type Assert = {
  equal(actual: unknown, expected: unknown, msg?: string): void
  contains(actual: string, expected: string, msg?: string): void
  ok(value: unknown, msg?: string): asserts value
}

const assert: Assert = {
  equal(actual: unknown, expected: unknown, msg?: string) {
    if (actual !== expected) {
      throw new Error(msg ?? `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
  },
  contains(actual: string, expected: string, msg?: string) {
    if (!actual.includes(expected)) {
      throw new Error(msg ?? `expected to contain ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
    }
  },
  ok(value: unknown, msg?: string): asserts value {
    if (!value) throw new Error(msg ?? "expected truthy value")
  },
}

const wait = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Stub `brepl` executable. It parses stdin as JSON, which catches payload
// corruption, and records the argv + payload for assertions.
// ---------------------------------------------------------------------------
const dir = mkdtempSync(join(tmpdir(), "brepl-plugin-test-"))
const captureFile = join(dir, "capture.json")
const stubPath = join(dir, "brepl-stub.mjs")

writeFileSync(
  stubPath,
  `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs"

const payload = JSON.parse(readFileSync(0, "utf8"))
writeFileSync(process.env.BREPL_CAPTURE, JSON.stringify({ argv: process.argv.slice(2), payload }))

const mode = process.env.BREPL_MODE || "default"
const toolInput = payload.tool_input || {}
const reply = (value, code = 0) => {
  process.stdout.write(JSON.stringify(value))
  process.exitCode = code
}

switch (mode) {
  case "fix-write":
    reply({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { file_path: toolInput.file_path, content: "(defn foo [])" } } })
    break
  case "fix-edit":
    reply({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { file_path: toolInput.file_path, old_string: toolInput.old_string, new_string: "(def x 2)" } } })
    break
  case "deny":
    reply({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "bad syntax: unmatched delimiter" } }, 1)
    break
  case "eval-warn":
    reply({ hookSpecificOutput: { hookEventName: "PostToolUse", permissionDecision: "allow", permissionDecisionReason: "Error in a.clj: Undefined symbol" } })
    break
  case "fail":
    process.stderr.write("boom")
    process.exitCode = 2
    break
  default:
    reply({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })
}
`,
)
chmodSync(stubPath, 0o755)

process.env.BREPL_PATH = stubPath
process.env.BREPL_CAPTURE = captureFile
process.env.BREPL_DEBUG = "1"
process.env.BREPL_QUIET = "1"
process.env.BREPL_MODE = "default"
delete process.env.BREPL_ARGS

// Import AFTER env is set: BREPL_PATH is read at module load.
const { default: plugin } = await import("./brepl.ts")

// ---------------------------------------------------------------------------
// Fake OpenCode V2 context
// ---------------------------------------------------------------------------
const makeStream = () => {
  const queue: unknown[] = []
  let resolveNext: ((r: IteratorResult<unknown>) => void) | undefined
  let closed = false

  const stream = {
    push(event: unknown) {
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: event, done: false })
      } else {
        queue.push(event)
      }
    },
    close() {
      closed = true
      if (resolveNext) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: undefined, done: true })
      }
    },
    [Symbol.asyncIterator]() {
      return this
    },
    next(): Promise<IteratorResult<unknown>> {
      if (queue.length) return Promise.resolve({ value: queue.shift(), done: false })
      if (closed) return Promise.resolve({ value: undefined, done: true })
      return new Promise((resolve) => {
        resolveNext = resolve
      })
    },
    return(): Promise<IteratorResult<unknown>> {
      closed = true
      return Promise.resolve({ value: undefined, done: true })
    },
  }
  return stream
}

type Hook = (event: any) => Promise<void> | void

const makeCtx = (directory: string) => {
  const hooks = new Map<string, Hook[]>()
  const stream = makeStream()
  let signal: AbortSignal | undefined

  const ctx = {
    location: { directory, project: { id: "test", directory, canonical: directory } },
    app: { name: "opencode", version: "2.4.5", channel: "test" },
    tool: {
      hook: async (name: string, callback: Hook) => {
        const list = hooks.get(name) ?? []
        list.push(callback)
        hooks.set(name, list)
        return { dispose: async () => {} }
      },
    },
    event: {
      subscribe: async function* (options?: { signal?: AbortSignal }) {
        signal = options?.signal
        yield* stream as AsyncIterable<any>
      },
    },
  }

  const fire = async (name: string, event: unknown) => {
    for (const hook of hooks.get(name) ?? []) await hook(event)
  }

  return {
    ctx,
    hooks,
    stream,
    fire,
    get signal() {
      return signal
    },
  }
}

type Captured = {
  argv: string[]
  payload: {
    tool_name?: string
    tool_input?: Record<string, any>
    session_id?: string
  }
}

const captured = (): Captured | null =>
  existsSync(captureFile)
    ? (JSON.parse(readFileSync(captureFile, "utf-8")) as Captured)
    : null

const debugLog = () =>
  existsSync(join(dir, "brepl-debug.log"))
    ? readFileSync(join(dir, "brepl-debug.log"), "utf-8")
    : ""

const reset = () => {
  if (existsSync(captureFile)) rmSync(captureFile)
  process.env.BREPL_MODE = "default"
}

const editPath = join(dir, "a.clj")

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
await test("exports a V2 definition with id + setup + V1 server()", async () => {
  assert.equal(plugin.id, "brepl")
  assert.equal(typeof plugin.setup, "function")
  assert.equal(typeof plugin.server, "function")
})

await test("setup registers execute.before, execute.after and an event subscription", async () => {
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  assert.ok(h.hooks.has("execute.before"), "missing execute.before hook")
  assert.ok(h.hooks.has("execute.after"), "missing execute.after hook")
  assert.contains(debugLog(), "[BreplPlugin] Plugin initialized")
})

await test("execute.before skips non edit/write tools", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.before", {
    tool: "read",
    input: { filePath: editPath, content: "(def x 1)" },
    sessionID: "s1",
  })
  assert.equal(captured(), null, "brepl must not be invoked")
})

await test("execute.before skips when filePath is missing", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.before", {
    tool: "write",
    input: { content: "(def x 1)" },
    sessionID: "s1",
  })
  assert.equal(captured(), null, "brepl must not be invoked")
})

await test("execute.before skips when content is missing", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.before", {
    tool: "write",
    input: { filePath: editPath },
    sessionID: "s1",
  })
  assert.equal(captured(), null, "brepl must not be invoked")
})

await test("execute.before skips non-Clojure files", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.before", {
    tool: "write",
    input: { filePath: join(dir, "notes.md"), content: "# hello" },
    sessionID: "s1",
  })
  assert.equal(captured(), null, "brepl must not be invoked for .md files")
})

await test("execute.before validates Write with tool_name and session_id", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.before", {
    tool: "write",
    input: { filePath: editPath, content: "(defn foo [" },
    sessionID: "s1",
  })

  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.argv.join(" "), "hooks validate")
  assert.equal(call.payload.tool_name, "Write")
  assert.equal(call.payload.session_id, "s1")
  assert.equal(call.payload.tool_input?.file_path, editPath)
  assert.equal(call.payload.tool_input?.content, "(defn foo [")
})

await test("execute.before sends Edit as old_string/new_string", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.before", {
    tool: "edit",
    input: { filePath: editPath, oldString: "(def x 1)", newString: "(def x 2" },
    sessionID: "s1",
  })

  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.payload.tool_name, "Edit")
  assert.equal(call.payload.session_id, "s1")
  assert.equal(call.payload.tool_input?.old_string, "(def x 1)")
  assert.equal(call.payload.tool_input?.new_string, "(def x 2")
})

await test("execute.before preserves multi-line and backslash content", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const content = '(def s "line1\\nline2")\n(defn foo [x]\n  (+ x 1))'
  await h.fire("execute.before", {
    tool: "write",
    input: { filePath: editPath, content },
    sessionID: "s1",
  })
  assert.equal(captured()?.payload.tool_input?.content, content)
})

await test("execute.before applies brepl Auto-fix to Write content", async () => {
  reset()
  process.env.BREPL_MODE = "fix-write"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const input: Record<string, unknown> = { filePath: editPath, content: "(defn foo [" }
  await h.fire("execute.before", { tool: "write", input, sessionID: "s1" })
  assert.equal(input.content, "(defn foo [])")
})

await test("execute.before applies brepl Auto-fix to Edit newString", async () => {
  reset()
  process.env.BREPL_MODE = "fix-edit"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const input: Record<string, unknown> = {
    filePath: editPath,
    oldString: "(def x 1)",
    newString: "(def x 2",
  }
  await h.fire("execute.before", { tool: "edit", input, sessionID: "s1" })
  assert.equal(input.newString, "(def x 2)")
  assert.equal(input.content, undefined, "must not invent a content field for Edit")
})

await test("execute.before throws with brepl's deny reason", async () => {
  reset()
  process.env.BREPL_MODE = "deny"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  let message = ""
  try {
    await h.fire("execute.before", {
      tool: "write",
      input: { filePath: editPath, content: "(defn [" },
      sessionID: "s1",
    })
  } catch (e) {
    message = (e as Error).message
  }
  assert.contains(message, "bad syntax: unmatched delimiter")
})

await test("execute.after evaluates with the event sessionID", async () => {
  reset()
  process.env.BREPL_MODE = "eval-warn"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.after", {
    tool: "write",
    input: { filePath: editPath },
    sessionID: "session-42",
    status: "completed",
    result: { content: "written" },
  })

  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.argv.join(" "), "hooks eval")
  assert.equal(call.payload.tool_name, "Write")
  assert.equal(call.payload.session_id, "session-42")
})

await test("execute.after appends brepl's report to a string result", async () => {
  reset()
  process.env.BREPL_MODE = "eval-warn"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const event = {
    tool: "write",
    input: { filePath: editPath },
    sessionID: "s1",
    status: "completed",
    result: { content: "written" },
  }
  await h.fire("execute.after", event)
  assert.contains(String(event.result.content), "[brepl] Error in a.clj: Undefined symbol")
})

await test("execute.after appends brepl's report to an array result", async () => {
  reset()
  process.env.BREPL_MODE = "eval-warn"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const event = {
    tool: "write",
    input: { filePath: editPath },
    sessionID: "s1",
    status: "completed",
    result: { content: [{ type: "file", uri: "file:///a.clj", mime: "text/plain" }] },
  }
  await h.fire("execute.after", event)
  assert.ok(Array.isArray(event.result.content), "content must stay an array")
  const appended = event.result.content[1] as unknown as { type: string; text: string }
  assert.equal(appended.type, "text")
  assert.contains(appended.text, "Undefined symbol")
})

await test("execute.after skips evaluation without a session id", async () => {
  reset()
  process.env.BREPL_MODE = "eval-warn"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.after", {
    tool: "write",
    input: { filePath: editPath },
    sessionID: undefined,
    status: "completed",
    result: {},
  })
  assert.equal(captured(), null, "brepl must not be invoked")
})

await test("execute.after skips non-Clojure files", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.after", {
    tool: "write",
    input: { filePath: join(dir, "notes.md") },
    sessionID: "s1",
    status: "completed",
    result: {},
  })
  assert.equal(captured(), null, "brepl must not be invoked for .md files")
})

await test("execute.after skips failed tool calls", async () => {
  reset()
  process.env.BREPL_MODE = "eval-warn"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.after", {
    tool: "write",
    input: { filePath: editPath },
    sessionID: "s1",
    status: "failed",
    result: {},
  })
  assert.equal(captured(), null, "brepl must not run eval for a failed call")
})

await test("execute.after records the report in result metadata", async () => {
  reset()
  process.env.BREPL_MODE = "eval-warn"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const event = {
    tool: "write",
    input: { filePath: editPath },
    sessionID: "s1",
    status: "completed",
    result: { content: "written" } as Record<string, any>,
  }
  await h.fire("execute.after", event)
  assert.equal(event.result.metadata?.brepl, "Error in a.clj: Undefined symbol")
})

await test("execute.before skips extensionless non-Babashka files", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  await h.fire("execute.before", {
    tool: "write",
    input: { filePath: join(dir, "Makefile"), content: "all:\n\ttrue\n" },
    sessionID: "s1",
  })
  assert.equal(captured(), null, "brepl must not be invoked for non-Babashka files")
})

await test("execute.before validates extensionless Babashka scripts", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const scriptPath = join(dir, "build")
  await h.fire("execute.before", {
    tool: "write",
    input: { filePath: scriptPath, content: "#!/usr/bin/env bb\n(println :hi)" },
    sessionID: "s1",
  })
  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.payload.tool_input?.file_path, scriptPath)
})

await test("execute.before fails open when brepl errors", async () => {
  reset()
  process.env.BREPL_MODE = "fail"
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  const input: Record<string, unknown> = { filePath: editPath, content: "(def x" }
  await h.fire("execute.before", { tool: "write", input, sessionID: "s1" })
  assert.equal(input.content, "(def x", "input must be left untouched")
})

await test("session.deleted runs brepl session-end cleanup", async () => {
  reset()
  const h = makeCtx(dir)
  await plugin.setup(h.ctx as never)
  h.stream.push({ type: "session.deleted", data: { sessionID: "session-77" } })
  await wait(120)

  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.argv.join(" "), "hooks session-end")
  assert.equal(call.payload.session_id, "session-77")
})

await test("setup cleanup aborts the event subscription", async () => {
  const h = makeCtx(dir)
  const cleanup = await plugin.setup(h.ctx as never)
  assert.equal(typeof cleanup, "function")
  assert.ok(h.signal, "subscribe must receive a signal")
  await (cleanup as () => Promise<void>)()
  assert.ok(h.signal?.aborted, "signal must be aborted on cleanup")
  h.stream.close()
})

await test("V1 server() uses input.args and input.sessionID for validate", async () => {
  reset()
  const api = await plugin.server({ directory: dir })
  await api["tool.execute.before"](
    { tool: "write", sessionID: "v1-session" },
    { args: { filePath: editPath, content: "(defn foo [" } },
  )

  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.payload.tool_name, "Write")
  assert.equal(call.payload.session_id, "v1-session")
})

await test("V1 server() evaluates with input.args and reports the message", async () => {
  reset()
  process.env.BREPL_MODE = "eval-warn"
  const api = await plugin.server({ directory: dir })
  const output = { title: "Write", output: "written", metadata: {} as Record<string, unknown> }
  await api["tool.execute.after"](
    { tool: "write", sessionID: "v1-session", args: { filePath: editPath } },
    output,
  )

  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.payload.session_id, "v1-session")
  assert.contains(output.output, "[brepl]")
  assert.contains(String(output.metadata.brepl), "Undefined symbol")
})

await test("V1 server() cleans up on the session.deleted event", async () => {
  reset()
  const api = await plugin.server({ directory: dir })
  await api.event({
    event: { type: "session.deleted", properties: { info: { id: "v1-session" } } },
  })

  const call = captured()
  assert.ok(call, "brepl was not invoked")
  assert.equal(call.argv.join(" "), "hooks session-end")
  assert.equal(call.payload.session_id, "v1-session")
})

console.log(`\n${passed} passed, ${failed} failed`)
rmSync(dir, { recursive: true, force: true })
process.exit(failed > 0 ? 1 : 0)
