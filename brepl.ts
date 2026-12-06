// brepl-opencode-plugin - Clojure validation for OpenCode (V1 + V2)
//
// V2 entrypoint: `{ id, setup }` as documented in
// https://opencode.ai/docs/build/plugins/migrate-v1
// V1 entrypoint (OpenCode 1.18.29+): the `server()` function next to it.
import type { Plugin } from "@opencode/plugin"
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { join } from "node:path"

const BREPL_PATH = process.env.BREPL_PATH || "brepl"
const BREPL_EXTRA_ARGS = (process.env.BREPL_ARGS || "").split(/\s+/).filter(Boolean)
const DEBUG_ENABLED = process.env.BREPL_DEBUG === "1" || process.env.BREPL_DEBUG === "true"
const VERBOSE_ENABLED = process.env.BREPL_VERBOSE === "1" || process.env.BREPL_VERBOSE === "true"
const QUIET = process.env.BREPL_QUIET === "1" || process.env.BREPL_QUIET === "true"
const LOG_FILE_NAME = "brepl-debug.log"
const HOOK_TIMEOUT_MS = 60_000
const MAX_HOOK_OUTPUT = 10 * 1024 * 1024

type HookCommand = "validate" | "eval" | "session-end"

type ToolName = "edit" | "write"

type HookUpdatedInput = {
  file_path?: string
  content?: string
  new_string?: string
  newString?: string
}

type HookResponse = {
  hookSpecificOutput?: {
    hookEventName?: string
    permissionDecision?: string
    permissionDecisionReason?: string
    updatedInput?: HookUpdatedInput
  }
}

type ToolResultContent =
  | string
  | ReadonlyArray<
      | { type: "text"; text: string }
      | { type: "file"; uri: string; mime: string; name?: string }
    >

// Debug output is opt-in so the plugin stays silent during normal editing.
const log = (directory: string, msg: string, data?: unknown) => {
  if (DEBUG_ENABLED) {
    try {
      const line = `[${new Date().toISOString()}] ${msg}${data ? "\n" + JSON.stringify(data, null, 2) : ""}\n`
      appendFileSync(join(directory, LOG_FILE_NAME), line)
    } catch (e) {
      console.error("[brepl] File log error:", (e as Error).message)
    }
  }
  if ((DEBUG_ENABLED || VERBOSE_ENABLED) && !QUIET) {
    console.log(`[brepl] ${msg}${data ? " " + JSON.stringify(data) : ""}`)
  }
}

// Capitalize first letter: "write" -> "Write" (brepl/Claude hook convention)
const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "")

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined

const filePathOf = (input: unknown): string | undefined => {
  const args = asRecord(input)
  const value = args?.filePath ?? args?.path
  return typeof value === "string" && value ? value : undefined
}

const stringValue = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined

const contentOf = (tool: string, args: Record<string, unknown>): string | undefined =>
  tool === "write"
    ? stringValue(args.content)
    : stringValue(args.newString ?? args.new_string)

const extensionOf = (filePath: string): string => {
  const name = filePath.slice(
    Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1,
  )
  const dot = name.lastIndexOf(".")
  return dot >= 0 ? name.slice(dot).toLowerCase() : ""
}

const CLOJURE_EXTENSIONS = new Set([".clj", ".cljs", ".cljc", ".cljx", ".bb"])

const isClojureFile = (filePath: string, content?: string): boolean => {
  if (CLOJURE_EXTENSIONS.has(extensionOf(filePath))) return true
  // Extensionless Babashka scripts are only recognised by their shebang.
  const firstLine = content?.split("\n", 1)[0] ?? ""
  return /^#!.*\bbb\b/.test(firstLine)
}

// brepl expects Claude-Code-style snake_case tool input.
const toolInputOf = (
  tool: ToolName,
  args: Record<string, unknown>,
  filePath: string,
): Record<string, unknown> => {
  if (tool === "write") {
    return { file_path: filePath, content: args.content }
  }

  const oldString = args.oldString ?? args.old_string
  const newString = args.newString ?? args.new_string
  if (typeof oldString === "string" && typeof newString === "string") {
    return { file_path: filePath, old_string: oldString, new_string: newString }
  }
  // Fallback for tool variants that do not expose the old string.
  return { file_path: filePath, content: newString }
}

type EditTarget = {
  tool: ToolName
  args: Record<string, unknown>
  filePath: string
  content?: string
}

// Shared guard for the before/after hooks: only Edit/Write calls that carry a
// file path are interesting.
const editTargetOf = (tool: string, input: unknown): EditTarget | null => {
  const toolName = (tool || "").toLowerCase()
  if (toolName !== "edit" && toolName !== "write") return null

  const args = asRecord(input)
  const filePath = filePathOf(input)
  if (!args || !filePath) return null

  return { tool: toolName, args, filePath, content: contentOf(toolName, args) }
}

