/**
 * Host half of the plugin: the handoff gate of every Session, and the two transports its Client
 * calls. The Client talks to the Host over the Host's own channels only.
 */
import { HandoffCoordinator } from './session.js'
import { CleanupCoordinator } from './cleanup.js'
import { SettingsStore } from './config.js'
import { HandoffFailure } from './remote.js'
import { registerWorktreeTools } from './tools.js'

const ROUTE = '/dsh-remote-worktree/handoff'
const SETTINGS_ROUTE = '/dsh-remote-worktree/settings'
const CLEANUP_ROUTE = '/dsh-remote-worktree/cleanup'
const MAX_BODY_BYTES = 64 * 1024
const ACTIONS = ['state', 'arm', 'disarm', 'retry', 'cancel', 'cleanup', 'restore', 'dismiss', 'keep', 'unkeep']

interface Answer {
  readonly status: number
  readonly body: Record<string, unknown>
}

interface Request {
  readonly method: string
  readonly url: string
  readonly rawBody: string
}

class BodyTooLarge extends Error {}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function failure(status: number, code: string, message: string): Answer {
  return { status, body: { ok: false, code, error: message } }
}

const BODY_TOO_LARGE: Answer = {
  status: 413,
  body: { ok: false, code: 'BODY_TOO_LARGE', error: 'The request body is too large.' },
}


/** Answer one request; a domain outcome is an answer with `ok: false`, never a transport error. */
async function answer(
  coordinator: HandoffCoordinator,
  cleanup: CleanupCoordinator,
  request: Request,
): Promise<Answer> {
  let action = ''
  let sessionId = ''
  let name = ''
  if (request.method === 'GET') {
    action = 'state'
    sessionId = String(new URL(request.url || '/', 'http://localhost').searchParams.get('sessionId') ?? '').trim()
  } else if (request.method === 'POST') {
    let parsed: unknown
    try {
      parsed = JSON.parse(request.rawBody || '{}')
    } catch {
      return failure(400, 'BAD_REQUEST', 'The request body is not JSON.')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return failure(400, 'BAD_REQUEST', 'The request body must be a JSON object.')
    }
    const body = parsed as Record<string, unknown>
    action = String(body.action ?? '').trim()
    sessionId = String(body.sessionId ?? '').trim()
    name = String(body.name ?? '')
  } else {
    return failure(405, 'METHOD_NOT_ALLOWED', 'Read the state with GET, or send an action with POST.')
  }
  if (!ACTIONS.includes(action)) return failure(400, 'UNKNOWN_ACTION', `Unknown action "${action}".`)
  if (!sessionId) return failure(400, 'SESSION_REQUIRED', 'sessionId is required.')
  // A read always answers; the hold's own outcome lives in the state it returns.
  if (action === 'state') {
    await cleanup.ready
    return {
      status: 200,
      body: {
        ok: true,
        state: coordinator.state(sessionId),
        cleanup: cleanup.get(sessionId) ?? null,
        remoteBound: await coordinator.remoteBound(sessionId),
      },
    }
  }
  if (action === 'cleanup') {
    const record = await cleanup.cleanup(sessionId)
    const state = coordinator.state(sessionId)
    if (record.status === 'removed') {
      return { status: 200, body: { ok: true, state, cleanup: record } }
    }
    return {
      status: 200,
      body: {
        ok: false,
        code: record.reason?.code ?? 'CLEANUP_RETAINED',
        error: record.reason?.message ?? 'The worktree was left in place.',
        state,
        cleanup: record,
      },
    }
  }
  if (action === 'dismiss') {
    const dismissed = await cleanup.dismiss(sessionId)
    const state = coordinator.state(sessionId)
    if (dismissed) return { status: 200, body: { ok: true, state, cleanup: null } }
    const record = cleanup.get(sessionId) ?? null
    return {
      status: 200,
      body: {
        ok: false,
        code: record?.reason?.code ?? 'CLEANUP_STATE_UNAVAILABLE',
        error: record?.reason?.message ?? 'The cleanup state could not be changed.',
        state,
        cleanup: record,
      },
    }
  }
  if (action === 'restore') {
    let record: Awaited<ReturnType<CleanupCoordinator['restore']>>
    try {
      record = await cleanup.restore(sessionId)
    } catch (error) {
      const state = coordinator.state(sessionId)
      return {
        status: 200,
        body: {
          ok: false,
          code: error instanceof HandoffFailure ? error.code : 'WORKTREE_RESTORE_FAILED',
          error:
            error instanceof Error && error.message.length > 0
              ? error.message
              : 'The worktree could not be restored; the cleanup record was left unchanged.',
          state,
          cleanup: cleanup.get(sessionId) ?? null,
        },
      }
    }
    const state = coordinator.state(sessionId)
    if (record.status === 'retained') {
      return { status: 200, body: { ok: true, state, cleanup: record } }
    }
    return {
      status: 200,
      body: {
        ok: false,
        code: record.reason?.code ?? 'WORKTREE_RESTORE_FAILED',
        error: record.reason?.message ?? 'The worktree could not be restored; the cleanup record was left unchanged.',
        state,
        cleanup: record,
      },
    }
  }
  if (action === 'keep' || action === 'unkeep') {
    const keep = action === 'keep'
    let record: Awaited<ReturnType<CleanupCoordinator['setKeep']>>
    try {
      record = await cleanup.setKeep(sessionId, keep)
    } catch (error) {
      const state = coordinator.state(sessionId)
      return {
        status: 200,
        body: {
          ok: false,
          code: error instanceof HandoffFailure ? error.code : 'CLEANUP_STATE_UNAVAILABLE',
          error: error instanceof Error ? error.message : 'The keep choice could not be changed.',
          state,
          cleanup: cleanup.get(sessionId) ?? null,
        },
      }
    }
    const state = coordinator.state(sessionId)
    if (keep ? record.keep === true : record.keep === false) {
      return { status: 200, body: { ok: true, state, cleanup: record } }
    }
    return {
      status: 200,
      body: {
        ok: false,
        code: record.reason?.code ?? (keep ? 'CLEANUP_KEPT' : 'CLEANUP_KEEP_NOT_CLEARED'),
        error: record.reason?.message ?? 'The keep choice could not be changed.',
        state,
        cleanup: record,
      },
    }
  }
  const { state, refused } = coordinator.act(sessionId, action, name)
  return {
    status: 200,
    body: refused
      ? {
          ok: false,
          code: state.error?.code ?? 'REFUSED',
          error: state.error?.message ?? 'The action was refused.',
          state,
        }
      : { ok: true, state },
  }
}

