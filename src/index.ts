/**
 * Host half of the plugin: the handoff gate of every Session, and the two transports its Client
 * calls. The Client talks to the Host over the Host's own channels only.
 */
import { HandoffCoordinator } from './session.js'
import { CleanupCoordinator } from './cleanup.js'
import { DEFAULT_WORKTREE_SETTINGS, SettingsStore, parseSettingsPatch } from './config.js'
import type { ResolvedSettings, WorkspaceSettingsChanges } from './config.js'
import { SpaceCoordinator } from './space.js'
import { HandoffFailure } from './remote.js'
import type { SettingsFile, WorktreeSettingKey } from './types.js'
import { registerWorktreeTools } from './tools.js'

const ROUTE = '/dsh-remote-worktree/handoff'
const SETTINGS_ROUTE = '/dsh-remote-worktree/settings'
const CLEANUP_ROUTE = '/dsh-remote-worktree/cleanup'
const SPACE_ROUTE = '/dsh-remote-worktree/space'
const MAX_BODY_BYTES = 64 * 1024
const ACTIONS = [
  'state',
  'arm',
  'disarm',
  'retry',
  'cancel',
  'cleanup',
  'cleanup-local',
  'restore',
  'dismiss',
  'keep',
  'unkeep',
  'enforce-quota',
]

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
  space: SpaceCoordinator,
  request: Request,
): Promise<Answer> {
  let action = ''
  let sessionId = ''
  let name = ''
  let requestedWorkspaceId: unknown = undefined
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
    requestedWorkspaceId = body.workspaceId
  } else {
    return failure(405, 'METHOD_NOT_ALLOWED', 'Read the state with GET, or send an action with POST.')
  }
  if (!ACTIONS.includes(action)) return failure(400, 'UNKNOWN_ACTION', `Unknown action "${action}".`)
  if (action === 'enforce-quota') {
    let workspaceId: string | null = null
    if (requestedWorkspaceId !== undefined && requestedWorkspaceId !== null && requestedWorkspaceId !== '') {
      if (typeof requestedWorkspaceId !== 'string') {
        return failure(400, 'SETTINGS_INVALID', 'The workspace identity is not usable for workspace settings.')
      }
      workspaceId = requestedWorkspaceId
    }
    try {
      const result = await space.enforceQuota(workspaceId)
      return { status: 200, body: { ok: true, result } }
    } catch (error) {
      return spaceFailure(error, 'SPACE_ENFORCE_FAILED')
    }
  }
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
    const record = cleanup.get(sessionId) ?? null
    if (dismissed) return { status: 200, body: { ok: true, state, cleanup: record } }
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
  if (action === 'cleanup-local') {
    let record: Awaited<ReturnType<CleanupCoordinator['cleanupLocalMirror']>>
    try {
      record = await cleanup.cleanupLocalMirror(sessionId)
    } catch (error) {
      const state = coordinator.state(sessionId)
      return {
        status: 200,
        body: {
          ok: false,
          code: error instanceof HandoffFailure ? error.code : 'CLEANUP_LOCAL_FAILED',
          error: error instanceof Error && error.message.length > 0
            ? error.message
            : 'The local mirror could not be cleaned up.',
          state,
          cleanup: cleanup.get(sessionId) ?? null,
        },
      }
    }
    const state = coordinator.state(sessionId)
    const localState = (record as { localState?: unknown }).localState
    if (localState === 'removed') {
      return { status: 200, body: { ok: true, state, cleanup: record } }
    }
    return {
      status: 200,
      body: {
        ok: false,
        code: record.reason?.code ?? 'CLEANUP_LOCAL_FAILED',
        error: record.reason?.message ?? 'The local mirror was left in place.',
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
      error.code === 'SETTINGS_INVALID'
        ? 400
        : error.code === 'SETTINGS_CONFLICT'
          ? 409
          : error.code === 'SETTINGS_UNAVAILABLE'
            ? 503
            : 500
    return failure(status, error.code, error.message)
  }
  return failure(500, 'SETTINGS_REQUEST_FAILED', 'The worktree settings request failed.')
}

/** Map a space domain failure to its answer without changing cleanup state beyond the request. */
function spaceFailure(error: unknown, fallbackCode: string): Answer {
  if (error instanceof HandoffFailure) {
    const status =
      error.code === 'SETTINGS_INVALID' ? 400 : error.code === 'SETTINGS_UNAVAILABLE' ? 503 : 500
    return failure(status, error.code, error.message)
  }
  return failure(500, fallbackCode, 'The worktree space request failed.')
}

/** Start a best-effort local mirror quota pass without blocking or surfacing errors. */
function runLocalMirrorQuotaEnforcement(space: SpaceCoordinator, scope: string | null): void {
  try {
    const outcome = space.enforceLocalMirrorQuota(scope)
    if (outcome && typeof (outcome as any).then === 'function') {
      void Promise.resolve(outcome).catch(() => undefined)
    }
  } catch {
    /* local mirror quota enforcement is best effort and never blocks the caller */
  }
}

const SETTINGS_FIELDS = ['scope', 'workspaceId', 'patch', 'clear', 'expectedRevision']

function settingsMutationOptions(body: Record<string, unknown>): { expectedRevision?: number } | undefined {
  if (!Object.prototype.hasOwnProperty.call(body, 'expectedRevision') || body.expectedRevision === undefined) {
    return undefined
  }
  // SettingsStore validates the revision and reports SETTINGS_INVALID or SETTINGS_CONFLICT.
  return { expectedRevision: body.expectedRevision as number }
}

/** Accept a non-empty list of distinct clearable workspace setting field names. */
function parseClearFields(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null
  const fields: string[] = []
  for (const field of value) {
    if (typeof field !== 'string' || !Object.prototype.hasOwnProperty.call(DEFAULT_WORKTREE_SETTINGS, field)) {
      return null
    }
    if (!fields.includes(field)) fields.push(field)
  }
  return fields
}

/** List workspaces for the settings picker; an unavailable registry degrades to an empty list. */
function workspaceChoices(ctx: any): { workspaces: Array<{ id: string; name: string }>; available: boolean } {
  let registry: any
  try {
    registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined
  } catch {
    registry = undefined
  }
  if (!registry || typeof registry.list !== 'function') return { workspaces: [], available: false }
  let raw: unknown
  try {
    raw = registry.list()
  } catch {
    return { workspaces: [], available: false }
  }
  if (!Array.isArray(raw)) return { workspaces: [], available: false }
  const workspaces: Array<{ id: string; name: string }> = []
  for (const item of raw) {
    const id = typeof item?.id === 'string' ? item.id : ''
    if (id.length === 0) continue
    const label =
      typeof item?.title === 'string' && item.title.length > 0
        ? item.title
        : typeof item?.name === 'string' && item.name.length > 0
          ? item.name
          : id
    workspaces.push({ id, name: label })
  }
  return { workspaces, available: true }
}

function settingsPayload(ctx: any, file: SettingsFile, resolved?: ResolvedSettings): Record<string, unknown> {
  const choices = workspaceChoices(ctx)
  return {
    ok: true,
    file,
    workspaces: choices.workspaces,
    workspacesAvailable: choices.available,
    defaults: DEFAULT_WORKTREE_SETTINGS,
    ...(resolved !== undefined ? { resolved } : {}),
  }
}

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

async function answerSpace(space: SpaceCoordinator, request: Request): Promise<Answer> {
  if (request.method !== 'GET') {
    return failure(405, 'METHOD_NOT_ALLOWED', 'Read the space snapshot with GET.')
  }
  let workspaceId: string | null = null
  const queried = new URL(request.url || '/', 'http://localhost').searchParams.get('workspaceId')
  if (queried !== null && queried.length > 0) workspaceId = queried
  try {
    const snapshot = await space.snapshot(workspaceId)
    return { status: 200, body: { ok: true, snapshot } }
  } catch (error) {
    return spaceFailure(error, 'SPACE_SNAPSHOT_FAILED')
  }
}

async function answerSettings(
  settings: SettingsStore,
  ctx: any,
  space: SpaceCoordinator,
  request: Request,
): Promise<Answer> {
  if (request.method === 'GET') {
    let workspaceId: string | null = null
    const queried = new URL(request.url || '/', 'http://localhost').searchParams.get('workspaceId')
    if (queried !== null && queried.length > 0) workspaceId = queried
    try {
      const file = await settings.read()
      const resolved = workspaceId !== null ? await settings.resolve(workspaceId) : undefined
      return { status: 200, body: settingsPayload(ctx, file, resolved) }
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
  const hasPatch = Object.prototype.hasOwnProperty.call(body, 'patch')
  const hasClear = Object.prototype.hasOwnProperty.call(body, 'clear') && body.clear !== undefined
  if (!hasPatch && !hasClear) {
    return failure(400, 'SETTINGS_INVALID', 'The settings patch is required.')
  }
  let clearFields: string[] | null = null
  if (hasClear) {
    if (!Array.isArray(body.clear) || body.clear.length === 0) {
      return failure(400, 'SETTINGS_INVALID', 'At least one workspace setting field is required.')
    }
    clearFields = parseClearFields(body.clear)
    if (clearFields === null) {
      return failure(400, 'SETTINGS_INVALID', 'The workspace settings clear request contains an unsupported field.')
    }
  }
  const parsedPatch = hasPatch ? parseSettingsPatch(body.patch) : {}
  if (parsedPatch === null) {
    return failure(400, 'SETTINGS_INVALID', 'The settings update contains unsupported or invalid fields.')
  }
  const options = settingsMutationOptions(body)
  if (scope === 'global') {
    if (hasClear) {
      return failure(400, 'SETTINGS_INVALID', 'Workspace setting fields can only be cleared from a workspace scope.')
    }
    if (body.workspaceId !== undefined && body.workspaceId !== null && body.workspaceId !== '') {
      return failure(400, 'SETTINGS_INVALID', 'A workspace identity is only accepted for workspace scope.')
    }
    try {
      const file = await settings.updateGlobal(body.patch as any, options)
      const resolved = await settings.resolve(null)
      if (hasPatch && parsedPatch !== null && Object.prototype.hasOwnProperty.call(parsedPatch, 'localMirrorQuotaGiB')) {
        runLocalMirrorQuotaEnforcement(space, null)
      }
      return { status: 200, body: settingsPayload(ctx, file, resolved) }
    } catch (error) {
      return settingsFailure(error)
    }
  }
  const workspaceId = body.workspaceId
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    return failure(400, 'SETTINGS_INVALID', 'A workspace identity is required to save workspace settings.')
  }
  try {
    const changes: WorkspaceSettingsChanges = {
      ...(hasPatch && parsedPatch !== null ? { patch: parsedPatch } : {}),
      ...(hasClear && clearFields !== null ? { clear: clearFields as WorktreeSettingKey[] } : {}),
    }
    const touchesLocalQuota =
      (hasPatch && parsedPatch !== null && Object.prototype.hasOwnProperty.call(parsedPatch, 'localMirrorQuotaGiB')) ||
      (hasClear && clearFields !== null && clearFields.includes('localMirrorQuotaGiB'))
    const file = await settings.applyWorkspaceChanges(workspaceId, changes, options)
    const resolved = await settings.resolve(workspaceId)
    if (touchesLocalQuota) runLocalMirrorQuotaEnforcement(space, workspaceId)
    return { status: 200, body: settingsPayload(ctx, file, resolved) }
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
  let coordinatorRef: HandoffCoordinator | null = null
  const cleanup = new CleanupCoordinator({
    ctx,
    lifetime: lifetime.signal,
    settings,
    handoff: { get: (sessionId) => coordinatorRef?.get(sessionId) },
  })
  const coordinator = new HandoffCoordinator({ ctx, lifetime: lifetime.signal, settings, cleanup })
  coordinatorRef = coordinator
  const space = new SpaceCoordinator({ ctx, settings, cleanup, lifetime: lifetime.signal })
  cleanup.setQuotaEnforcer((workspaceId) => space.enforceQuota(workspaceId))
  cleanup.setLocalMirrorQuotaEnforcer((scope) => space.enforceLocalMirrorQuota(scope))
  void cleanup.ready
    .then(() => cleanup.list())
    .then((records) => {
      const scopes = new Set<string | null>([null])
      for (const record of records) {
        const scope = typeof record.sourceWorkspaceId === 'string' ? record.sourceWorkspaceId.trim() : ''
        if (scope.length > 0) scopes.add(scope)
      }
      for (const scope of scopes) runLocalMirrorQuotaEnforcement(space, scope)
    })
    .catch(() => undefined)
  ctx.effect(() => () => lifetime.abort(), 'remote-worktree: stop holds')
  ctx.on('agent/inbox/inserted', (payload: any) => {
    coordinator.capture(payload?.agent, payload?.message)
  })

  const routes: ReadonlyArray<readonly [string, RequestAnswer, readonly string[]]> = [
    [ROUTE, (request) => answer(coordinator, cleanup, space, request), ['GET', 'POST']],
    [SETTINGS_ROUTE, (request) => answerSettings(settings, ctx, space, request), ['GET', 'POST']],
    [CLEANUP_ROUTE, (request) => answerCleanup(cleanup, request), ['GET']],
    [SPACE_ROUTE, (request) => answerSpace(space, request), ['GET']],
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