const parseHookResponse = (output: string): HookResponse | null => {
  const trimmed = output.trim()
  if (!trimmed) return null

  const firstBrace = trimmed.indexOf("{")
  const lastBrace = trimmed.lastIndexOf("}")
  const embedded =
    firstBrace !== -1 && lastBrace > firstBrace
      ? trimmed.slice(firstBrace, lastBrace + 1)
      : ""

  const candidates = [trimmed, embedded, ...trimmed.split("\n").reverse()]
  for (const candidate of candidates) {
    const text = candidate.trim()
    if (!text.startsWith("{")) continue
    try {
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === "object") return parsed as HookResponse
    } catch {
      // try the next candidate
    }
  }
  return null
}

// Run a brepl hook with JSON on stdin. No shell: content is never re-parsed
// and paths containing spaces are safe.
const runHook = (
  directory: string,
  command: HookCommand,
  input: Record<string, unknown>,
): Promise<HookResponse | null> => {
  const payload = input.tool_name
    ? { ...input, tool_name: capitalize(String(input.tool_name)) }
    : input
  const argv = [...BREPL_EXTRA_ARGS, "hooks", command]
  const json = JSON.stringify(payload)

  log(directory, `[runHook] Executing ${BREPL_PATH} ${argv.join(" ")}`, {
    input,
    cwd: directory,
  })

  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: HookResponse | null, meta?: Record<string, unknown>) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (meta) log(directory, "[runHook] Finished", meta)
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(BREPL_PATH, argv, {
        cwd: directory,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
      })
    } catch (e) {
      finish(null, { error: (e as Error).message })
      return
    }

    timer = setTimeout(() => {
      child.kill("SIGKILL")
      finish(null, { error: `timed out after ${HOOK_TIMEOUT_MS}ms` })
    }, HOOK_TIMEOUT_MS)

    if (!child.stdout || !child.stderr || !child.stdin) {
      finish(null, { error: "failed to open child process pipes" })
      return
    }

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")

    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_HOOK_OUTPUT) {
        child.kill("SIGKILL")
        finish(null, { error: "stdout exceeded the output limit" })
      }
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
      if (stderr.length > MAX_HOOK_OUTPUT) {
        child.kill("SIGKILL")
        finish(null, { error: "stderr exceeded the output limit" })
      }
    })

    child.on("error", (error) => finish(null, { error: error.message }))
    child.on("close", (code) => {
      const result = parseHookResponse(stdout) ?? parseHookResponse(stderr)
      finish(result, {
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      })
    })

    // brepl may exit before reading stdin; that is not an error.
    child.stdin.on("error", () => {})
    child.stdin.end(json)
  })
}

// Pre-edit: validate the resulting file and apply brepl's bracket fix.
const validateBefore = async (
  directory: string,
  tool: string,
  input: unknown,
  sessionId?: string | null,
) => {
  const target = editTargetOf(tool, input)
  if (!target) return

  const { args, filePath, content } = target
  if (!content) return
  if (!isClojureFile(filePath, content)) {
    log(directory, "tool.execute.before: skipping non-Clojure file", { filePath })
    return
  }

  log(directory, "tool.execute.before: validating", {
    tool,
    filePath,
    hasSessionId: Boolean(sessionId),
  })

  // session_id makes brepl snapshot files before the edit, which is what
  // lets the post-edit hook detect and evaluate the change.
  const result = await runHook(directory, "validate", {
    tool_name: tool,
    tool_input: toolInputOf(target.tool, args, filePath),
    session_id: sessionId ?? undefined,
  })

  const output = result?.hookSpecificOutput
  if (output?.permissionDecision === "deny") {
    const reason = output.permissionDecisionReason?.trim()
    throw new Error(reason ? `brepl: ${reason}` : `Syntax error in ${filePath}`)
  }

  const updated = output?.updatedInput
  if (!updated) return

  if (target.tool === "write") {
    if (typeof updated.content === "string" && updated.content !== args.content) {
      args.content = updated.content
      log(directory, "tool.execute.before: auto-fixed Write", { filePath })
    }
    return
  }

  const fixed =
    stringValue(updated.new_string) ?? stringValue(updated.newString)
  if (fixed === undefined) return

  // Preserve the key style the tool already used.
  const key = "newString" in args ? "newString" : "new_string" in args ? "new_string" : "newString"
  if (args[key] !== fixed) {
    args[key] = fixed
    log(directory, "tool.execute.before: auto-fixed Edit", { filePath })
  }
}