/** Map a settings domain failure to its answer without touching the stored settings. */
function settingsFailure(error: unknown): Answer {
  if (error instanceof HandoffFailure) {
    const status =
      error.code === 'SETTINGS_INVALID' ? 400 : error.code === 'SETTINGS_UNAVAILABLE' ? 503 : 500
    return failure(status, error.code, error.message)
  }
  return failure(500, 'SETTINGS_REQUEST_FAILED', 'The worktree settings request failed.')
}

const SETTINGS_FIELDS = ['scope', 'workspaceId', 'patch']

/** Read persisted cleanup records; GET only, and no state is changed. */
async function answerCleanup(cleanup: CleanupCoordinator, request: Request): Promise<Answer> {
  if (request.method !== 'GET') {
    return failure(405, 'METHOD_NOT_ALLOWED', 'Read the cleanup records with GET.')
  }
  try {
    const records = await cleanup.list()
    return { status: 200, body: { ok: true, records } }
  } catch {
    return failure(500, 'CLEANUP_LIST_FAILED', 'The cleanup records could not be read.')
  }
}

async function answerSettings(settings: SettingsStore, request: Request): Promise<Answer> {
  if (request.method === 'GET') {
    let workspaceId: string | null = null
    const queried = new URL(request.url || '/', 'http://localhost').searchParams.get('workspaceId')
    if (queried !== null && queried.length > 0) workspaceId = queried
    try {
      const file = await settings.read()
      const resolved = await settings.resolve(workspaceId)
      return { status: 200, body: { ok: true, settings: file, resolved } }
    } catch (error) {
      return settingsFailure(error)
    }
  }
  if (request.method !== 'POST') {
    return failure(405, 'METHOD_NOT_ALLOWED', 'Read the worktree settings with GET, or update them with POST.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(request.rawBody || '{}')
  } catch {
    return failure(400, 'BAD_REQUEST', 'The request body is not JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failure(400, 'BAD_REQUEST', 'The request body must be a JSON object.')
  }
  const body = parsed as Record<string, unknown>
  for (const key of Object.keys(body)) {
    if (!SETTINGS_FIELDS.includes(key)) {
      return failure(400, 'SETTINGS_INVALID', `Unknown settings request field "${key}".`)
    }
  }
  const scope = body.scope
  if (scope !== 'global' && scope !== 'workspace') {
    return failure(400, 'SETTINGS_INVALID', 'The settings scope must be "global" or "workspace".')
  }
  if (!Object.prototype.hasOwnProperty.call(body, 'patch')) {
    return failure(400, 'SETTINGS_INVALID', 'The settings patch is required.')
  }
  if (scope === 'global') {
    if (body.workspaceId !== undefined && body.workspaceId !== null && body.workspaceId !== '') {
      return failure(400, 'SETTINGS_INVALID', 'A workspace identity is only accepted for workspace scope.')
    }
    try {
      const file = await settings.updateGlobal(body.patch as any)
      const resolved = await settings.resolve(null)
      return { status: 200, body: { ok: true, settings: file, resolved } }
    } catch (error) {
      return settingsFailure(error)
    }
  }
  const workspaceId = body.workspaceId
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    return failure(400, 'SETTINGS_INVALID', 'A workspace identity is required to save workspace settings.')
  }
  try {
    const file = await settings.updateWorkspace(workspaceId, body.patch as any)
    const resolved = await settings.resolve(workspaceId)
    return { status: 200, body: { ok: true, settings: file, resolved } }
  } catch (error) {
    return settingsFailure(error)
  }
}

function decodeChunks(chunks: readonly Uint8Array[]): string {
  const decoder = new TextDecoder()
  let text = ''
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true })
  return text + decoder.decode()
}

function chunkBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk
  return new TextEncoder().encode(typeof chunk === 'string' ? chunk : String(chunk ?? ''))
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

/** Read a Node request body, enforcing the cap on UTF-8 bytes rather than UTF-16 units. */
function readBody(req: any): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk: unknown) => {
      if (settled) return
      const bytes = chunkBytes(chunk)
      size += bytes.byteLength
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0
        req.resume?.()
        fail(new BodyTooLarge('request body too large'))
        return
      }
      chunks.push(bytes)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(decodeChunks(chunks))
    })
    req.on('error', (error: Error) => fail(error))
    req.on('aborted', () => fail(new Error('request aborted')))
  })
}

/**
 * Read a Connection Fetch request body under the same cap. The carrier may expose a byte stream
 * only, so the chunks are decoded here instead of trusting `text()` to exist.
 */
async function readFetchBody(request: any): Promise<string> {
  const signal = request?.signal
  signal?.throwIfAborted?.()
  const reader = request?.body?.getReader?.()
  if (!reader) return readFallbackFetchBody(request, signal)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal?.throwIfAborted?.()
      const { done, value } = await reader.read()
      if (done) break
      const chunk: Uint8Array = value instanceof Uint8Array ? value : new Uint8Array(value)
      size += chunk.byteLength
      if (size > MAX_BODY_BYTES) {
        await reader.cancel()
        throw new BodyTooLarge('request body too large')
      }
      chunks.push(chunk)
    }
  } finally {
    reader.releaseLock?.()
  }
  return decodeChunks(chunks)
}

/** Bounded body read when the carrier exposes no stream reader. */
async function readFallbackFetchBody(request: any, signal: any): Promise<string> {
  const body = request?.body
  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const raw of body) {
      signal?.throwIfAborted?.()
      const bytes = chunkBytes(raw)
      size += bytes.byteLength
      if (size > MAX_BODY_BYTES) throw new BodyTooLarge('request body too large')
      chunks.push(bytes)
    }
    return decodeChunks(chunks)
  }
  if (typeof request?.text === 'function') {
    const declared = request?.headers?.get?.('content-length')
    if (typeof declared === 'string' && Number(declared) > MAX_BODY_BYTES) {
      throw new BodyTooLarge('request body too large')
    }
    const text = String(await request.text())
    if (utf8ByteLength(text) > MAX_BODY_BYTES) throw new BodyTooLarge('request body too large')
    return text
  }
  return ''
}