// Post-edit: evaluate changed files in the running nREPL. Returns brepl's
// human-readable report so the caller can surface it to the model.
const evaluateAfter = async (
  directory: string,
  tool: string,
  input: unknown,
  sessionId?: string | null,
): Promise<string | null> => {
  const target = editTargetOf(tool, input)
  if (!target) return null

  const { filePath, content } = target
  if (!isClojureFile(filePath, content)) {
    log(directory, "tool.execute.after: skipping non-Clojure file", { filePath })
    return null
  }

  if (!sessionId) {
    log(directory, "tool.execute.after: skipping eval without a session id", {
      filePath,
    })
    return null
  }

  log(directory, "tool.execute.after: evaluating", { tool, filePath, sessionId })
  const result = await runHook(directory, "eval", {
    tool_name: tool,
    tool_input: { file_path: filePath },
    session_id: sessionId,
  })

  const message = result?.hookSpecificOutput?.permissionDecisionReason?.trim()
  log(directory, "tool.execute.after: evaluation result", { message: message ?? null })
  return message || null
}

// Session cleanup: remove brepl's per-session backups and tracker state.
const sessionEnd = async (directory: string, sessionId?: string | null) => {
  if (!sessionId) return
  log(directory, "session.deleted: cleaning up", { sessionId })
  await runHook(directory, "session-end", { session_id: sessionId })
}

const appendMessage = (content: ToolResultContent | undefined, message: string): ToolResultContent => {
  const suffix = `[brepl] ${message}`
  if (typeof content === "string") return content ? `${content}\n\n${suffix}` : suffix
  if (Array.isArray(content)) return [...content, { type: "text", text: suffix }]
  return suffix
}

const definition: Plugin.Plugin = {
  id: "brepl",
  async setup(ctx: Plugin.Context) {
    const directory = ctx.location.directory
    log(directory, "[BreplPlugin] Plugin initialized")

    await ctx.tool.hook("execute.before", (event) =>
      validateBefore(directory, event.tool, event.input, event.sessionID),
    )

    await ctx.tool.hook("execute.after", async (event) => {
      if (event.status !== "completed") return

      const message = await evaluateAfter(
        directory,
        event.tool,
        event.input,
        event.sessionID,
      )
      if (!message) return

      event.result = {
        ...event.result,
        content: appendMessage(event.result.content, message),
        metadata: { ...(event.result.metadata ?? {}), brepl: message },
      }
      log(directory, "tool.execute.after: reported to model", { message })
    })

    // V2 session cleanup is an event, not a hook.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.deleted"],
          signal: controller.signal,
        })) {
          if (event.type === "session.deleted") {
            await sessionEnd(directory, event.data.sessionID)
          }
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          log(directory, "[event.subscribe] Error", { message: (e as Error).message })
        }
      }
    })()

    return () => controller.abort()
  },
}

// V1 adapter (OpenCode 1.18.29+). V1 calls `server()`, V2 ignores it.
type V1Input = { directory?: string }
type V1ToolInput = { tool?: string; sessionID?: string }
type V1ToolBeforeOutput = { args?: unknown }
type V1ToolAfterInput = V1ToolInput & { args?: unknown }
type V1ToolAfterOutput = {
  title?: string
  output?: string
  metadata?: Record<string, unknown>
}
type V1EventInput = {
  event?: { type?: string; properties?: { info?: { id?: string } } }
}

const v1 = {
  async server(input?: V1Input) {
    const directory = input?.directory || process.cwd()
    log(directory, "[BreplPlugin] Plugin initialized")

    return {
      // V1 exposes session lifecycle through the generic event hook.
      event: async ({ event }: V1EventInput) => {
        if (event?.type === "session.deleted") {
          await sessionEnd(directory, event.properties?.info?.id)
        }
      },
      "tool.execute.before": async (
        toolInput: V1ToolInput,
        output?: V1ToolBeforeOutput,
      ) => {
        await validateBefore(
          directory,
          toolInput?.tool ?? "",
          output?.args,
          toolInput?.sessionID,
        )
      },
      "tool.execute.after": async (
        toolInput: V1ToolAfterInput,
        output?: V1ToolAfterOutput,
      ) => {
        // V1 puts tool args on the input object, not on the output object.
        const message = await evaluateAfter(
          directory,
          toolInput?.tool ?? "",
          toolInput?.args,
          toolInput?.sessionID,
        )
        if (!message || !output) return

        const suffix = `[brepl] ${message}`
        output.output = output.output ? `${output.output}\n\n${suffix}` : suffix
        output.metadata = { ...(output.metadata ?? {}), brepl: message }
        log(directory, "tool.execute.after: reported to model", { message })
      },
    }
  },
}

export default { ...definition, ...v1 }