type RequestAnswer = (request: Request) => Promise<Answer>

async function serveWebRequest(answerRequest: RequestAnswer, req: any, res: any): Promise<void> {
  let rawBody = ''
  if (req.method === 'POST') {
    try {
      rawBody = await readBody(req)
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        res.statusCode = BODY_TOO_LARGE.status
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(BODY_TOO_LARGE.body))
        return
      }
      throw error
    }
  }
  const out = await answerRequest({
    method: String(req.method ?? 'GET'),
    url: String(req.url ?? '/'),
    rawBody,
  })
  res.statusCode = out.status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(out.body))
}

async function serveFetchRequest(answerRequest: RequestAnswer, request: any): Promise<Response> {
  // Host Connection's shared /api Fetch boundary admits the request first: for exact routes
  // it allows only an owner peer and answers other peers with 403, so this handler does not
  // repeat Connection admission.
  let rawBody = ''
  if (request.method === 'POST') {
    try {
      rawBody = await readFetchBody(request)
    } catch (error) {
      if (error instanceof BodyTooLarge) return jsonResponse(BODY_TOO_LARGE.body, BODY_TOO_LARGE.status)
      throw error
    }
  }
  const out = await answerRequest({
    method: String(request.method ?? 'GET'),
    url: String(request.url ?? '/'),
    rawBody,
  })
  return jsonResponse(out.body, out.status)
}

export function apply(ctx: any): void {
  const lifetime = new AbortController()
  const settings = new SettingsStore({ ctx })
  const coordinator = new HandoffCoordinator({ ctx, lifetime: lifetime.signal, settings })
  const cleanup = new CleanupCoordinator({ ctx, lifetime: lifetime.signal, settings, handoff: coordinator })
  ctx.effect(() => () => lifetime.abort(), 'remote-worktree: stop holds')
  ctx.on('agent/inbox/inserted', (payload: any) => {
    coordinator.capture(payload?.agent, payload?.message)
  })

  const routes: ReadonlyArray<readonly [string, RequestAnswer, readonly string[]]> = [
    [ROUTE, (request) => answer(coordinator, cleanup, request), ['GET', 'POST']],
    [SETTINGS_ROUTE, (request) => answerSettings(settings, request), ['GET', 'POST']],
    [CLEANUP_ROUTE, (request) => answerCleanup(cleanup, request), ['GET']],
  ]

  ctx.inject(['webServer'], (inner: any) => {
    const webServer = inner.get('webServer')
    const disposers: Array<() => void> = []
    for (const [path, answerRequest] of routes) {
      const dispose = webServer.register({
        kind: 'exact',
        path,
        // Host WebServer admits these routes before dispatch; the handler does not repeat admission.
        auth: 'required',
        handler: async (req: any, res: any) => {
          await serveWebRequest(answerRequest, req, res)
        },
      })
      disposers.push(dispose)
    }
    inner.effect(
      () => () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* a duplicate disposal must not break plugin unload */
          }
        }
      },
      'remote-worktree: web routes',
    )
  })

  ctx.inject(['connection'], (inner: any) => {
    const connection = inner.get('connection')
    if (typeof connection?.fetch?.register !== 'function') return
    const disposers: Array<() => unknown> = []
    for (const [path, answerRequest, methods] of routes) {
      const dispose = connection.fetch.register({
        path: `/api${path}`,
        methods,
        requestBody: 'buffered',
        fetch: async (request: any) => serveFetchRequest(answerRequest, request),
      })
      disposers.push(dispose)
    }
    inner.effect(
      () => () =>
        Promise.resolve().then(() => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              /* a duplicate disposal must not break plugin unload */
            }
          }
        }),
      'remote-worktree: fetch routes',
    )
  })

  ctx.inject(['tools'], (inner: any) => {
    try {
      const service = inner.get('tools')
      if (typeof service?.register !== 'function') return
      const dispose = registerWorktreeTools(service, { ctx, cleanup })
      inner.effect(() => () => dispose(), 'remote-worktree: agent tools')
    } catch {
      /* The Host tool service is optional; its failure must not affect the route or cleanup. */
    }
  })
}
