/**
 * Remote side of a handoff: which remote workspace mirror a Session belongs to, whether that mirror
 * records a usable SSH alias, and the idempotent creation of the worktree on that remote.
 */

import { SSH_ALIAS_PATTERN, parseSettingsPatch } from './config.js'
import type { ExecutionRef, WorktreeStage, WorktreeStageState } from './types.js'

/** The pool's output cap and this module's fail-closed capture check share one limit. */
const MAX_OUTPUT = 200000
export const OK_MARKER = '__RWT_OK__'
export const BRANCH_MARKER = '__RWT_BRANCH__'
export const PATH_MARKER = '__RWT_PATH__'

/** The markers the remote scripts print; each one decides exactly one outcome. */
export const RECORD_MARKERS = {
  top: '__RWT_TOP__',
  physical: '__RWT_PHYS__',
  topFailed: '__RWT_TOP_FAILED__',
  claim: '__RWT_CLAIM__',
  claimEnd: '__RWT_CLAIM_END__',
  createdFile: '__RWT_CREATED_FILE__',
  createdEnd: '__RWT_CREATED_END__',
  flockMissing: '__RWT_FLOCK_MISSING__',
  lockHeld: '__RWT_LOCK_HELD__',
  lockFree: '__RWT_LOCK_FREE__',
  claimed: '__RWT_CLAIMED__',
  claimTaken: '__RWT_CLAIM_TAKEN__',
  claimFailed: '__RWT_CLAIM_FAILED__',
  claimUnreadable: '__RWT_CLAIM_UNREADABLE__',
  createdUnreadable: '__RWT_CREATED_UNREADABLE__',
  claimMismatch: '__RWT_CLAIM_MISMATCH__',
  createdMismatch: '__RWT_CREATED_MISMATCH__',
  reused: '__RWT_REUSED__',
  recovered: '__RWT_RECOVERED__',
  locked: '__RWT_LOCKED__',
  lockFailed: '__RWT_LOCK_FAILED__',
  pathTaken: '__RWT_PATH_TAKEN__',
  branchTaken: '__RWT_BRANCH_TAKEN__',
  addFailed: '__RWT_ADD_FAILED__',
  addUnverified: '__RWT_ADD_UNVERIFIED__',
  submoduleFailed: '__RWT_SUBMODULE_FAILED__',
  submoduleDetail: '__RWT_SUBMODULE_DETAIL__',
  submoduleDetailEnd: '__RWT_SUBMODULE_DETAIL_END__',
  recordFailed: '__RWT_RECORD_FAILED__',
  recoverTreeCount: '__RWT_RECOVER_TREE_COUNT__',
  recoverBranchElsewhere: '__RWT_RECOVER_BRANCH_ELSEWHERE__',
  recoverCommon: '__RWT_RECOVER_COMMON__',
  recoverScanFailed: '__RWT_RECOVER_SCAN_FAILED__',
  scanBegin: '__RWT_SCAN_BEGIN__',
  scanRecord: '__RWT_SCAN_RECORD__',
  scanRecordEnd: '__RWT_SCAN_RECORD_END__',
  scanEnd: '__RWT_SCAN_END__',
  scanDigest: '__RWT_SCAN_DIGEST__',
  scanDigestMissing: '__RWT_SCAN_DIGEST_MISSING__',
  scanUnverifiable: '__RWT_SCAN_UNVERIFIABLE__',
  recordsChanged: '__RWT_RECORDS_CHANGED__',
  created: '__RWT_CREATED__',
  baseBranch: '__RWT_BASE_BRANCH__',
  baseCommit: '__RWT_BASE_COMMIT__',
  baseChanged: '__RWT_BASE_CHANGED__',
  baseFile: '__RWT_BASE_FILE__',
  baseEnd: '__RWT_BASE_END__',
  baseMissing: '__RWT_BASE_MISSING__',
  baseUnreadable: '__RWT_BASE_UNREADABLE__',
  baseUnknown: '__RWT_BASE_UNKNOWN__',
  branchMissing: '__RWT_BRANCH_MISSING__',
  claimMissing: '__RWT_CLAIM_MISSING__',
  createdMissing: '__RWT_CREATED_MISSING__',
  cleanupMode: '__RWT_CLEANUP_MODE__',
  cleanupInUse: '__RWT_CLEANUP_IN_USE__',
  cleanupSubmodule: '__RWT_CLEANUP_SUBMODULE__',
  cleanupDirty: '__RWT_CLEANUP_DIRTY__',
  cleanupStatusFailed: '__RWT_CLEANUP_STATUS_FAILED__',
  cleanupRemoveFailed: '__RWT_CLEANUP_REMOVE_FAILED__',
  removedFile: '__RWT_REMOVED_FILE__',
  removedEnd: '__RWT_REMOVED_END__',
  removedUnreadable: '__RWT_REMOVED_UNREADABLE__',
  removedConflict: '__RWT_REMOVED_CONFLICT__',
  alreadyRemoved: '__RWT_ALREADY_REMOVED__',
  removed: '__RWT_REMOVED__',
  restoreInspect: '__RWT_RESTORE_INSPECT__',
  restorePrepare: '__RWT_RESTORE_PREPARE__',
  restoreVerify: '__RWT_RESTORE_VERIFY__',
  restoreCommit: '__RWT_RESTORE_COMMIT__',
  restoreTombstoneMissing: '__RWT_RESTORE_TOMBSTONE_MISSING__',
  restoreReady: '__RWT_RESTORE_READY__',
  restoreConflict: '__RWT_RESTORE_CONFLICT__',
  restoreUnverified: '__RWT_RESTORE_UNVERIFIED__',
  restoreAddFailed: '__RWT_RESTORE_ADD_FAILED__',
  restoreFailed: '__RWT_RESTORE_FAILED__',
  restoreTombstoneFailed: '__RWT_RESTORE_TOMBSTONE_FAILED__',
  restored: '__RWT_RESTORED__',
} as const

/** The private record lives in the repository's own git directory, never inside a checkout. */
const RECORD_CONTAINER = 'dsh-remote-worktree'
const CLAIM_FILE = 'claim.json'
const CREATED_FILE = 'created.json'
const BASE_FILE = 'base.json'
const REMOVED_FILE = 'removed.json'
const LOCK_FILE = 'lock'
const RECORD_VERSION = 1

/** A display name stays a safe label; it never selects or names a worktree. */
export const WORKTREE_NAME_PATTERN = /^[a-zA-Z0-9][\w.-]{0,94}$/

/** The identity of one Session's worktree: twelve hexadecimal digits. */
export const SHORT_ID_PATTERN = /^[0-9a-f]{12}$/

/** A handoff failure that carries the code the Client shows. */
export class HandoffFailure extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'HandoffFailure'
  }
}

/**
 * Validate one recorded execution snapshot. Kept local to the remote side so the remote module does
 * not import the execution provider selector (which imports ssh, which reads the remote markers).
 */
function normalizeExecutionSnapshot(value: unknown): ExecutionRef | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const hasOwn = (key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)
  for (const key of Object.keys(value)) {
    if (key !== 'provider' && key !== 'sshAlias') return null
  }
  const record = value as Record<string, unknown>
  if (record.provider === 'dsh-remote') {
    if (hasOwn('sshAlias')) return null
    return Object.freeze({ provider: 'dsh-remote' as const })
  }
  if (record.provider === 'ssh') {
    if (!hasOwn('sshAlias') || typeof record.sshAlias !== 'string' || !SSH_ALIAS_PATTERN.test(record.sshAlias)) {
      return null
    }
    return Object.freeze({ provider: 'ssh' as const, sshAlias: record.sshAlias })
  }
  return null
}

/** Validate one execution snapshot or fail closed before anything is changed. */
function assertExecutionSnapshot(value: unknown): ExecutionRef {
  const ref = normalizeExecutionSnapshot(value)
  if (ref === null) {
    throw new HandoffFailure('EXECUTION_REF_INVALID', 'The recorded execution reference is damaged or unsupported.')
  }
  return ref
}

export interface RemoteTarget {
  readonly machineId: string | null
  readonly alias: string
  readonly host: string
  readonly port: number
  readonly username: string
  readonly remotePath: string
  readonly localMirror: string
}

export interface CommandResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}

export interface RemoteRunner {
  run(command: string, signal: AbortSignal): Promise<CommandResult>
  close(): Promise<void>
}

export interface WorktreeResult {
  readonly worktreePath: string
  readonly branch: string
  readonly created: boolean
}

/** The verified baseline and repository of one worktree, reported when the caller asks for it. */
export interface WorktreeBaseline {
  readonly repository: string
  readonly baseBranch: string | null
  readonly baseCommit: string | null
  readonly execution: ExecutionRef | null
}

export interface WorktreeDetails extends WorktreeResult, WorktreeBaseline {}

/** Quote one argument for a POSIX shell. */
export function shq(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/** Bound the Git submodule error kept for the caller; the remote script bounds it again. */
const SUBMODULE_FAILURE_DETAIL_LIMIT = 4000

/**
 * Keep a readable Git submodule failure while removing credentials, URL userinfo, control
 * characters, and marker tokens; long details keep their key fatal lines and stay bounded.
 */
export function sanitizeSubmoduleFailure(input: string): string {
  const text = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\b((?:proxy-)?authorization\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@"']+@/g, '$1')
    .replace(/\b[a-z0-9._-]+:[^/\s@]+@(?=[a-z0-9.-]+:)/gi, '')
    .replace(/\b((?:bearer\s+)[a-z0-9._~+/=-]{8,}|(?:basic\s+)[a-z0-9+/]{8,}={0,2})/gi, (match) =>
      match.replace(/\s+\S+$/, ' [redacted]'),
    )
    .replace(
      /([?&#](?:[a-z0-9_-]*(?:token|password|passwd|secret|credential|signature|authorization|auth|key)[a-z0-9_-]*|sig)=)[^&#\s"'`<>)]*/gi,
      '$1[redacted]',
    )
    .replace(/\b((?:password|passwd|token|secret|api[_-]?key)\s*=\s*)(?!\[redacted\])[^\s&"'`<>)\]]+/gi, '$1[redacted]')
    .replace(/__RWT_[A-Za-z0-9_]*__/g, '[marker]')
  const lines = text.split('\n').map((line) => line.replace(/ +$/g, ''))
  while (lines.length > 0 && lines[0] === '') lines.shift()
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const full = lines.join('\n')
  if (full.length <= SUBMODULE_FAILURE_DETAIL_LIMIT) return full
  const important = lines.filter((line) =>
    /\b(?:fatal|error|aborting|failed to clone|unable to access|could not resolve|permission denied|repository not found)\b/i.test(
      line,
    ),
  )
  const source = important.length > 0 ? important : lines
  const budget = SUBMODULE_FAILURE_DETAIL_LIMIT - 16
  let kept = ''
  for (const line of source) {
    if (line === '') continue
    const candidate = kept === '' ? line : `${kept}\n${line}`
    if (candidate.length > budget) continue
    kept = candidate
  }
  if (kept === '') {
    const first = source.find((line) => line !== '') ?? full
    kept = first.slice(0, budget)
  }
  return `${kept}\n[truncated]`
}

/** Split a submodule failure frame from the markers the outcome decision reads. */
function parseSubmoduleFailure(stdout: string): { text: string; detail: string } {
  const failed = RECORD_MARKERS.submoduleFailed
  const startMarker = RECORD_MARKERS.submoduleDetail
  const endMarker = RECORD_MARKERS.submoduleDetailEnd
  const failedAt = stdout.indexOf(failed)
  if (failedAt < 0) return { text: stdout, detail: '' }
  const startAt = stdout.indexOf(startMarker, failedAt + failed.length)
  if (startAt < 0) return { text: stdout, detail: '' }
  const contentStart = startAt + startMarker.length
  const endAt = stdout.lastIndexOf(endMarker)
  if (endAt < contentStart) {
    return { text: stdout.slice(0, startAt), detail: '' }
  }
  const detail = stdout.slice(contentStart, endAt)
  const text = stdout.slice(0, startAt) + stdout.slice(endAt + endMarker.length)
  return { text, detail: sanitizeSubmoduleFailure(detail) }
}

export function normalizeRemotePath(value: string): string {
  const text = String(value ?? '').replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  return text.length > 1 && text.endsWith('/') ? text.slice(0, -1) : text
}

/**
 * A stable, short name of one Session's worktree. The same Session id always yields the same
 * twelve hexadecimal digits, so a retry of one Session names the same directory and branch. It
 * is a name only: ownership comes from the record in the repository's git directory, never from
 * this value, and it needs no cryptographic strength.
 */
export function shortSessionId(sessionId: string): string {
  const text = `dsh-remote-worktree:${String(sessionId ?? '')}`
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193) >>> 0
    second = Math.imul((second ^ code) + 0x7f4a7c15, 0x85ebca6b) >>> 0
  }
  const hex = (value: number): string => value.toString(16).padStart(8, '0')
  return `${hex(first)}${hex(second).slice(0, 4)}`
}

/** The container path and branch one Session identity owns beside its repository. */
export function worktreeLocation(repoPath: string, shortId: string): { worktreePath: string; branch: string } {
  const repo = normalizeRemotePath(repoPath)
  const cut = repo.lastIndexOf('/')
  const parent = repo.slice(0, cut) || '/'
  const base = repo.slice(cut + 1)
  if (!repo.startsWith('/') || base.length === 0 || base === '.' || base === '..') {
    throw new HandoffFailure('REMOTE_PATH_UNUSABLE', 'The remote repository path is not absolute.')
  }
  return {
    worktreePath: `${parent === '/' ? '' : parent}/.dsh-worktrees/${base}/${shortId}`,
    branch: `dsh/${shortId}`,
  }
}

/** Whether one SSH alias can name a host: non-empty, without blanks or pattern characters. */
export function isUsableAlias(alias: string): boolean {
  const value = String(alias ?? '')
  return value.length > 0 && !/[\s*?!,]/.test(value)
}

/**
 * Whether one directory lies inside another. Case folding follows the Host platform: a Windows
 * path is case-insensitive, a POSIX one is not, and an unknown platform stays case-sensitive so
 * no mirror is bound through a spelling the file system would not accept.
 */
function isUnder(child: string, parent: string, caseInsensitive: boolean): boolean {
  const a = normalizeRemotePath(child)
  const b = normalizeRemotePath(parent)
  const left = caseInsensitive ? a.toLowerCase() : a
  const right = caseInsensitive ? b.toLowerCase() : b
  return left === right || left.startsWith(`${right}/`)
}

/** The number of path segments of one directory, used to prefer the deepest mirror. */
function depthOf(value: string): number {
  return normalizeRemotePath(value)
    .split('/')
    .filter((part) => part.length > 0).length
}

/**
 * The physical spelling of one directory, or null when the file system cannot answer. The Host
 * canonicalizes a Session's working directory, so a mirror that a junction or a symbolic link
 * reaches has two spellings; dsh-remote publishes the spelling it scanned and compares the
 * physical ones in its own resolver.
 */
export function realpathOf(fs: any, value: string): string | null {
  if (!fs || typeof value !== 'string' || value.length === 0) return null
  const native = typeof fs?.realpathSync?.native === 'function' ? fs.realpathSync.native : null
  const plain = typeof fs?.realpathSync === 'function' ? fs.realpathSync : null
  const resolve = native ?? plain
  if (typeof resolve !== 'function') return null
  try {
    const real = resolve(value)
    return typeof real === 'string' && real.length > 0 ? real : null
  } catch {
    return null
  }
}

export interface SourceTargetOptions {
  /** Injected by the tests; the Host reads the real file system. */
  readonly realpath?: (value: string) => string | null
  /** Injected by the tests; the Host reads its own platform. */
  readonly platform?: string | null
}

let fsModule: Promise<any> | null = null

/** A resolver over the Host's file system; it answers null where no file system is reachable. */
async function hostRealpathResolver(): Promise<(value: string) => string | null> {
  if (!fsModule) {
    // The annotation keeps the module unresolved here, so the package checks without node types.
    const specifier: string = 'node:fs'
    fsModule = import(specifier).then(
      (mod: any) => mod ?? null,
      () => null,
    )
  }
  const fs = await fsModule
  return (value: string) => realpathOf(fs, value)
}

let processModule: Promise<string | null> | null = null

/** The Host platform, or null when it cannot be read. */
async function hostPlatform(): Promise<string | null> {
  if (!processModule) {
    // The annotation keeps the module unresolved here, so the package checks without node types.
    const specifier: string = 'node:process'
    processModule = import(specifier).then(
      (mod: any) => {
        const value = mod?.platform ?? mod?.default?.platform
        return typeof value === 'string' ? value : null
      },
      () => null,
    )
  }
  return processModule
}

/**
 * The Host's in-process dshRemote API, read through `ctx.get`. A direct `ctx.dshRemote` read throws
 * in Cordis unless the fiber declares `inject: ['dshRemote']`, and `get` answers `undefined` for a
 * service that is not provided or whose provider is not active.
 */
export function dshRemoteApi(ctx: any): any {
  return serviceOf(ctx, 'dshRemote')
}

/** One Host service, read through `ctx.get`; a context that cannot answer contributes nothing. */
function serviceOf(ctx: any, name: string): any {
  try {
    if (typeof ctx?.get !== 'function') return undefined
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** The one module this plugin borrows from dsh-remote at run time. */
const DECK_BRIDGE = 'dsh-remote/deck-bridge'

/**
 * The files DSH itself resolves a profile package from, in DSH's own order: the running app's
 * install anchor first, then the profile's own package.json. A plugin linked from a workspace
 * directory cannot resolve `dsh-remote` from its own file, because Node walks the real location
 * of the importing module, which is the workspace and not the profile.
 */
export function bridgeAnchors(ctx: any): string[] {
  const anchors: string[] = []
  try {
    for (const source of [serviceOf(ctx, 'profileContext'), serviceOf(ctx, 'loader')?.context]) {
      const manifest =
        typeof source?.dir === 'string' && source.dir.length > 0 ? `${source.dir}/package.json` : null
      for (const anchor of [source?.installAnchor, manifest]) {
        if (typeof anchor === 'string' && anchor.length > 0 && !anchors.includes(anchor)) {
          anchors.push(anchor)
        }
      }
    }
  } catch {
    /* a context that cannot be read contributes no anchor */
  }
  return anchors
}

/**
 * The dsh-remote deck bridge, resolved the way DSH resolves a profile package. The plugin never
 * imports `dsh-remote` from its own location and reads no private module of dsh-remote.
 */
export async function loadDeckBridge(ctx: any): Promise<any> {
  const anchors = bridgeAnchors(ctx)
  if (anchors.length === 0) {
    throw new HandoffFailure(
      'CAPABILITY_MISSING',
      'The Host exposes no profile context to resolve dsh-remote from.',
    )
  }
  // The annotations keep the modules unresolved here, so the package checks without node types.
  const moduleSpecifier: string = 'node:module'
  const urlSpecifier: string = 'node:url'
  const nodeModule: any = await import(moduleSpecifier)
  const nodeUrl: any = await import(urlSpecifier)
  if (typeof nodeModule?.createRequire !== 'function' || typeof nodeUrl?.pathToFileURL !== 'function') {
    throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no module resolution for dsh-remote.')
  }
  let resolved: string | null = null
  for (const anchor of anchors) {
    try {
      resolved = nodeModule.createRequire(anchor).resolve(DECK_BRIDGE)
      break
    } catch {
      /* the next anchor may still resolve it */
    }
  }
  if (resolved === null) {
    throw new HandoffFailure(
      'CAPABILITY_MISSING',
      `dsh-remote/deck-bridge is not resolvable from the profile (${anchors.length} anchor${
        anchors.length === 1 ? '' : 's'
      } tried).`,
    )
  }
  try {
    return await import(nodeUrl.pathToFileURL(resolved).href)
  } catch {
    throw new HandoffFailure('CAPABILITY_MISSING', 'The dsh-remote deck bridge could not be loaded.')
  }
}

/**
 * The remote workspace mirror the source Session runs in, taken from the mirror metadata.
 *
 * `listRemoteProjects` publishes `dir` in the spelling dsh-remote scanned, and drops the physical
 * spelling it keeps for itself, while the Host records a Session's working directory canonically.
 * A mirror behind a junction is therefore spelled two ways. Where both sides resolve on the file
 * system only the physical spellings decide, so a symbolic link that leaves a mirror binds no
 * repository; the written spellings are compared only where one side cannot be resolved. The
 * deepest mirror wins, as dsh-remote's own resolver does, and case folding follows the Host
 * platform. Nothing here reads dsh-remote's private modules.
 */
export async function resolveSourceTarget(
  ctx: any,
  sourceCwd: string,
  options: SourceTargetOptions = {},
): Promise<RemoteTarget> {
  const api = dshRemoteApi(ctx)
  if (typeof api?.listRemoteProjects !== 'function') {
    throw new HandoffFailure('CAPABILITY_MISSING', 'The Host exposes no dshRemote service.')
  }
  const listed = await api.listRemoteProjects()
  const projects = (Array.isArray(listed) ? listed : []).filter(
    (project: any) => typeof project?.dir === 'string' && project.dir.length > 0,
  )
  const resolveReal = options.realpath ?? (await hostRealpathResolver())
  const platform = options.platform !== undefined ? options.platform : await hostPlatform()
  const caseInsensitive = platform === 'win32'
  const childReal = resolveReal(sourceCwd)
  const children = childReal === null || childReal === sourceCwd ? [sourceCwd] : [sourceCwd, childReal]
  const ranked: { project: any; depth: number }[] = []
  for (const project of projects) {
    const parentReal = resolveReal(project.dir)
    let depth = -1
    if (childReal !== null && parentReal !== null) {
      // Both sides resolve: the physical spellings alone decide.
      if (isUnder(childReal, parentReal, caseInsensitive)) depth = depthOf(parentReal)
    } else {
      // One side cannot be resolved: compare the spellings that are known.
      const parents = parentReal === null || parentReal === project.dir ? [project.dir] : [project.dir, parentReal]
      for (const parent of parents) {
        if (children.some((child) => isUnder(child, parent, caseInsensitive))) {
          depth = Math.max(depth, depthOf(parent))
        }
      }
    }
    if (depth >= 0) ranked.push({ project, depth })
  }
  if (ranked.length === 0) {
    const count = projects.length
    throw new HandoffFailure(
      'SOURCE_NOT_BOUND',
      `The source Session's working directory is not inside any remote workspace mirror known to dsh-remote (checked ${count} mirror${count === 1 ? '' : 's'}). Open the Session in a workspace dsh-remote mirrored, then try again.`,
    )
  }
  const deepest = Math.max(...ranked.map((entry) => entry.depth))
  const matches = ranked.filter((entry) => entry.depth === deepest)
  if (matches.length > 1) {
    throw new HandoffFailure(
      'SOURCE_AMBIGUOUS',
      'The source Session matches more than one remote workspace mirror at the same depth.',
    )
  }
  const project = matches[0].project
  const alias = String(project.alias ?? '')
  if (!isUsableAlias(alias)) {
    throw new HandoffFailure('ALIAS_UNUSABLE', 'The remote workspace mirror records no usable SSH alias.')
  }
  const remotePath = normalizeRemotePath(String(project.remotePath ?? ''))
  if (!remotePath.startsWith('/')) {
    throw new HandoffFailure('REMOTE_PATH_UNUSABLE', 'The remote workspace mirror records no absolute remote path.')
  }
  return {
    machineId: project.machineId == null ? null : String(project.machineId),
    alias,
    host: String(project.host ?? ''),
    port: Number(project.port) || 22,
    username: String(project.username ?? ''),
    remotePath,
    localMirror: String(project.dir),
  }
}

function normalizeCommandResult(raw: unknown): CommandResult {
  let stdout: string
  let stderr: string
  let code: number | undefined
  if (typeof raw === 'string') {
    stdout = raw
    stderr = ''
  } else {
    const value = (raw ?? {}) as Record<string, unknown>
    stdout = String(value.stdout ?? value.output ?? value.data ?? '')
    stderr = String(value.stderr ?? value.error ?? '')
    code = typeof value.code === 'number' ? value.code : typeof value.exitCode === 'number' ? value.exitCode : undefined
  }
  // A truncated capture may have lost the tail the caller parses; never report it as a success.
  const truncated = stdout.length > MAX_OUTPUT || stderr.length > MAX_OUTPUT
  return {
    ok: !truncated && stdout.includes(OK_MARKER) && (code === undefined || code === 0),
    stdout: stdout.slice(0, MAX_OUTPUT),
    stderr: stderr.slice(0, MAX_OUTPUT),
  }
}

/**
 * A command runner for one remote, built only from the mirror metadata: the identity comes from
 * the user's own SSH configuration and agent, the plugin reads no credential.
 */
/** The pool configuration one remote target needs; maxOutputChars decides the pool's output cap. */
export function poolConfig(target: RemoteTarget): Record<string, unknown> {
  return {
    host: target.alias,
    port: target.port,
    username: target.username,
    backend: 'openssh',
    maxOutputChars: MAX_OUTPUT,
  }
}

export function createRemoteRunner(
  target: RemoteTarget,
  deps: {
    readonly Pool?: new (config: Record<string, unknown>, options?: Record<string, unknown>) => any
    readonly ctx?: any
  } = {},
): RemoteRunner {
  let pool: any
  const open = async (): Promise<any> => {
    if (pool) return pool
    let Pool = deps.Pool
    if (!Pool) {
      const bridge: any = await loadDeckBridge(deps.ctx)
      Pool = bridge?.SystemOpenSshPool
    }
    if (typeof Pool !== 'function') {
      throw new HandoffFailure('CAPABILITY_MISSING', 'dsh-remote exposes no SystemOpenSshPool.')
    }
    // maxOutputChars is required: the pool derives its output capture cap from it, and a missing
    // value makes that cap NaN, which silently drops every byte of stdout and stderr (measured on
    // a real host: `echo` returned an empty result with exit code 0).
    pool = new Pool(poolConfig(target), {})
    return pool
  }
  return {
    async run(command: string, signal: AbortSignal): Promise<CommandResult> {
      const opened = await open()
      return normalizeCommandResult(await opened.exec(command, { timeoutMs: 120000, signal }))
    },
    async close(): Promise<void> {
      try {
        await pool?.close?.()
      } catch {
        /* the pool is already gone */
      }
      pool = undefined
    },
  }
}

async function run(runner: RemoteRunner, command: string, signal: AbortSignal): Promise<CommandResult> {
  const result = await runner.run(`${command} && printf '${OK_MARKER}'`, signal)
  if (!result.ok) {
    const detail = (result.stderr || result.stdout).replace(OK_MARKER, '').trim()
    throw new HandoffFailure(
      'REMOTE_COMMAND_FAILED',
      `${command.split(' ')[0]} failed on the remote host: ${detail || 'no output'}`,
    )
  }
  return result
}

function firstLine(text: string): string {
  return (
    String(text ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.includes(OK_MARKER)) ?? ''
  )
}

/** Parse `git worktree list --porcelain` into its worktree paths and branch names. */
export function parseWorktreeList(text: string): Array<{ path: string; branch: string | null }> {
  const entries: Array<{ path: string; branch: string | null }> = []
  let current: { path: string; branch: string | null } | null = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length).trim(), branch: null }
      entries.push(current)
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '')
    }
  }
  return entries
}

/** One Session's ownership record, kept in the repository's own git directory. */
export interface OwnershipRecord {
  readonly version: number
  readonly sourceSessionId: string
  readonly repository: string
  readonly worktreePath: string
  readonly branch: string
}

/** The ownership record one source Session writes for its worktree. */
export function ownershipRecord(
  sourceSessionId: string,
  repository: string,
  worktreePath: string,
  branch: string,
): OwnershipRecord {
  return { version: RECORD_VERSION, sourceSessionId, repository, worktreePath, branch }
}

function parseOwnershipRecord(text: string | null): OwnershipRecord | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    if (!value || value.version !== RECORD_VERSION) return null
    for (const key of ['sourceSessionId', 'repository', 'worktreePath', 'branch'] as const) {
      if (typeof value[key] !== 'string' || (value[key] as string).length === 0) return null
    }
    return value as unknown as OwnershipRecord
  } catch {
    return null
  }
}

function sameRecord(left: OwnershipRecord, right: OwnershipRecord): boolean {
  return (
    left.sourceSessionId === right.sourceSessionId &&
    left.repository === right.repository &&
    left.worktreePath === right.worktreePath &&
    left.branch === right.branch
  )
}

/** The optional sidecar recording the baseline one worktree was created from. */
export interface BaseRecord {
  readonly version: number
  readonly sourceSessionId: string
  readonly repository: string
  readonly worktreePath: string
  readonly branch: string
  readonly baseBranch: string | null
  readonly baseCommit: string
  readonly createdAt: number
  readonly execution?: ExecutionRef
}

/** The tombstone published after a worktree and its branch were removed. */
export interface RemovedRecord {
  readonly version: number
  readonly sourceSessionId: string
  readonly repository: string
  readonly worktreePath: string
  readonly branch: string
  readonly removedAt: number
}

/** The identity one cleanup caller presents before anything is removed. */
export interface WorktreeBinding {
  readonly sourceSessionId: string
  readonly repository: string
  readonly worktreePath: string
  readonly branch: string
}

/** A verified ownership target: the binding plus the baseline recorded at creation. */
export interface CleanupTarget extends WorktreeBinding {
  readonly baseBranch: string | null
  readonly baseCommit: string
  readonly createdAt: number
  readonly execution?: ExecutionRef | null
}

export interface CleanupReason {
  readonly code: string
  readonly message: string
}

export interface CleanupOutcome {
  readonly status: 'removed' | 'retained' | 'already_removed'
  readonly reason: CleanupReason | null
}

/** The optional baseline record of one worktree; it never replaces the v1 ownership identity. */
export function worktreeBaseRecord(
  sourceSessionId: string,
  repository: string,
  worktreePath: string,
  branch: string,
  baseBranch: string | null,
  baseCommit: string,
  createdAt: number = Date.now(),
  execution: ExecutionRef | null = null,
): BaseRecord {
  const record: BaseRecord = {
    version: RECORD_VERSION,
    sourceSessionId,
    repository,
    worktreePath,
    branch,
    baseBranch,
    baseCommit,
    createdAt,
  }
  return execution ? { ...record, execution } : record
}

/** The tombstone of one removed worktree. */
export function worktreeRemovedRecord(target: WorktreeBinding, removedAt: number = Date.now()): RemovedRecord {
  return {
    version: RECORD_VERSION,
    sourceSessionId: target.sourceSessionId,
    repository: target.repository,
    worktreePath: target.worktreePath,
    branch: target.branch,
    removedAt,
  }
}

function parseBaseRecord(text: string | null): BaseRecord | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    if (!value || value.version !== RECORD_VERSION) return null
    for (const key of ['sourceSessionId', 'repository', 'worktreePath', 'branch', 'baseCommit'] as const) {
      if (typeof value[key] !== 'string' || (value[key] as string).length === 0) return null
    }
    if (value.baseBranch !== null && (typeof value.baseBranch !== 'string' || value.baseBranch.length === 0)) {
      return null
    }
    if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return null
    if (value.execution !== undefined && normalizeExecutionSnapshot(value.execution) === null) return null
    return value as unknown as BaseRecord
  } catch {
    return null
  }
}

function parseRemovedRecord(text: string | null): RemovedRecord | null {
  if (text === null) return null
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    if (!value || value.version !== RECORD_VERSION) return null
    for (const key of ['sourceSessionId', 'repository', 'worktreePath', 'branch'] as const) {
      if (typeof value[key] !== 'string' || (value[key] as string).length === 0) return null
    }
    if (typeof value.removedAt !== 'number' || !Number.isFinite(value.removedAt)) return null
    return value as unknown as RemovedRecord
  } catch {
    return null
  }
}

/** Whether two records name the same Session, repository, worktree path and branch. */
function sameIdentity(left: WorktreeBinding, right: WorktreeBinding): boolean {
  return (
    left.sourceSessionId === right.sourceSessionId &&
    left.repository === right.repository &&
    normalizeRemotePath(left.worktreePath) === normalizeRemotePath(right.worktreePath) &&
    left.branch === right.branch
  )
}

function retainedCleanup(code: string, message: string): CleanupOutcome {
  return { status: 'retained', reason: { code, message } }
}

/** A per-operation nonce that frames an ownership scan, so no record can forge or hide a frame. */
function scanNonce(sessionId: string): string {
  const text = `dsh-remote-worktree-scan:${sessionId}:${Date.now()}:${Math.random()}`
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193) >>> 0
    second = Math.imul((second ^ code) + 0x7f4a7c15, 0x85ebca6b) >>> 0
  }
  const hex = (value: number): string => value.toString(16).padStart(8, '0')
  return `${hex(first)}${hex(second)}${hex(Math.imul(first ^ second, 0x9e3779b1) >>> 0)}`
}

/** One ownership record the scan read, with the file it came from. */
interface ScannedRecord {
  readonly file: string
  readonly text: string
}

type ScanResult =
  | { readonly kind: 'absent' }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'complete'; readonly records: ScannedRecord[]; readonly digest: string | null }

/**
 * Read the ownership scan the remote host printed. Every record is framed with this operation's
 * nonce and numbered, so a record can neither forge a frame nor hide one; a scan without its end,
 * its sequence or its count is incomplete and refuses the operation.
 */
function parseScan(stdout: string, nonce: string): ScanResult {
  const begin = `${RECORD_MARKERS.scanBegin}${nonce}`
  const from = stdout.indexOf(begin)
  if (from < 0) return { kind: 'absent' }
  const endToken = `${RECORD_MARKERS.scanEnd}${nonce} `
  const at = stdout.indexOf(endToken, from)
  if (at < 0) return { kind: 'incomplete' }
  const body = stdout.slice(from + begin.length, at)
  const after = stdout.slice(at + endToken.length)
  const count = /^(\d+)/.exec(after)
  if (!count) return { kind: 'incomplete' }
  const head = `${RECORD_MARKERS.scanRecord}${nonce} `
  const close = `${RECORD_MARKERS.scanRecordEnd}${nonce}`
  const records: ScannedRecord[] = []
  let cursor = 0
  for (;;) {
    const headAt = body.indexOf(head, cursor)
    if (headAt < 0) break
    const lineEnd = body.indexOf('\n', headAt)
    if (lineEnd < 0) return { kind: 'incomplete' }
    const header = /^(\d+) (.*)$/.exec(body.slice(headAt + head.length, lineEnd))
    if (!header || Number(header[1]) !== records.length + 1) return { kind: 'incomplete' }
    const closeAt = body.indexOf(close, lineEnd + 1)
    if (closeAt < 0) return { kind: 'incomplete' }
    records.push({ file: header[2], text: body.slice(lineEnd + 1, closeAt) })
    cursor = closeAt + close.length
  }
  if (records.length !== Number(count[1])) return { kind: 'incomplete' }
  if (after.includes(RECORD_MARKERS.scanDigestMissing)) return { kind: 'complete', records, digest: null }
  const digestAt = after.indexOf(RECORD_MARKERS.scanDigest)
  if (digestAt < 0) return { kind: 'incomplete' }
  const digest = after.slice(digestAt + RECORD_MARKERS.scanDigest.length).split('\n')[0].trim()
  if (digest.length === 0) return { kind: 'incomplete' }
  return { kind: 'complete', records, digest }
}

/** Whether another record already claims this worktree, its branch or this Session's identity. */
function claimsThisTree(other: OwnershipRecord, ours: OwnershipRecord): boolean {
  return (
    normalizeRemotePath(other.worktreePath) === normalizeRemotePath(ours.worktreePath) ||
    other.branch === ours.branch ||
    other.sourceSessionId === ours.sourceSessionId
  )
}

function between(text: string, start: string, end: string): string | null {
  const from = text.indexOf(start)
  if (from < 0) return null
  const to = text.indexOf(end, from + start.length)
  if (to < 0) return null
  return text.slice(from + start.length, to).trim()
}

/** The git root and the physical path of one directory, or null when it is no git work tree. */
async function readDirectoryIdentity(
  runner: RemoteRunner,
  directory: string,
  signal: AbortSignal,
): Promise<{ top: string; physical: string } | null> {
  const result = await run(
    runner,
    `if top=$(git -C ${shq(directory)} rev-parse --show-toplevel 2>/dev/null) && phys=$(cd ${shq(directory)} 2>/dev/null && pwd -P); then printf '${RECORD_MARKERS.top}%s${RECORD_MARKERS.physical}%s' "$top" "$phys"; else printf '${RECORD_MARKERS.topFailed}'; fi`,
    signal,
  )
  if (result.stdout.includes(RECORD_MARKERS.topFailed)) return null
  const top = normalizeRemotePath(between(result.stdout, RECORD_MARKERS.top, RECORD_MARKERS.physical) ?? '')
  const physical = normalizeRemotePath(between(result.stdout, RECORD_MARKERS.physical, OK_MARKER) ?? '')
  return top.length > 0 && physical.length > 0 ? { top, physical } : null
}

/**
 * Publish one ownership claim atomically: the payload goes to a private temporary file first and is
 * then hard-linked into place, so a claim file is either absent or complete and an existing claim is
 * never overwritten. An interrupted attempt therefore leaves no claim and can simply be retried.
 */
function claimScript(recordDir: string, claimPath: string, payload: string): string {
  const template = `${recordDir}/${CLAIM_FILE}.tmp.XXXXXX`
  return [
    `if ! mkdir -p ${shq(recordDir)} 2>/dev/null; then printf ${RECORD_MARKERS.claimFailed};`,
    `elif [ -e ${shq(claimPath)} ] && [ ! -f ${shq(claimPath)} ]; then printf ${RECORD_MARKERS.claimTaken};`,
    `elif ! tmp=$(mktemp ${shq(template)} 2>/dev/null); then printf ${RECORD_MARKERS.claimFailed};`,
    `elif ! { printf '%s' ${shq(payload)} > "$tmp" && ln "$tmp" ${shq(claimPath)} 2>/dev/null; }; then rm -f "$tmp" 2>/dev/null; if [ -e ${shq(claimPath)} ]; then printf ${RECORD_MARKERS.claimTaken}; else printf ${RECORD_MARKERS.claimFailed}; fi;`,
    `else rm -f "$tmp" 2>/dev/null; printf ${RECORD_MARKERS.claimed}; fi`,
  ].join(' ')
}

/**
 * Read every ownership record of the container except this Session's own, framed for the plugin to
 * parse, with a digest of exactly what was read. The digest is taken in the same pass, so the
 * operation can prove inside its lock that the records it acts on are the ones validated here.
 */
function scanScript(options: {
  readonly container: string
  readonly claimPath: string
  readonly createdPath: string
  readonly nonce: string
}): string {
  const { container, claimPath, createdPath, nonce } = options
  return [
    `rwt_scan() {`,
    `container=${shq(container)}; claim=${shq(claimPath)}; created=${shq(createdPath)}; nonce=${shq(nonce)};`,
    `if ! acc=$(mktemp 2>/dev/null); then printf ${RECORD_MARKERS.recoverScanFailed}; return 0; fi;`,
    `scanned=0;`,
    `printf '${RECORD_MARKERS.scanBegin}%s\\n' "$nonce";`,
    `for file in "$container"/*/${CLAIM_FILE} "$container"/*/${CREATED_FILE}; do`,
    `[ -e "$file" ] || continue;`,
    `[ "$file" = "$claim" ] && continue;`,
    `[ "$file" = "$created" ] && continue;`,
    `if ! raw=$(cksum < "$file" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$file" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then rm -f "$acc" 2>/dev/null; printf ${RECORD_MARKERS.recoverScanFailed}; return 0; fi;`,
    `if ! content=$(cat "$file" 2>/dev/null); then rm -f "$acc" 2>/dev/null; printf ${RECORD_MARKERS.recoverScanFailed}; return 0; fi;`,
    `scanned=$((scanned + 1));`,
    `printf '${RECORD_MARKERS.scanRecord}%s %s %s\\n' "$nonce" "$scanned" "$file";`,
    `printf '%s\\n' "$content";`,
    `printf '${RECORD_MARKERS.scanRecordEnd}%s\\n' "$nonce";`,
    `if ! printf '%s\\n%s\\n' "$file" "$content" >> "$acc" 2>/dev/null; then rm -f "$acc" 2>/dev/null; printf ${RECORD_MARKERS.recoverScanFailed}; return 0; fi;`,
    `done;`,
    `printf '${RECORD_MARKERS.scanEnd}%s %s\\n' "$nonce" "$scanned";`,
    `if digest=$(cksum < "$acc" 2>/dev/null); then printf '${RECORD_MARKERS.scanDigest}%s\\n' "$digest"; else printf ${RECORD_MARKERS.scanDigestMissing}; fi;`,
    `rm -f "$acc" 2>/dev/null;`,
    `return 0;`,
    `};`,
    `rwt_scan`,
  ].join(' ')
}

/**
 * One remote operation under the operation lock: an open file descriptor is locked with flock, the
 * claim and the creation record are re-read inside the lock, and the worktree is either created or —
 * when an earlier attempt of this Session already created it — adopted after its git identity has
 * been verified. Adoption never changes the tree; it only places the missing creation record. The
 * lock is an OS lock, so it disappears when the process dies.
 * The records of other Sessions are re-read inside the lock and compared with the digest of the
 * scan in both modes, so a record that appears while the operation is prepared stops it before
 * anything is created.
 */
export function operationScript(options: {
  readonly repo: string
  readonly worktreePath: string
  readonly branch: string
  readonly lockPath: string
  readonly claimPath: string
  readonly createdPath: string
  readonly basePath: string
  readonly basePayload: string
  readonly baseBranch: string
  readonly baseCommit: string
  readonly baseFromBranch: boolean
  readonly submodules: boolean
  readonly recordRoot: string
  readonly container: string
  readonly payload: string
  readonly nonce: string
  readonly expected: string
}): string {
  const {
    repo,
    worktreePath,
    branch,
    lockPath,
    claimPath,
    createdPath,
    basePath,
    basePayload,
    baseBranch,
    baseCommit,
    baseFromBranch,
    submodules,
    recordRoot,
    container,
    payload,
    nonce,
    expected,
  } = options
  const temporary = `${createdPath}.tmp.XXXXXX`
  const baseTemporary = `${basePath}.tmp.XXXXXX`
  // A configured base branch locks its ref to the commit captured before the claim; the other
  // mode locks whatever branch HEAD was attached to. Both are re-checked under the lock.
  const baseCheck = baseFromBranch
    ? `elif [ -n "$basepayload" ] && ! { bc=$(git -C "$repo" rev-parse --verify "refs/heads/$basebranch^{commit}" 2>/dev/null) || bc=; [ "$bc" = "$basecommit" ]; }; then printf ${RECORD_MARKERS.baseChanged}; return 0;`
    : `elif [ -n "$basepayload" ] && ! { bb=$(git -C "$repo" symbolic-ref --quiet --short HEAD 2>/dev/null) || bb=; bc=$(git -C "$repo" rev-parse --verify HEAD 2>/dev/null) || bc=; [ "$bb" = "$basebranch" ] && [ "$bc" = "$basecommit" ]; }; then printf ${RECORD_MARKERS.baseChanged}; return 0;`
  const addTarget = baseFromBranch ? '"$basecommit"' : 'HEAD'
  // Submodules are initialized inside the lock after the tree is verified and before the creation
  // record is published, so a failed init never records a complete worktree; a retry re-runs it.
  // Existing source modules are cloned locally first (hardlinking objects when possible), so a new
  // worktree neither fetches them again nor makes a second full copy; anything not reused falls back
  // to the normal recursive update, whose failure detail is returned through a marker frame.
  const submoduleHelper = submodules
    ? [
        "rwt_safe_rel() {",
        "case \"$1\" in ''|/*|-*|*/|*//*|*[!A-Za-z0-9._/-]*) return 1;; esac;",
        "case \"/$1/\" in *'/../'*|*'/./'*) return 1;; esac;",
        "return 0;",
        "};",
        "rwt_resolve_url() {",
        "rwt_u_super=$1; rwt_u_raw=$2;",
        "case \"$rwt_u_raw\" in .|..|./*|../*) ;; *) printf '%s' \"$rwt_u_raw\"; return 0;; esac;",
        "rwt_u_sep=$(printf '\\037');",
        "case \"$rwt_u_raw\" in *\"$rwt_u_sep\"*) return 1;; esac;",
        "rwt_u_nl=$(printf '\\nx'); rwt_u_nl=${rwt_u_nl%x};",
        "case \"$rwt_u_raw\" in *\"$rwt_u_nl\"*) return 1;; esac;",
        "rwt_u_branch=$(git -C \"$rwt_u_super\" symbolic-ref --quiet --short HEAD 2>/dev/null) || rwt_u_branch=;",
        "rwt_u_remote=;",
        "if [ -n \"$rwt_u_branch\" ]; then rwt_u_remote=$(git -C \"$rwt_u_super\" config --get \"branch.$rwt_u_branch.remote\" 2>/dev/null) || rwt_u_remote=; fi;",
        "[ -n \"$rwt_u_remote\" ] || rwt_u_remote=origin;",
        "rwt_u_base=$(git -C \"$rwt_u_super\" config --get \"remote.$rwt_u_remote.url\" 2>/dev/null) || rwt_u_base=;",
        "if [ -z \"$rwt_u_base\" ]; then rwt_u_base=$(git -C \"$rwt_u_super\" config --get remote.origin.url 2>/dev/null) || rwt_u_base=; fi;",
        "if [ -z \"$rwt_u_base\" ]; then rwt_u_base=$(cd \"$rwt_u_super\" 2>/dev/null && pwd -P) || return 1; fi;",
        "case \"$rwt_u_base\" in *\"$rwt_u_nl\"*) return 1;; esac;",
        "case \"$rwt_u_base\" in */) ;; *) rwt_u_base=\"$rwt_u_base/\" ;; esac;",
        "rwt_u_tmp=$(mktemp 2>/dev/null) || return 1;",
        "if ! printf '%s%s' \"$rwt_u_base\" \"$rwt_u_raw\" | tr '/' '\\n' > \"$rwt_u_tmp\" 2>/dev/null; then rm -f \"$rwt_u_tmp\" 2>/dev/null; return 1; fi;",
        "rwt_u_stack='|';",
        "while IFS= read -r rwt_u_seg || [ -n \"$rwt_u_seg\" ]; do",
        "case \"$rwt_u_seg\" in '.' ) ;; '..') if [ \"$rwt_u_stack\" != '|' ]; then rwt_u_stack=${rwt_u_stack%$rwt_u_sep*}; fi;; *) rwt_u_stack=\"$rwt_u_stack$rwt_u_sep$rwt_u_seg\";; esac;",
        "done < \"$rwt_u_tmp\";",
        "rm -f \"$rwt_u_tmp\" 2>/dev/null;",
        "[ \"$rwt_u_stack\" != '|' ] || return 1;",
        "rwt_u_out=${rwt_u_stack#|};",
        "rwt_u_out=${rwt_u_out#$rwt_u_sep};",
        "printf '%s' \"$rwt_u_out\" | tr \"$rwt_u_sep\" '/';",
        "};",
        "rwt_seed_submodules() {",
        "rwt_s_super=$1; rwt_s_source=$2; rwt_s_depth=$3;",
        "[ \"$rwt_s_depth\" -le 8 ] || return 0;",
        "[ -f \"$rwt_s_super/.gitmodules\" ] || return 0;",
        "rwt_s_list=$(mktemp 2>/dev/null) || return 0;",
        "if ! git -C \"$rwt_s_super\" config -f \"$rwt_s_super/.gitmodules\" --get-regexp '^submodule\\..*\\.path$' > \"$rwt_s_list\" 2>/dev/null; then rm -f \"$rwt_s_list\" 2>/dev/null; return 0; fi;",
        "while IFS=' ' read -r rwt_s_key rwt_s_sub || [ -n \"$rwt_s_key\" ]; do",
        "[ -n \"$rwt_s_key\" ] && [ -n \"$rwt_s_sub\" ] || continue;",
        "rwt_s_name=${rwt_s_key#submodule.}; rwt_s_name=${rwt_s_name%.path};",
        "rwt_safe_rel \"$rwt_s_sub\" || continue;",
        "rwt_safe_rel \"$rwt_s_name\" || continue;",
        "rwt_s_src=\"$rwt_s_source/$rwt_s_sub\"; rwt_s_dest=\"$rwt_s_super/$rwt_s_sub\";",
        "[ -e \"$rwt_s_src/.git\" ] || continue;",
        "[ ! -e \"$rwt_s_dest/.git\" ] || continue;",
        "[ ! -L \"$rwt_s_dest\" ] || continue;",
        "if [ -e \"$rwt_s_dest\" ] && { [ ! -d \"$rwt_s_dest\" ] || [ -n \"$(ls -A \"$rwt_s_dest\" 2>/dev/null)\" ]; }; then continue; fi;",
        "rwt_s_srcgd=$(git -C \"$rwt_s_src\" rev-parse --absolute-git-dir 2>/dev/null) || continue;",
        "rwt_s_wtgd=$(git -C \"$rwt_s_super\" rev-parse --absolute-git-dir 2>/dev/null) || continue;",
        "rwt_s_destgd=\"$rwt_s_wtgd/modules/$rwt_s_name\";",
        "[ ! -e \"$rwt_s_destgd\" ] || continue;",
        "rwt_s_entry=$(git -C \"$rwt_s_super\" ls-files --stage -- \"$rwt_s_sub\" 2>/dev/null | head -n 1);",
        "[ -n \"$rwt_s_entry\" ] || continue;",
        "rwt_s_mode=${rwt_s_entry%% *}; rwt_s_rest=${rwt_s_entry#* }; rwt_s_sha=${rwt_s_rest%% *};",
        "[ \"$rwt_s_mode\" = 160000 ] || continue;",
        "case \"$rwt_s_sha\" in ''|*[!0-9a-f]*) continue;; esac;",
        "git --git-dir=\"$rwt_s_srcgd\" cat-file -e \"$rwt_s_sha^{commit}\" 2>/dev/null || continue;",
        "rwt_s_raw=$(git -C \"$rwt_s_super\" config -f \"$rwt_s_super/.gitmodules\" --get \"submodule.$rwt_s_name.url\" 2>/dev/null) || continue;",
        "[ -n \"$rwt_s_raw\" ] || continue;",
        "rwt_s_url=$(rwt_resolve_url \"$rwt_s_super\" \"$rwt_s_raw\") || continue;",
        "[ -n \"$rwt_s_url\" ] || continue;",
        "mkdir -p \"$rwt_s_wtgd/modules\" 2>/dev/null || continue;",
        "mkdir -p \"$(dirname \"$rwt_s_destgd\")\" 2>/dev/null || continue;",
        "mkdir -p \"$(dirname \"$rwt_s_dest\")\" 2>/dev/null || continue;",
        "if ! git clone -q --local --no-recurse-submodules --separate-git-dir \"$rwt_s_destgd\" -- \"$rwt_s_srcgd\" \"$rwt_s_dest\" 2>/dev/null; then",
        "rm -rf -- \"$rwt_s_dest\" \"$rwt_s_destgd\" 2>/dev/null;",
        "continue;",
        "fi;",
        "if ! git -C \"$rwt_s_dest\" -c submodule.recurse=false checkout -q --detach \"$rwt_s_sha\" 2>/dev/null || ! git -C \"$rwt_s_dest\" config remote.origin.url \"$rwt_s_url\" 2>/dev/null; then",
        "rm -rf -- \"$rwt_s_dest\" \"$rwt_s_destgd\" 2>/dev/null;",
        "continue;",
        "fi;",
        "if [ -n \"$rwt_seedlog\" ]; then printf '%s\\n%s\\n' \"$rwt_s_dest\" \"$rwt_s_destgd\" >> \"$rwt_seedlog\" 2>/dev/null || { rm -rf -- \"$rwt_s_dest\" \"$rwt_s_destgd\" 2>/dev/null; continue; }; fi;",
        "( rwt_seed_submodules \"$rwt_s_dest\" \"$rwt_s_src\" \"$((rwt_s_depth + 1))\" ) < /dev/null;",
        "done < \"$rwt_s_list\";",
        "rm -f \"$rwt_s_list\" 2>/dev/null;",
        "};",
        "rwt_submodules() {",
        "rwt_seedlog=$(mktemp 2>/dev/null) || rwt_seedlog=;",
        "if [ -n \"$rwt_seedlog\" ]; then ( rwt_seed_submodules \"$path\" \"$repo\" 1 ) < /dev/null; fi;",
        "if rwt_detail=$(git -C \"$path\" submodule update --init --recursive 2>&1 >/dev/null); then",
        "[ -z \"$rwt_seedlog\" ] || rm -f \"$rwt_seedlog\" 2>/dev/null;",
        "return 0;",
        "fi;",
        "if [ -n \"$rwt_seedlog\" ]; then",
        "while IFS= read -r rwt_clean || [ -n \"$rwt_clean\" ]; do [ -n \"$rwt_clean\" ] && rm -rf -- \"$rwt_clean\" 2>/dev/null; done < \"$rwt_seedlog\";",
        "rm -f \"$rwt_seedlog\" 2>/dev/null;",
        "fi;",
        "rwt_detail=$(printf '%s' \"$rwt_detail\" | dd bs=1 count=24000 2>/dev/null) || :;",
        "return 1;",
        "};",
      ].join(' ')
    : ''
  const submoduleCheck = submodules
    ? `if ! rwt_submodules; then printf ${RECORD_MARKERS.submoduleFailed}; if [ -n "$rwt_detail" ]; then printf ${RECORD_MARKERS.submoduleDetail}; printf '%s' "$rwt_detail"; printf ${RECORD_MARKERS.submoduleDetailEnd}; fi; return 0; fi;`
    : ''
 return [
    `rwt_records() {`,
    `if [ -z "$expected" ]; then printf ${RECORD_MARKERS.scanUnverifiable}; return 1; fi;`,
    `if ! acc=$(mktemp 2>/dev/null); then printf ${RECORD_MARKERS.recoverScanFailed}; return 1; fi;`,
    `for file in "$container"/*/${CLAIM_FILE} "$container"/*/${CREATED_FILE}; do`,
    `[ -e "$file" ] || continue;`,
    `[ "$file" = "$claim" ] && continue;`,
    `[ "$file" = "$created" ] && continue;`,
    `if ! raw=$(cksum < "$file" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$file" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then rm -f "$acc" 2>/dev/null; printf ${RECORD_MARKERS.recoverScanFailed}; return 1; fi;`,
    `if ! content=$(cat "$file" 2>/dev/null); then rm -f "$acc" 2>/dev/null; printf ${RECORD_MARKERS.recoverScanFailed}; return 1; fi;`,
    `if ! printf '%s\\n%s\\n' "$file" "$content" >> "$acc" 2>/dev/null; then rm -f "$acc" 2>/dev/null; printf ${RECORD_MARKERS.recoverScanFailed}; return 1; fi;`,
    `done;`,
    `if ! digest=$(cksum < "$acc" 2>/dev/null); then rm -f "$acc" 2>/dev/null; printf ${RECORD_MARKERS.scanUnverifiable}; return 1; fi;`,
    `rm -f "$acc" 2>/dev/null;`,
    `if [ "$digest" != "$expected" ]; then printf ${RECORD_MARKERS.recordsChanged}; return 1; fi;`,
    `return 0;`,
    `};`,
    submoduleHelper,
   `rwt_operation() {`,
    `repo=${shq(repo)}; path=${shq(worktreePath)}; branch=${shq(branch)}; claim=${shq(claimPath)}; created=${shq(createdPath)}; base=${shq(basePath)}; basepayload=${shq(basePayload)}; basebranch=${shq(baseBranch)}; basecommit=${shq(baseCommit)}; root=${shq(recordRoot)}; container=${shq(container)}; payload=${shq(payload)}; nonce=${shq(nonce)}; expected=${shq(expected)};`,
    `if ! command -v flock >/dev/null 2>&1; then printf ${RECORD_MARKERS.flockMissing}; return 0; fi;`,
    `if ! flock -n 9 2>/dev/null; then printf ${RECORD_MARKERS.locked}; return 0; fi;`,
    `if [ ! -f "$claim" ]; then printf ${RECORD_MARKERS.claimUnreadable}; return 0; fi;`,
    `if ! raw=$(cksum < "$claim" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$claim" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf ${RECORD_MARKERS.claimUnreadable}; return 0; fi;`,
    `if [ "$(cat "$claim" 2>/dev/null)" != "$payload" ]; then printf ${RECORD_MARKERS.claimMismatch}; return 0; fi;`,
    `if [ -e "$created" ]; then`,
    `if ! raw=$(cksum < "$created" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$created" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf ${RECORD_MARKERS.createdUnreadable}; return 0; fi;`,
    `if [ "$(cat "$created" 2>/dev/null)" = "$payload" ]; then printf ${RECORD_MARKERS.reused}; else printf ${RECORD_MARKERS.createdMismatch}; fi;`,
    `return 0;`,
    `fi;`,
    `mode=create;`,
    `if [ -e "$path" ]; then`,
    `mode=recover;`,
    `list=$(git -C "$repo" worktree list --porcelain 2>/dev/null) || { printf ${RECORD_MARKERS.recoverScanFailed}; return 0; };`,
    `phys=$(cd "$path" 2>/dev/null && pwd -P) || phys="$path";`,
    `ours=$(echo "$list" | grep -c -F -x -e "worktree $path" -e "worktree $phys") || ours=0;`,
    `if [ "$ours" = "0" ]; then printf ${RECORD_MARKERS.pathTaken}; return 0; fi;`,
    `if [ "$ours" != "1" ]; then printf ${RECORD_MARKERS.recoverTreeCount}; return 0; fi;`,
    `onbranch=$(echo "$list" | grep -c -F -x "branch refs/heads/$branch") || onbranch=0;`,
    `if [ "$onbranch" != "1" ]; then printf ${RECORD_MARKERS.recoverBranchElsewhere}; return 0; fi;`,
   `if [ -z "$expected" ]; then printf ${RECORD_MARKERS.scanUnverifiable}; return 0; fi;`,
    `if ! rwt_records; then return 0; fi;`,
   `if ! treecommon=$(cd "$path" 2>/dev/null && git rev-parse --git-common-dir 2>/dev/null); then printf ${RECORD_MARKERS.recoverCommon}; return 0; fi;`,
    `case "$treecommon" in /*) ;; *) treecommon="$path/$treecommon" ;; esac;`,
    `if ! treecommon=$(cd "$treecommon" 2>/dev/null && pwd -P); then printf ${RECORD_MARKERS.recoverCommon}; return 0; fi;`,
    `if ! rootphys=$(cd "$root" 2>/dev/null && pwd -P); then printf ${RECORD_MARKERS.recoverCommon}; return 0; fi;`,
    `if [ "$treecommon" != "$rootphys" ]; then printf ${RECORD_MARKERS.recoverCommon}; return 0; fi;`,
    `elif ! rwt_records; then return 0;`,
    `elif git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then printf ${RECORD_MARKERS.branchTaken}; return 0;`,
    baseCheck,
    `elif ! git -C "$repo" worktree add -b "$branch" "$path" ${addTarget} >/dev/null 2>&1; then printf ${RECORD_MARKERS.addFailed}; return 0;`,
    `fi;`,
    `top=$(git -C "$path" rev-parse --show-toplevel 2>/dev/null); phys=$(cd "$path" 2>/dev/null && pwd -P); ref=$(git -C "$path" symbolic-ref --quiet --short HEAD 2>/dev/null);`,
    `if [ "$top" != "$path" ] && [ "$top" != "$phys" ]; then printf ${RECORD_MARKERS.addUnverified}; return 0; fi;`,
    `if [ "$ref" != "$branch" ]; then printf ${RECORD_MARKERS.addUnverified}; return 0; fi;`,
    `if [ "$mode" = create ] && [ -n "$basepayload" ]; then`,
    `if [ -e "$base" ]; then`,
    `if [ ! -f "$base" ] || ! raw=$(cksum < "$base" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$base" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ] || [ "$(cat "$base" 2>/dev/null)" != "$basepayload" ]; then printf ${RECORD_MARKERS.baseUnknown}; return 0; fi;`,
    `else`,
    `if btmp=$(mktemp ${shq(baseTemporary)} 2>/dev/null) && printf '%s' "$basepayload" > "$btmp" 2>/dev/null; then`,
    `if ln "$btmp" "$base" 2>/dev/null; then rm -f "$btmp" 2>/dev/null;`,
    `elif [ -f "$base" ] && [ "$(cat "$base" 2>/dev/null)" = "$basepayload" ]; then rm -f "$btmp" 2>/dev/null;`,
    `else rm -f "$btmp" 2>/dev/null; printf ${RECORD_MARKERS.baseUnknown}; return 0; fi;`,
    `else rm -f "$btmp" 2>/dev/null; fi;`,
    `fi;`,
    `fi;`,
    submoduleCheck,
    `if ! tmp=$(mktemp ${shq(temporary)} 2>/dev/null); then printf ${RECORD_MARKERS.recordFailed}; return 0; fi;`,
    `if ! printf '%s' "$payload" > "$tmp" 2>/dev/null; then rm -f "$tmp" 2>/dev/null; printf ${RECORD_MARKERS.recordFailed}; return 0; fi;`,
    `if ln "$tmp" "$created" 2>/dev/null; then rm -f "$tmp" 2>/dev/null;`,
    `if [ "$mode" = recover ]; then printf ${RECORD_MARKERS.recovered}; else printf ${RECORD_MARKERS.created}; fi;`,
    `return 0;`,
    `fi;`,
    `rm -f "$tmp" 2>/dev/null;`,
    `if [ "$(cat "$created" 2>/dev/null)" = "$payload" ]; then printf ${RECORD_MARKERS.reused}; else printf ${RECORD_MARKERS.createdMismatch}; fi;`,
    `return 0;`,
    `};`,
    `rwt_operation 9>${shq(lockPath)} 2>/dev/null || printf ${RECORD_MARKERS.lockFailed}`,
  ].join(' ')
}

/** Read the records of this Session with the NUL-byte guard, without changing anything. */
function inspectScript(options: {
  readonly claimPath: string
  readonly createdPath: string
  readonly basePath: string
}): string {
  const { claimPath, createdPath, basePath } = options
  const read = (path: string, missing: string, unreadable: string, begin: string, end: string): string =>
    [
      `if [ ! -f ${shq(path)} ]; then printf '${missing}';`,
      `elif ! raw=$(cksum < ${shq(path)} 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < ${shq(path)} 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${unreadable}';`,
      `elif ! content=$(cat ${shq(path)} 2>/dev/null); then printf '${unreadable}';`,
      `else printf '${begin}%s${end}' "$content"; fi;`,
    ].join(' ')
  return [
    `rwt_inspect() {`,
    read(claimPath, RECORD_MARKERS.claimMissing, RECORD_MARKERS.claimUnreadable, RECORD_MARKERS.claim, RECORD_MARKERS.claimEnd),
    read(createdPath, RECORD_MARKERS.createdMissing, RECORD_MARKERS.createdUnreadable, RECORD_MARKERS.createdFile, RECORD_MARKERS.createdEnd),
    read(basePath, RECORD_MARKERS.baseMissing, RECORD_MARKERS.baseUnreadable, RECORD_MARKERS.baseFile, RECORD_MARKERS.baseEnd),
    `};`,
    `rwt_inspect`,
  ].join(' ')
}

/**
 * Remove one verified worktree under the same record lock, keeping its plugin branch. Every gate runs
 * inside the lock in one remote script: the claim, the creation record and the baseline are compared
 * byte for byte with this Session's identity, the other Sessions' records are checked against the
 * scan digest, the worktree is proven to be the only one at its path and on its branch, its common
 * directory and HEAD are checked, the baseline must be a resolvable ancestor of the branch, the
 * tree must be clean and its Git modules directory must not exist, and only then is a non-forced
 * remove attempted. Branches are never deleted and an unmerged branch does not retain the tree. A
 * tombstone is published last. Anything unverifiable keeps the tree in place.
 */
function cleanupScript(options: {
  readonly repo: string
  readonly worktreePath: string
  readonly branch: string
  readonly baseBranch: string
  readonly baseCommit: string
  readonly lockPath: string
  readonly claimPath: string
  readonly createdPath: string
  readonly basePath: string
  readonly removedPath: string
  readonly recordRoot: string
  readonly container: string
  readonly payload: string
  readonly basePayload: string
  readonly removedPayload: string
  readonly expected: string
}): string {
  const {
    repo,
    worktreePath,
    branch,
    baseBranch,
    baseCommit,
    lockPath,
    claimPath,
    createdPath,
    basePath,
    removedPath,
    recordRoot,
    container,
    payload,
    basePayload,
    removedPayload,
    expected,
  } = options
  const removedTemporary = `${removedPath}.tmp.XXXXXX`
  return [
    `: '${RECORD_MARKERS.cleanupMode}';`,
    `rwt_clean_records() {`,
    `if [ -z "$expected" ]; then printf '${RECORD_MARKERS.scanUnverifiable}'; return 1; fi;`,
    `if ! acc=$(mktemp 2>/dev/null); then printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `for file in "$container"/*/${CLAIM_FILE} "$container"/*/${CREATED_FILE}; do`,
    `[ -e "$file" ] || continue;`,
    `[ "$file" = "$claim" ] && continue;`,
    `[ "$file" = "$created" ] && continue;`,
    `if ! raw=$(cksum < "$file" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$file" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `if ! content=$(cat "$file" 2>/dev/null); then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `if ! printf '%s\n%s\n' "$file" "$content" >> "$acc" 2>/dev/null; then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `done;`,
    `if ! digest=$(cksum < "$acc" 2>/dev/null); then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.scanUnverifiable}'; return 1; fi;`,
    `rm -f "$acc" 2>/dev/null;`,
    `if [ "$digest" != "$expected" ]; then printf '${RECORD_MARKERS.recordsChanged}'; return 1; fi;`,
    `return 0;`,
    `};`,
    `rwt_verify_base() {`,
    `if [ -z "$basebranch" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if ! git -C "$repo" show-ref --verify --quiet "refs/heads/$basebranch"; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if ! git -C "$repo" cat-file -e "$basecommit^{commit}" >/dev/null 2>&1; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if ! git -C "$repo" rev-parse --verify "refs/heads/$branch" >/dev/null 2>&1; then printf '${RECORD_MARKERS.branchMissing}'; return 1; fi;`,
    `if ! git -C "$repo" merge-base --is-ancestor "$basecommit" "refs/heads/$branch" >/dev/null 2>&1; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `return 0;`,
    `};`,
    `rwt_write_tombstone() {`,
    `if ! tmp=$(mktemp ${shq(removedTemporary)} 2>/dev/null); then printf '${RECORD_MARKERS.recordFailed}'; return 1; fi;`,
    `if ! printf '%s' "$removedpayload" > "$tmp" 2>/dev/null; then rm -f "$tmp" 2>/dev/null; printf '${RECORD_MARKERS.recordFailed}'; return 1; fi;`,
    `if ln "$tmp" "$removed" 2>/dev/null; then rm -f "$tmp" 2>/dev/null; return 0; fi;`,
    `rm -f "$tmp" 2>/dev/null;`,
    `if [ -f "$removed" ] && [ "$(cat "$removed" 2>/dev/null)" = "$removedpayload" ]; then return 0; fi;`,
    `printf '${RECORD_MARKERS.recordFailed}'; return 1;`,
    `};`,
    `rwt_cleanup() {`,
    `repo=${shq(repo)}; path=${shq(worktreePath)}; branch=${shq(branch)}; basebranch=${shq(baseBranch)}; basecommit=${shq(baseCommit)}; root=${shq(recordRoot)}; container=${shq(container)}; claim=${shq(claimPath)}; created=${shq(createdPath)}; base=${shq(basePath)}; removed=${shq(removedPath)}; payload=${shq(payload)}; basepayload=${shq(basePayload)}; removedpayload=${shq(removedPayload)}; expected=${shq(expected)};`,
    `if ! command -v flock >/dev/null 2>&1; then printf '${RECORD_MARKERS.flockMissing}'; return 0; fi;`,
    `if ! flock -n 9 2>/dev/null; then printf '${RECORD_MARKERS.locked}'; return 0; fi;`,
    `if [ ! -f "$claim" ]; then printf '${RECORD_MARKERS.claimUnreadable}'; return 0; fi;`,
    `if ! raw=$(cksum < "$claim" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$claim" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.claimUnreadable}'; return 0; fi;`,
    `if [ "$(cat "$claim" 2>/dev/null)" != "$payload" ]; then printf '${RECORD_MARKERS.claimMismatch}'; return 0; fi;`,
    `if [ ! -f "$created" ]; then printf '${RECORD_MARKERS.createdUnreadable}'; return 0; fi;`,
    `if ! raw=$(cksum < "$created" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$created" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.createdUnreadable}'; return 0; fi;`,
    `if [ "$(cat "$created" 2>/dev/null)" != "$payload" ]; then printf '${RECORD_MARKERS.createdMismatch}'; return 0; fi;`,
    `if [ ! -f "$base" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 0; fi;`,
    `if ! raw=$(cksum < "$base" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$base" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 0; fi;`,
    `if [ "$(cat "$base" 2>/dev/null)" != "$basepayload" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 0; fi;`,
    `if ! rwt_clean_records; then return 0; fi;`,
    `if ! list=$(git -C "$repo" worktree list --porcelain 2>/dev/null); then printf '${RECORD_MARKERS.recoverScanFailed}'; return 0; fi;`,
    `phys=$(cd "$path" 2>/dev/null && pwd -P) || phys="$path";`,
    `ours=$(echo "$list" | grep -c -F -x -e "worktree $path" -e "worktree $phys") || ours=0;`,
    `onbranch=$(echo "$list" | grep -c -F -x "branch refs/heads/$branch") || onbranch=0;`,
    `branchExisting=0; if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then branchExisting=1; fi;`,
    `if [ -e "$removed" ]; then`,
    `if [ ! -f "$removed" ]; then printf '${RECORD_MARKERS.removedUnreadable}'; return 0; fi;`,
    `if ! raw=$(cksum < "$removed" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$removed" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.removedUnreadable}'; return 0; fi;`,
    `if ! content=$(cat "$removed" 2>/dev/null); then printf '${RECORD_MARKERS.removedUnreadable}'; return 0; fi;`,
    `printf '${RECORD_MARKERS.removedFile}%s@${RECORD_MARKERS.removedEnd}' "$content";`,
    `if [ "$ours" = "0" ] && [ ! -e "$path" ] && [ ! -L "$path" ]; then printf '${RECORD_MARKERS.alreadyRemoved}'; else printf '${RECORD_MARKERS.removedConflict}'; fi;`,
    `return 0;`,
    `fi;`,
    `if [ "$ours" = "0" ]; then`,
    `if [ -e "$path" ] || [ -L "$path" ]; then printf '${RECORD_MARKERS.pathTaken}'; return 0; fi;`,
    `if [ "$onbranch" != "0" ]; then printf '${RECORD_MARKERS.recoverBranchElsewhere}'; return 0; fi;`,
    `if [ "$branchExisting" = "1" ]; then if ! rwt_verify_base; then return 0; fi; fi;`,
    `if ! rwt_write_tombstone; then return 0; fi;`,
    `printf '${RECORD_MARKERS.removedFile}%s@${RECORD_MARKERS.removedEnd}' "$removedpayload";`,
    `printf '${RECORD_MARKERS.alreadyRemoved}'; return 0;`,
    `fi;`,
    `if [ "$ours" != "1" ]; then printf '${RECORD_MARKERS.recoverTreeCount}'; return 0; fi;`,
    `if [ "$onbranch" != "1" ]; then printf '${RECORD_MARKERS.recoverBranchElsewhere}'; return 0; fi;`,
    `if [ ! -d "$path" ]; then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `top=$(git -C "$path" rev-parse --show-toplevel 2>/dev/null); ref=$(git -C "$path" symbolic-ref --quiet --short HEAD 2>/dev/null);`,
    `if [ "$top" != "$path" ] && [ "$top" != "$phys" ]; then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `if [ "$ref" != "$branch" ]; then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `if ! treecommon=$(cd "$path" 2>/dev/null && git rev-parse --git-common-dir 2>/dev/null); then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `case "$treecommon" in /*) ;; *) treecommon="$path/$treecommon" ;; esac;`,
    `if ! treecommon=$(cd "$treecommon" 2>/dev/null && pwd -P); then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `if ! rootphys=$(cd "$root" 2>/dev/null && pwd -P); then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `if [ "$treecommon" != "$rootphys" ]; then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `if ! gd=$(git -C "$path" rev-parse --git-dir 2>/dev/null); then printf '${RECORD_MARKERS.recoverCommon}'; return 0; fi;`,
    `case "$gd" in /*) ;; *) gd="$path/$gd" ;; esac;`,
    `if [ -e "$gd/locked" ]; then printf '${RECORD_MARKERS.cleanupInUse}'; return 0; fi;`,
    `if ! rwt_verify_base; then return 0; fi;`,
    `if ! dirty=$(git -C "$path" status --porcelain=v1 --untracked-files=all --ignore-submodules=none 2>/dev/null); then printf '${RECORD_MARKERS.cleanupStatusFailed}'; return 0; fi;`,
    `if [ -n "$dirty" ]; then printf '${RECORD_MARKERS.cleanupDirty}'; return 0; fi;`,
    `if ! modules=$(git -C "$path" rev-parse --git-path modules 2>/dev/null) || [ -z "$modules" ]; then printf '${RECORD_MARKERS.cleanupStatusFailed}'; return 0; fi;`,
    `case "$modules" in /*) ;; *) modules="$path/$modules" ;; esac;`,
    `if [ -e "$modules" ] || [ -L "$modules" ]; then printf '${RECORD_MARKERS.cleanupSubmodule}'; return 0; fi;`,
    `if ! git -C "$repo" worktree remove -- "$path" >/dev/null 2>&1; then printf '${RECORD_MARKERS.cleanupRemoveFailed}'; return 0; fi;`,
    `if ! rwt_write_tombstone; then return 0; fi;`,
    `printf '${RECORD_MARKERS.removed}'; return 0;`,
    `};`,
    `rwt_cleanup 9>${shq(lockPath)} 2>/dev/null || printf '${RECORD_MARKERS.lockFailed}'`,
  ].join(' ')
}

/** Read this Session's ownership records, baseline and tombstone without changing anything. */
function restoreInspectScript(options: {
  readonly claimPath: string
  readonly createdPath: string
  readonly basePath: string
  readonly removedPath: string
}): string {
  const { claimPath, createdPath, basePath, removedPath } = options
  const read = (path: string, missing: string, unreadable: string, begin: string, end: string): string =>
    [
      `if [ ! -f ${shq(path)} ]; then printf '${missing}';`,
      `elif ! raw=$(cksum < ${shq(path)} 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < ${shq(path)} 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${unreadable}';`,
      `elif ! content=$(cat ${shq(path)} 2>/dev/null); then printf '${unreadable}';`,
      `else printf '${begin}%s${end}' "$content"; fi;`,
    ].join(' ')
  return [
    `: '${RECORD_MARKERS.restoreInspect}';`,
    `rwt_inspect() {`,
    read(claimPath, RECORD_MARKERS.claimMissing, RECORD_MARKERS.claimUnreadable, RECORD_MARKERS.claim, RECORD_MARKERS.claimEnd),
    read(createdPath, RECORD_MARKERS.createdMissing, RECORD_MARKERS.createdUnreadable, RECORD_MARKERS.createdFile, RECORD_MARKERS.createdEnd),
    read(basePath, RECORD_MARKERS.baseMissing, RECORD_MARKERS.baseUnreadable, RECORD_MARKERS.baseFile, RECORD_MARKERS.baseEnd),
    `if [ ! -e ${shq(removedPath)} ]; then printf '${RECORD_MARKERS.restoreTombstoneMissing}';`,
    `elif [ ! -f ${shq(removedPath)} ]; then printf '${RECORD_MARKERS.removedUnreadable}';`,
    `elif ! raw=$(cksum < ${shq(removedPath)} 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < ${shq(removedPath)} 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.removedUnreadable}';`,
    `elif ! content=$(cat ${shq(removedPath)} 2>/dev/null); then printf '${RECORD_MARKERS.removedUnreadable}';`,
    `else printf '${RECORD_MARKERS.removedFile}%s@${RECORD_MARKERS.removedEnd}' "$content"; fi;`,
    `};`,
    `rwt_inspect`,
  ].join(' ')
}

type RestoreScriptMode = 'prepare' | 'verify' | 'commit'

/**
 * One restore stage under the record lock. Nothing is forced or reset: an absent branch is
 * recreated with a non-forced git worktree add, an existing retained branch is reattached with a
 * non-forced git worktree add that keeps its commits, an existing tree is only adopted when it is
 * provably this Session's clean own tree on its branch with the recorded base commit as an
 * ancestor of HEAD, and the final stage removes the tombstone only after the tree, mirror and
 * Session working directory were verified.
 */
function restoreScript(options: {
  readonly mode: RestoreScriptMode
  readonly repo: string
  readonly worktreePath: string
  readonly branch: string
  readonly baseBranch: string
  readonly baseCommit: string
  readonly lockPath: string
  readonly claimPath: string
  readonly createdPath: string
  readonly basePath: string
  readonly removedPath: string
  readonly recordRoot: string
  readonly container: string
  readonly payload: string
  readonly basePayload: string
  readonly removedPayload: string
  readonly expected: string
}): string {
  const {
    mode,
    repo,
    worktreePath,
    branch,
    baseBranch,
    baseCommit,
    lockPath,
    claimPath,
    createdPath,
    basePath,
    removedPath,
    recordRoot,
    container,
    payload,
    basePayload,
    removedPayload,
    expected,
  } = options
  const modeMarker =
    mode === 'prepare'
      ? RECORD_MARKERS.restorePrepare
      : mode === 'verify'
        ? RECORD_MARKERS.restoreVerify
        : RECORD_MARKERS.restoreCommit
  const lines: string[] = [
    `: '${modeMarker}';`,
    `rwt_clean_records() {`,
    `if [ -z "$expected" ]; then printf '${RECORD_MARKERS.scanUnverifiable}'; return 1; fi;`,
    `if ! acc=$(mktemp 2>/dev/null); then printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `for file in "$container"/*/${CLAIM_FILE} "$container"/*/${CREATED_FILE}; do`,
    `[ -e "$file" ] || continue;`,
    `[ "$file" = "$claim" ] && continue;`,
    `[ "$file" = "$created" ] && continue;`,
    `if ! raw=$(cksum < "$file" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$file" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `if ! content=$(cat "$file" 2>/dev/null); then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `if ! printf '%s\\n%s\\n' "$file" "$content" >> "$acc" 2>/dev/null; then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `done;`,
    `if ! digest=$(cksum < "$acc" 2>/dev/null); then rm -f "$acc" 2>/dev/null; printf '${RECORD_MARKERS.scanUnverifiable}'; return 1; fi;`,
    `rm -f "$acc" 2>/dev/null;`,
    `if [ "$digest" != "$expected" ]; then printf '${RECORD_MARKERS.recordsChanged}'; return 1; fi;`,
    `return 0;`,
    `};`,
    `rwt_verify_base() {`,
    `if [ -z "$basebranch" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if ! git -C "$repo" show-ref --verify --quiet "refs/heads/$basebranch"; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if ! git -C "$repo" cat-file -e "$basecommit^{commit}" >/dev/null 2>&1; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `return 0;`,
    `};`,
    `rwt_check_records() {`,
    `if [ ! -f "$claim" ]; then printf '${RECORD_MARKERS.claimUnreadable}'; return 1; fi;`,
    `if ! raw=$(cksum < "$claim" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$claim" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.claimUnreadable}'; return 1; fi;`,
    `if [ "$(cat "$claim" 2>/dev/null)" != "$payload" ]; then printf '${RECORD_MARKERS.claimMismatch}'; return 1; fi;`,
    `if [ ! -f "$created" ]; then printf '${RECORD_MARKERS.createdUnreadable}'; return 1; fi;`,
    `if ! raw=$(cksum < "$created" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$created" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.createdUnreadable}'; return 1; fi;`,
    `if [ "$(cat "$created" 2>/dev/null)" != "$payload" ]; then printf '${RECORD_MARKERS.createdMismatch}'; return 1; fi;`,
    `if [ ! -f "$base" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if ! raw=$(cksum < "$base" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$base" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if [ "$(cat "$base" 2>/dev/null)" != "$basepayload" ]; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `return 0;`,
    `};`,
    `rwt_verify_tree() {`,
    `if ! list=$(git -C "$repo" worktree list --porcelain 2>/dev/null); then printf '${RECORD_MARKERS.recoverScanFailed}'; return 1; fi;`,
    `phys=$(cd "$path" 2>/dev/null && pwd -P) || phys="$path";`,
    `ours=$(echo "$list" | grep -c -F -x -e "worktree $path" -e "worktree $phys") || ours=0;`,
    `onbranch=$(echo "$list" | grep -c -F -x "branch refs/heads/$branch") || onbranch=0;`,
    `if [ "$ours" != "1" ]; then printf '${RECORD_MARKERS.restoreConflict}'; return 1; fi;`,
    `if [ "$onbranch" != "1" ]; then printf '${RECORD_MARKERS.restoreConflict}'; return 1; fi;`,
    `if [ ! -d "$path" ]; then printf '${RECORD_MARKERS.restoreConflict}'; return 1; fi;`,
    `top=$(git -C "$path" rev-parse --show-toplevel 2>/dev/null); ref=$(git -C "$path" symbolic-ref --quiet --short HEAD 2>/dev/null);`,
    `if [ "$top" != "$path" ] && [ "$top" != "$phys" ]; then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `if [ "$ref" != "$branch" ]; then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `if ! treecommon=$(cd "$path" 2>/dev/null && git rev-parse --git-common-dir 2>/dev/null); then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `case "$treecommon" in /*) ;; *) treecommon="$path/$treecommon" ;; esac;`,
    `if ! treecommon=$(cd "$treecommon" 2>/dev/null && pwd -P); then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `if ! rootphys=$(cd "$root" 2>/dev/null && pwd -P); then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `if [ "$treecommon" != "$rootphys" ]; then printf '${RECORD_MARKERS.restoreConflict}'; return 1; fi;`,
    `if ! gd=$(git -C "$path" rev-parse --git-dir 2>/dev/null); then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `case "$gd" in /*) ;; *) gd="$path/$gd" ;; esac;`,
    `if [ -e "$gd/locked" ]; then printf '${RECORD_MARKERS.cleanupInUse}'; return 1; fi;`,
    `if ! head=$(git -C "$path" rev-parse --verify HEAD 2>/dev/null); then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `if ! branchhead=$(git -C "$repo" rev-parse --verify "refs/heads/$branch" 2>/dev/null); then printf '${RECORD_MARKERS.branchMissing}'; return 1; fi;`,
    `if [ "$head" != "$branchhead" ]; then printf '${RECORD_MARKERS.restoreUnverified}'; return 1; fi;`,
    `if ! git -C "$repo" merge-base --is-ancestor "$basecommit" "$head" >/dev/null 2>&1; then printf '${RECORD_MARKERS.baseUnknown}'; return 1; fi;`,
    `if ! dirty=$(git -C "$path" status --porcelain=v1 --untracked-files=all --ignore-submodules=none 2>/dev/null); then printf '${RECORD_MARKERS.cleanupStatusFailed}'; return 1; fi;`,
    `if [ -n "$dirty" ]; then printf '${RECORD_MARKERS.cleanupDirty}'; return 1; fi;`,
    `return 0;`,
    `};`,
    `rwt_restore() {`,
    `repo=${shq(repo)}; path=${shq(worktreePath)}; branch=${shq(branch)}; basebranch=${shq(baseBranch)}; basecommit=${shq(baseCommit)}; root=${shq(recordRoot)}; container=${shq(container)}; claim=${shq(claimPath)}; created=${shq(createdPath)}; base=${shq(basePath)}; removed=${shq(removedPath)}; payload=${shq(payload)}; basepayload=${shq(basePayload)}; removedpayload=${shq(removedPayload)}; expected=${shq(expected)};`,
    `if ! command -v flock >/dev/null 2>&1; then printf '${RECORD_MARKERS.flockMissing}'; return 0; fi;`,
    `if ! flock -n 9 2>/dev/null; then printf '${RECORD_MARKERS.locked}'; return 0; fi;`,
    `if ! rwt_check_records; then return 0; fi;`,
  ]
  if (mode === 'prepare') {
    lines.push(
      `if [ ! -e "$removed" ]; then printf '${RECORD_MARKERS.restoreTombstoneMissing}'; return 0; fi;`,
      `if [ ! -f "$removed" ]; then printf '${RECORD_MARKERS.removedUnreadable}'; return 0; fi;`,
      `if ! raw=$(cksum < "$removed" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$removed" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.removedUnreadable}'; return 0; fi;`,
      `if [ "$(cat "$removed" 2>/dev/null)" != "$removedpayload" ]; then printf '${RECORD_MARKERS.removedConflict}'; return 0; fi;`,
    )
  } else if (mode === 'verify') {
    lines.push(`if [ -e "$removed" ]; then printf '${RECORD_MARKERS.removedConflict}'; return 0; fi;`)
  } else {
    lines.push(
      `if [ -e "$removed" ]; then`,
      `if [ ! -f "$removed" ]; then printf '${RECORD_MARKERS.removedUnreadable}'; return 0; fi;`,
      `if ! raw=$(cksum < "$removed" 2>/dev/null) || ! clean=$(LC_ALL=C tr -d '\\000' < "$removed" 2>/dev/null | cksum 2>/dev/null) || [ "$raw" != "$clean" ]; then printf '${RECORD_MARKERS.removedUnreadable}'; return 0; fi;`,
      `if [ "$(cat "$removed" 2>/dev/null)" != "$removedpayload" ]; then printf '${RECORD_MARKERS.removedConflict}'; return 0; fi;`,
      `fi;`,
    )
  }
  lines.push(
    `if ! rwt_clean_records; then return 0; fi;`,
    `if ! rwt_verify_base; then return 0; fi;`,
  )
  if (mode === 'prepare') {
    lines.push(
      `if ! list=$(git -C "$repo" worktree list --porcelain 2>/dev/null); then printf '${RECORD_MARKERS.recoverScanFailed}'; return 0; fi;`,
      `phys=$(cd "$path" 2>/dev/null && pwd -P) || phys="$path";`,
      `ours=$(echo "$list" | grep -c -F -x -e "worktree $path" -e "worktree $phys") || ours=0;`,
      `onbranch=$(echo "$list" | grep -c -F -x "branch refs/heads/$branch") || onbranch=0;`,
      `branchExisting=0; if git -C "$repo" show-ref --verify --quiet "refs/heads/$branch"; then branchExisting=1; fi;`,
      `if [ "$ours" = "0" ] && [ "$onbranch" = "0" ] && [ ! -e "$path" ] && [ ! -L "$path" ]; then`,
      `if [ "$branchExisting" = "1" ]; then`,
      `if ! git -C "$repo" merge-base --is-ancestor "$basecommit" "refs/heads/$branch" >/dev/null 2>&1; then printf '${RECORD_MARKERS.baseUnknown}'; return 0; fi;`,
      `if ! git -C "$repo" worktree add "$path" "$branch" >/dev/null 2>&1; then printf '${RECORD_MARKERS.restoreAddFailed}'; return 0; fi;`,
      `else`,
      `if ! git -C "$repo" worktree add -b "$branch" "$path" "$basecommit" >/dev/null 2>&1; then printf '${RECORD_MARKERS.restoreAddFailed}'; return 0; fi;`,
      `fi;`,
      `if ! rwt_verify_tree; then return 0; fi;`,
      `printf '${RECORD_MARKERS.restoreReady}'; return 0;`,
      `fi;`,
      `if ! rwt_verify_tree; then return 0; fi;`,
      `printf '${RECORD_MARKERS.restoreReady}'; return 0;`,
    )
  } else if (mode === 'verify') {
    lines.push(
      `if ! rwt_verify_tree; then return 0; fi;`,
      `printf '${RECORD_MARKERS.restoreReady}'; return 0;`,
    )
  } else {
    lines.push(
      `if ! rwt_verify_tree; then return 0; fi;`,
      `if [ -e "$removed" ]; then`,
      `if ! rm -f "$removed" >/dev/null 2>&1; then printf '${RECORD_MARKERS.restoreTombstoneFailed}'; return 0; fi;`,
      `fi;`,
      `if [ -e "$removed" ]; then printf '${RECORD_MARKERS.restoreTombstoneFailed}'; return 0; fi;`,
      `printf '${RECORD_MARKERS.restored}'; return 0;`,
    )
  }
  lines.push(
    `};`,
    `rwt_restore 9>${shq(lockPath)} 2>/dev/null || printf '${RECORD_MARKERS.lockFailed}'`,
  )
  return lines.join(' ')
}

async function resolveRemoteRecordRoot(
  runner: RemoteRunner,
  repoInput: string,
  signal: AbortSignal,
): Promise<{ repository: string; physical: string; recordRoot: string }> {
  const identity = await readDirectoryIdentity(runner, repoInput, signal)
  if (!identity || (identity.top !== repoInput && identity.top !== identity.physical)) {
    throw new HandoffFailure(
      'REPO_MISMATCH',
      `The remote repository root is "${identity?.top ?? 'unknown'}", not "${repoInput}".`,
    )
  }
  const common = await run(runner, `git -C ${shq(repoInput)} rev-parse --git-common-dir`, signal)
  const reported = normalizeRemotePath(firstLine(common.stdout))
  const recordRoot = reported.startsWith('/') ? reported : normalizeRemotePath(`${repoInput}/${reported}`)
  if (reported.length === 0 || !recordRoot.startsWith('/')) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_LOCATION_UNUSABLE',
      `The repository reports no absolute git directory ("${reported}").`,
    )
  }
  return { repository: identity.top, physical: identity.physical, recordRoot }
}

interface OwnershipRecordPaths {
  readonly recordDir: string
  readonly claimPath: string
  readonly createdPath: string
  readonly basePath: string
}

/**
 * Check the records one inspection read against a verified binding and return the cleanup target.
 * Both the Session-bound resolver and the path-based discovery share these fail-closed rules.
 */
function ownershipFromInspected(
  text: string,
  binding: WorktreeBinding,
  paths: OwnershipRecordPaths,
): CleanupTarget {
  const { sourceSessionId: session, repository, worktreePath, branch } = binding
  const { recordDir, claimPath, createdPath, basePath } = paths
  if (text.includes(RECORD_MARKERS.claimMissing)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_MISSING',
      `The ownership record at "${claimPath}" is missing; nothing was removed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.claimUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The ownership record at "${claimPath}" is unreadable; nothing was removed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.createdMissing)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_MISSING',
      `The creation record at "${createdPath}" is missing; nothing was removed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.createdUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The creation record at "${createdPath}" is unreadable; nothing was removed.`,
    )
  }
  const claim = parseOwnershipRecord(between(text, RECORD_MARKERS.claim, RECORD_MARKERS.claimEnd))
  const created = parseOwnershipRecord(between(text, RECORD_MARKERS.createdFile, RECORD_MARKERS.createdEnd))
  if (!claim || !created) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The ownership records at "${recordDir}" are not readable version ${RECORD_VERSION} records; nothing was removed.`,
    )
  }
  const expected = ownershipRecord(session, repository, worktreePath, branch)
  if (!sameRecord(claim, expected) || !sameRecord(created, expected)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_CONFLICT',
      `The records at "${recordDir}" belong to another Session, repository, path or branch; nothing was removed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.baseMissing) || text.includes(RECORD_MARKERS.baseUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_BASE_UNKNOWN',
      `The baseline record at "${basePath}" is missing or unreadable; the worktree was left in place.`,
    )
  }
  const base = parseBaseRecord(between(text, RECORD_MARKERS.baseFile, RECORD_MARKERS.baseEnd))
  if (!base || !sameIdentity(base, expected) || base.baseBranch === null || base.baseBranch.length === 0) {
    throw new HandoffFailure(
      'WORKTREE_BASE_UNKNOWN',
      `The baseline record at "${basePath}" does not name a verified base branch; the worktree was left in place.`,
    )
  }
  if (!/^[0-9a-f]{40,64}$/.test(base.baseCommit)) {
    throw new HandoffFailure(
      'WORKTREE_BASE_UNKNOWN',
      `The baseline record at "${basePath}" has no usable base commit; the worktree was left in place.`,
    )
  }
  return {
    sourceSessionId: session,
    repository,
    worktreePath,
    branch,
    baseBranch: base.baseBranch,
    baseCommit: base.baseCommit,
    createdAt: base.createdAt,
    ...(base.execution ? { execution: base.execution } : {}),
  }
}

/**
 * Verify the ownership records of one already named worktree by its path and return the verified
 * target, including the baseline needed by the cleanup transaction. Nothing is changed here.
 */
export async function resolveWorktreeOwnership(
  runner: RemoteRunner,
  binding: WorktreeBinding,
  signal: AbortSignal,
): Promise<CleanupTarget> {
  const session = String(binding?.sourceSessionId ?? '')
  if (session.length === 0) {
    throw new HandoffFailure('INVALID_IDENTITY', 'The source Session identity is empty.')
  }
  const repoInput = normalizeRemotePath(binding?.repository ?? '')
  const worktreePath = normalizeRemotePath(binding?.worktreePath ?? '')
  const branch = String(binding?.branch ?? '')
  const shortId = shortSessionId(session)
  const { repository, physical, recordRoot } = await resolveRemoteRecordRoot(runner, repoInput, signal)
  if (branch !== `dsh/${shortId}`) {
    throw new HandoffFailure(
      'WORKTREE_OWNERSHIP_UNVERIFIED',
      `The branch "${branch}" is not this Session's worktree branch; nothing was removed.`,
    )
  }
  const allowed = [
    worktreeLocation(repoInput, shortId).worktreePath,
    worktreeLocation(repository, shortId).worktreePath,
    worktreeLocation(physical, shortId).worktreePath,
  ]
  if (!allowed.includes(worktreePath)) {
    throw new HandoffFailure(
      'WORKTREE_OWNERSHIP_UNVERIFIED',
      `The path "${worktreePath}" is not this Session's worktree path; nothing was removed.`,
    )
  }
  const recordDir = `${recordRoot}/${RECORD_CONTAINER}/${shortId}`
  const paths: OwnershipRecordPaths = {
    recordDir,
    claimPath: `${recordDir}/${CLAIM_FILE}`,
    createdPath: `${recordDir}/${CREATED_FILE}`,
    basePath: `${recordDir}/${BASE_FILE}`,
  }
  const read = await run(
    runner,
    inspectScript({ claimPath: paths.claimPath, createdPath: paths.createdPath, basePath: paths.basePath }),
    signal,
  )
  return ownershipFromInspected(
    read.stdout,
    { sourceSessionId: session, repository, worktreePath, branch },
    paths,
  )
}

/**
 * The candidate repository and Session name one plugin worktree path spells, or null when the path
 * has any other layout. The path itself never proves ownership; it only names the record to check.
 */
function worktreePathLayout(
  value: string,
): { repository: string; worktreePath: string; shortId: string; branch: string } | null {
  const worktreePath = normalizeRemotePath(value)
  if (!worktreePath.startsWith('/')) return null
  const parts = worktreePath.split('/')
  if (parts.length < 4) return null
  const marker = parts.length - 3
  if (parts[marker] !== '.dsh-worktrees') return null
  const base = parts[parts.length - 2]
  const shortId = parts[parts.length - 1]
  if (base.length === 0 || base === '.' || base === '..' || !SHORT_ID_PATTERN.test(shortId)) return null
  const parent = parts.slice(0, marker).join('/') || '/'
  const repository = parent === '/' ? `/${base}` : `${parent}/${base}`
  let location: { worktreePath: string; branch: string }
  try {
    location = worktreeLocation(repository, shortId)
  } catch {
    return null
  }
  if (location.worktreePath !== worktreePath) return null
  return { repository, worktreePath, shortId, branch: location.branch }
}

/**
 * Discover one plugin worktree's verified ownership from its remote path alone, for callers such
 * as the archive coordinator that no longer know the source Session. A path outside the plugin's
 * worktree layout returns null without guessing; a path inside it is validated with the same
 * fail-closed repository, short id, branch and record checks as resolveWorktreeOwnership.
 */
export async function discoverWorktreeOwnership(
  runner: RemoteRunner,
  worktreePathInput: string,
  signal: AbortSignal,
): Promise<CleanupTarget | null> {
  const layout = worktreePathLayout(worktreePathInput)
  if (!layout) return null
  const { worktreePath, shortId, branch } = layout
  const { repository, recordRoot } = await resolveRemoteRecordRoot(runner, layout.repository, signal)
  const recordDir = `${recordRoot}/${RECORD_CONTAINER}/${shortId}`
  const paths: OwnershipRecordPaths = {
    recordDir,
    claimPath: `${recordDir}/${CLAIM_FILE}`,
    createdPath: `${recordDir}/${CREATED_FILE}`,
    basePath: `${recordDir}/${BASE_FILE}`,
  }
  const read = await run(
    runner,
    inspectScript({ claimPath: paths.claimPath, createdPath: paths.createdPath, basePath: paths.basePath }),
    signal,
  )
  const text = read.stdout
  if (text.includes(RECORD_MARKERS.claimMissing)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_MISSING',
      `The ownership record at "${paths.claimPath}" is missing; nothing was removed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.claimUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The ownership record at "${paths.claimPath}" is unreadable; nothing was removed.`,
    )
  }
  const claim = parseOwnershipRecord(between(text, RECORD_MARKERS.claim, RECORD_MARKERS.claimEnd))
  if (!claim) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The ownership record at "${paths.claimPath}" is not a readable version ${RECORD_VERSION} record; nothing was removed.`,
    )
  }
  if (shortSessionId(claim.sourceSessionId) !== shortId) {
    throw new HandoffFailure(
      'WORKTREE_OWNERSHIP_UNVERIFIED',
      `The ownership record at "${recordDir}" does not belong to the short id in the worktree path; nothing was removed.`,
    )
  }
  return ownershipFromInspected(
    text,
    { sourceSessionId: claim.sourceSessionId, repository, worktreePath, branch },
    paths,
  )
}

function cleanupOutcome(stdout: string, target: CleanupTarget): CleanupOutcome {
  const from = stdout.indexOf(RECORD_MARKERS.removedFile)
  let text = stdout
  let removedText: string | null = null
  if (from >= 0) {
    const start = from + RECORD_MARKERS.removedFile.length
    const to = stdout.indexOf(RECORD_MARKERS.removedEnd, start)
    if (to >= 0) {
      const framed = stdout.slice(start, to)
      // The shell frames the tombstone as <json>@<end>; anything else is a damaged frame.
      if (framed.endsWith('@')) {
        const content = framed.slice(0, -1)
        if (content.length > 0 && content === content.trim()) removedText = content
      }
      text = stdout.slice(0, from) + stdout.slice(to + RECORD_MARKERS.removedEnd.length)
    }
  }
  const has = (marker: string): boolean => text.includes(marker)
  if (has(RECORD_MARKERS.flockMissing) || has(RECORD_MARKERS.lockFailed)) {
    return retainedCleanup('WORKTREE_LOCK_UNAVAILABLE', 'The cleanup lock could not be held on the remote host; nothing was removed.')
  }
  if (has(RECORD_MARKERS.locked)) {
    return retainedCleanup('WORKTREE_LOCKED', 'Another operation holds the record lock; nothing was removed. Try again once it finishes.')
  }
  if (
    has(RECORD_MARKERS.claimUnreadable) ||
    has(RECORD_MARKERS.createdUnreadable) ||
    has(RECORD_MARKERS.removedUnreadable)
  ) {
    return retainedCleanup('WORKTREE_RECORD_UNREADABLE', 'An ownership record of the worktree is missing, damaged or unreadable; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.claimMismatch) || has(RECORD_MARKERS.createdMismatch) || has(RECORD_MARKERS.removedConflict)) {
    return retainedCleanup('WORKTREE_RECORD_CONFLICT', 'The records or tombstone do not match this worktree; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.scanUnverifiable)) {
    return retainedCleanup('WORKTREE_SCAN_UNAVAILABLE', 'The remote host cannot verify the ownership records (no cksum(1)); nothing was removed.')
  }
  if (has(RECORD_MARKERS.recordsChanged)) {
    return retainedCleanup('WORKTREE_RECORDS_CHANGED', 'The ownership records changed while the cleanup was prepared; nothing was removed. Try again.')
  }
  if (has(RECORD_MARKERS.recoverScanFailed)) {
    return retainedCleanup('WORKTREE_RECORD_UNREADABLE', 'The ownership records could not be read; nothing was removed.')
  }
  if (has(RECORD_MARKERS.baseUnknown)) {
    return retainedCleanup('WORKTREE_BASE_UNKNOWN', 'The baseline branch or commit of the worktree cannot be verified; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.branchMissing)) {
    return retainedCleanup('WORKTREE_BRANCH_MISSING', 'The worktree branch is missing; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.cleanupDirty)) {
    return retainedCleanup('WORKTREE_DIRTY', 'The worktree has uncommitted changes; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.cleanupSubmodule)) {
    return retainedCleanup('WORKTREE_SUBMODULE', 'The worktree contains a submodule; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.cleanupInUse)) {
    return retainedCleanup('WORKTREE_IN_USE', 'The worktree is locked by Git; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.cleanupStatusFailed)) {
    return retainedCleanup('WORKTREE_OWNERSHIP_UNVERIFIED', 'The state of the worktree could not be read; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.pathTaken)) {
    return retainedCleanup('WORKTREE_PATH_OCCUPIED', 'The path is occupied without being a worktree of this repository; nothing was removed.')
  }
  if (
    has(RECORD_MARKERS.recoverTreeCount) ||
    has(RECORD_MARKERS.recoverBranchElsewhere) ||
    has(RECORD_MARKERS.recoverCommon)
  ) {
    return retainedCleanup('WORKTREE_OWNERSHIP_UNVERIFIED', 'The worktree could not be verified as this Session\'s own tree; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.cleanupRemoveFailed)) {
    return retainedCleanup('WORKTREE_REMOVE_FAILED', 'git worktree remove refused to remove the worktree; the worktree was left in place.')
  }
  if (has(RECORD_MARKERS.recordFailed)) {
    return retainedCleanup('WORKTREE_RECORD_UNWRITTEN', 'The removal tombstone could not be written; any deletion already made is recognized as already removed on retry.')
  }
  if (has(RECORD_MARKERS.removed)) {
    return { status: 'removed', reason: null }
  }
  if (has(RECORD_MARKERS.alreadyRemoved)) {
    const tombstone = parseRemovedRecord(removedText)
    if (!tombstone) {
      return retainedCleanup('WORKTREE_RECORD_UNREADABLE', 'The removal tombstone is unreadable; nothing was removed.')
    }
    if (!sameIdentity(tombstone, target)) {
      return retainedCleanup('WORKTREE_RECORD_CONFLICT', 'The removal tombstone belongs to another worktree; nothing was removed.')
    }
    return { status: 'already_removed', reason: null }
  }
  return retainedCleanup('WORKTREE_UNCONFIRMED', 'The remote cleanup reported no known outcome; the worktree is treated as retained.')
}

/**
 * Remove one verified worktree while keeping its plugin branch, or report why it must be kept.
 * Every unverifiable condition returns a retained outcome; only transport and unknown command
 * failures are thrown as HandoffFailure so the caller can schedule another check.
 */
export async function removeRemoteWorktree(
  runner: RemoteRunner,
  target: CleanupTarget,
  signal: AbortSignal,
): Promise<CleanupOutcome> {
  const session = String(target?.sourceSessionId ?? '')
  if (session.length === 0) {
    throw new HandoffFailure('INVALID_IDENTITY', 'The source Session identity is empty.')
  }
  try {
    const baseBranch = typeof target.baseBranch === 'string' && target.baseBranch.length > 0 ? target.baseBranch : null
    const baseCommit = String(target.baseCommit ?? '')
    const createdAt = target.createdAt
    if (baseBranch === null) {
      return retainedCleanup('WORKTREE_BASE_UNKNOWN', 'The worktree has no recorded base branch; the worktree was left in place.')
    }
    if (!/^[0-9a-f]{40,64}$/.test(baseCommit) || typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
      return retainedCleanup('WORKTREE_BASE_UNKNOWN', 'The recorded baseline of the worktree is incomplete; the worktree was left in place.')
    }
    const repoInput = normalizeRemotePath(target.repository ?? '')
    const worktreePath = normalizeRemotePath(target.worktreePath ?? '')
    const branch = String(target.branch ?? '')
    const shortId = shortSessionId(session)
    const { repository, physical, recordRoot } = await resolveRemoteRecordRoot(runner, repoInput, signal)
    if (branch !== `dsh/${shortId}`) {
      return retainedCleanup('WORKTREE_OWNERSHIP_UNVERIFIED', `The branch "${branch}" is not this Session's worktree branch; nothing was removed.`)
    }
    const allowed = [
      worktreeLocation(repoInput, shortId).worktreePath,
      worktreeLocation(repository, shortId).worktreePath,
      worktreeLocation(physical, shortId).worktreePath,
    ]
    if (!allowed.includes(worktreePath)) {
      return retainedCleanup('WORKTREE_OWNERSHIP_UNVERIFIED', `The path "${worktreePath}" is not this Session's worktree path; nothing was removed.`)
    }
    const recordDir = `${recordRoot}/${RECORD_CONTAINER}/${shortId}`
    const claimPath = `${recordDir}/${CLAIM_FILE}`
    const createdPath = `${recordDir}/${CREATED_FILE}`
    const basePath = `${recordDir}/${BASE_FILE}`
    const removedPath = `${recordDir}/${REMOVED_FILE}`
    const lockPath = `${recordDir}/${LOCK_FILE}`
    const container = `${recordRoot}/${RECORD_CONTAINER}`
    const expectedOwnership = ownershipRecord(session, repository, worktreePath, branch)
    const payload = JSON.stringify(expectedOwnership)
    const basePayload = JSON.stringify(
      worktreeBaseRecord(
        session,
        repository,
        worktreePath,
        branch,
        baseBranch,
        baseCommit,
        createdAt,
        target.execution ?? null,
      ),
    )
    const removedPayload = JSON.stringify(worktreeRemovedRecord({ sourceSessionId: session, repository, worktreePath, branch }))
    const nonce = scanNonce(session)
    const scanned = await run(runner, scanScript({ container, claimPath, createdPath, nonce }), signal)
    const scan = parseScan(scanned.stdout, nonce)
    if (scan.kind !== 'complete') {
      return retainedCleanup(
        'WORKTREE_RECORD_UNREADABLE',
        `The ownership records under "${container}" could not be read completely; nothing was removed.`,
      )
    }
    for (const record of scan.records) {
      const other = parseOwnershipRecord(record.text)
      if (!other) {
        return retainedCleanup(
          'WORKTREE_RECORD_UNREADABLE',
          `The ownership record at "${record.file}" is not a readable version ${RECORD_VERSION} record; nothing was removed.`,
        )
      }
      if (claimsThisTree(other, expectedOwnership)) {
        return retainedCleanup(
          'WORKTREE_RECORD_CONFLICT',
          `The ownership record at "${record.file}" already claims this worktree, its branch or this Session; nothing was removed.`,
        )
      }
    }
    const outcome = await run(
      runner,
      cleanupScript({
        repo: repoInput,
        worktreePath,
        branch,
        baseBranch,
        baseCommit,
        lockPath,
        claimPath,
        createdPath,
        basePath,
        removedPath,
        recordRoot,
        container,
        payload,
        basePayload,
        removedPayload,
        expected: scan.digest ?? '',
      }),
      signal,
    )
    return cleanupOutcome(outcome.stdout, target)
  } catch (error) {
    if (error instanceof HandoffFailure && error.code !== 'REMOTE_COMMAND_FAILED') {
      const code = error.code === 'REPO_MISMATCH' || error.code === 'WORKTREE_RECORD_LOCATION_UNUSABLE'
        ? 'WORKTREE_OWNERSHIP_UNVERIFIED'
        : error.code
      return retainedCleanup(code, error.message)
    }
    throw error
  }
}

/** The verified restore plan read from the remote records; nothing has been changed yet. */
export interface RestoreInspection {
  readonly target: CleanupTarget
  readonly repo: string
  readonly repository: string
  readonly physical: string
  readonly recordRoot: string
  readonly container: string
  readonly claimPath: string
  readonly createdPath: string
  readonly basePath: string
  readonly removedPath: string
  readonly lockPath: string
  readonly payload: string
  readonly basePayload: string
  /** The exact tombstone bytes when it exists, or null when an earlier restore already removed it. */
  readonly removedPayload: string | null
  readonly expected: string
}

/** The outcome of one restore stage: prepared, restored, or retained with the reason. */
export interface RestoreOutcome {
  readonly status: 'prepared' | 'restored' | 'retained'
  readonly reason: CleanupReason | null
}

function restoreRetained(code: string, message: string): RestoreOutcome {
  return { status: 'retained', reason: { code, message } }
}

/**
 * Read the remote records, baseline and tombstone of one removed worktree without changing
 * anything. The scan digest, the ownership identity and the baseline are validated with the same
 * fail-closed rules the cleanup uses; a missing tombstone is reported as a null removedPayload so
 * a retry can finish a restore whose tombstone was already deleted.
 */
export async function inspectRemoteRestore(
  runner: RemoteRunner,
  binding: WorktreeBinding,
  signal: AbortSignal,
): Promise<RestoreInspection> {
  const session = String(binding?.sourceSessionId ?? '')
  if (session.length === 0) {
    throw new HandoffFailure('INVALID_IDENTITY', 'The source Session identity is empty.')
  }
  const repoInput = normalizeRemotePath(binding?.repository ?? '')
  const worktreePath = normalizeRemotePath(binding?.worktreePath ?? '')
  const branch = String(binding?.branch ?? '')
  const shortId = shortSessionId(session)
  const { repository, physical, recordRoot } = await resolveRemoteRecordRoot(runner, repoInput, signal)
  if (branch !== `dsh/${shortId}`) {
    throw new HandoffFailure(
      'WORKTREE_OWNERSHIP_UNVERIFIED',
      `The branch "${branch}" is not this Session's worktree branch; the worktree was not restored.`,
    )
  }
  const allowed = [
    worktreeLocation(repoInput, shortId).worktreePath,
    worktreeLocation(repository, shortId).worktreePath,
    worktreeLocation(physical, shortId).worktreePath,
  ]
  if (!allowed.includes(worktreePath)) {
    throw new HandoffFailure(
      'WORKTREE_OWNERSHIP_UNVERIFIED',
      `The path "${worktreePath}" is not this Session's worktree path; the worktree was not restored.`,
    )
  }
  const recordDir = `${recordRoot}/${RECORD_CONTAINER}/${shortId}`
  const claimPath = `${recordDir}/${CLAIM_FILE}`
  const createdPath = `${recordDir}/${CREATED_FILE}`
  const basePath = `${recordDir}/${BASE_FILE}`
  const removedPath = `${recordDir}/${REMOVED_FILE}`
  const lockPath = `${recordDir}/${LOCK_FILE}`
  const container = `${recordRoot}/${RECORD_CONTAINER}`
  const expectedOwnership = ownershipRecord(session, repository, worktreePath, branch)
  const payload = JSON.stringify(expectedOwnership)
  const nonce = scanNonce(session)
  const scanned = await run(runner, scanScript({ container, claimPath, createdPath, nonce }), signal)
  const scan = parseScan(scanned.stdout, nonce)
  if (scan.kind !== 'complete') {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The ownership records under "${container}" could not be read completely; the worktree was not restored.`,
    )
  }
  for (const record of scan.records) {
    const other = parseOwnershipRecord(record.text)
    if (!other) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_UNREADABLE',
        `The ownership record at "${record.file}" is not a readable version ${RECORD_VERSION} record; the worktree was not restored.`,
      )
    }
    if (claimsThisTree(other, expectedOwnership)) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_CONFLICT',
        `The ownership record at "${record.file}" already claims this worktree, its branch or this Session; the worktree was not restored.`,
      )
    }
  }
  const read = await run(
    runner,
    restoreInspectScript({ claimPath, createdPath, basePath, removedPath }),
    signal,
  )
  const text = read.stdout
  const missing = (marker: string, code: string, message: string): never => {
    throw new HandoffFailure(code, message)
  }
  if (text.includes(RECORD_MARKERS.claimMissing)) {
    missing('WORKTREE_RECORD_MISSING', 'WORKTREE_RECORD_MISSING', `The ownership record at "${claimPath}" is missing; the worktree was not restored.`)
  }
  if (text.includes(RECORD_MARKERS.claimUnreadable)) {
    missing('WORKTREE_RECORD_UNREADABLE', 'WORKTREE_RECORD_UNREADABLE', `The ownership record at "${claimPath}" is unreadable; the worktree was not restored.`)
  }
  if (text.includes(RECORD_MARKERS.createdMissing)) {
    missing('WORKTREE_RECORD_MISSING', 'WORKTREE_RECORD_MISSING', `The creation record at "${createdPath}" is missing; the worktree was not restored.`)
  }
  if (text.includes(RECORD_MARKERS.createdUnreadable)) {
    missing('WORKTREE_RECORD_UNREADABLE', 'WORKTREE_RECORD_UNREADABLE', `The creation record at "${createdPath}" is unreadable; the worktree was not restored.`)
  }
  const claim = parseOwnershipRecord(between(text, RECORD_MARKERS.claim, RECORD_MARKERS.claimEnd))
  const created = parseOwnershipRecord(between(text, RECORD_MARKERS.createdFile, RECORD_MARKERS.createdEnd))
  if (!claim || !created || !sameRecord(claim, expectedOwnership) || !sameRecord(created, expectedOwnership)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_CONFLICT',
      `The records at "${recordDir}" do not match this Session, repository, path and branch; the worktree was not restored.`,
    )
  }
  if (text.includes(RECORD_MARKERS.baseMissing) || text.includes(RECORD_MARKERS.baseUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_BASE_UNKNOWN',
      `The baseline record at "${basePath}" is missing or unreadable; the worktree was not restored.`,
    )
  }
  const base = parseBaseRecord(between(text, RECORD_MARKERS.baseFile, RECORD_MARKERS.baseEnd))
  if (
    !base ||
    !sameIdentity(base, expectedOwnership) ||
    base.baseBranch === null ||
    base.baseBranch.length === 0 ||
    !/^[0-9a-f]{40,64}$/.test(base.baseCommit)
  ) {
    throw new HandoffFailure(
      'WORKTREE_BASE_UNKNOWN',
      `The baseline record at "${basePath}" does not name a verified base branch and commit; the worktree was not restored.`,
    )
  }
  let removedPayload: string | null
  if (text.includes(RECORD_MARKERS.restoreTombstoneMissing)) {
    removedPayload = null
  } else if (text.includes(RECORD_MARKERS.removedUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The removal tombstone at "${removedPath}" is unreadable; the worktree was not restored.`,
    )
  } else {
    const from = text.indexOf(RECORD_MARKERS.removedFile)
    const start = from + RECORD_MARKERS.removedFile.length
    const to = from < 0 ? -1 : text.indexOf(RECORD_MARKERS.removedEnd, start)
    const framed = from >= 0 && to >= 0 ? text.slice(start, to) : ''
    const content = framed.endsWith('@') ? framed.slice(0, -1) : ''
    if (content.length === 0 || content !== content.trim()) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_UNREADABLE',
        `The removal tombstone at "${removedPath}" is damaged; the worktree was not restored.`,
      )
    }
    const tombstone = parseRemovedRecord(content)
    if (!tombstone || !sameIdentity(tombstone, expectedOwnership)) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_CONFLICT',
        `The removal tombstone at "${removedPath}" does not match this worktree; the worktree was not restored.`,
      )
    }
    removedPayload = content
  }
  const basePayload = JSON.stringify(
    worktreeBaseRecord(
      session,
      repository,
      worktreePath,
      branch,
      base.baseBranch,
      base.baseCommit,
      base.createdAt,
      base.execution ?? null,
    ),
  )
  return {
    target: {
      sourceSessionId: session,
      repository,
      worktreePath,
      branch,
      baseBranch: base.baseBranch,
      baseCommit: base.baseCommit,
      createdAt: base.createdAt,
      ...(base.execution ? { execution: base.execution } : {}),
    },
    repo: repoInput,
    repository,
    physical,
    recordRoot,
    container,
    claimPath,
    createdPath,
    basePath,
    removedPath,
    lockPath,
    payload,
    basePayload,
    removedPayload,
    expected: scan.digest ?? '',
  }
}

function restoreOutcome(stdout: string): RestoreOutcome {
  const has = (marker: string): boolean => stdout.includes(marker)
  if (has(RECORD_MARKERS.flockMissing) || has(RECORD_MARKERS.lockFailed)) {
    return restoreRetained('WORKTREE_LOCK_UNAVAILABLE', 'The restore lock could not be held on the remote host; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.locked)) {
    return restoreRetained('WORKTREE_LOCKED', 'Another operation holds the record lock; the worktree was not restored. Try again once it finishes.')
  }
  if (
    has(RECORD_MARKERS.claimUnreadable) ||
    has(RECORD_MARKERS.createdUnreadable) ||
    has(RECORD_MARKERS.baseUnreadable) ||
    has(RECORD_MARKERS.removedUnreadable) ||
    has(RECORD_MARKERS.recoverScanFailed)
  ) {
    return restoreRetained('WORKTREE_RECORD_UNREADABLE', 'An ownership record of the worktree is missing, damaged or unreadable; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.claimMissing) || has(RECORD_MARKERS.createdMissing) || has(RECORD_MARKERS.baseMissing)) {
    return restoreRetained('WORKTREE_RECORD_MISSING', 'An ownership record of the worktree is missing; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.claimMismatch) || has(RECORD_MARKERS.createdMismatch) || has(RECORD_MARKERS.removedConflict)) {
    return restoreRetained('WORKTREE_RECORD_CONFLICT', 'The records or tombstone do not match this worktree; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.scanUnverifiable)) {
    return restoreRetained('WORKTREE_SCAN_UNAVAILABLE', 'The remote host cannot verify the ownership records (no cksum(1)); the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.recordsChanged)) {
    return restoreRetained('WORKTREE_RECORDS_CHANGED', 'The ownership records changed while the restore was prepared; the worktree was not restored. Try again.')
  }
  if (has(RECORD_MARKERS.restoreTombstoneMissing) || has(RECORD_MARKERS.restoreTombstoneFailed)) {
    return restoreRetained('WORKTREE_RECORD_UNWRITTEN', 'The removal tombstone could not be cleared; the worktree is kept and the restore can be retried.')
  }
  if (has(RECORD_MARKERS.baseUnknown) || has(RECORD_MARKERS.branchMissing)) {
    return restoreRetained('WORKTREE_BASE_UNKNOWN', 'The baseline branch, commit or record of the worktree cannot be verified; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.restoreConflict) || has(RECORD_MARKERS.recoverCommon)) {
    return restoreRetained('WORKTREE_RESTORE_CONFLICT', 'The path or branch of the worktree is occupied by something else; the worktree was not restored.')
  }
  if (
    has(RECORD_MARKERS.restoreUnverified) ||
    has(RECORD_MARKERS.recoverTreeCount) ||
    has(RECORD_MARKERS.recoverBranchElsewhere) ||
    has(RECORD_MARKERS.cleanupStatusFailed)
  ) {
    return restoreRetained('WORKTREE_OWNERSHIP_UNVERIFIED', 'An existing worktree could not be verified as this Session\'s clean tree on its branch at the recorded baseline; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.cleanupDirty)) {
    return restoreRetained('WORKTREE_DIRTY', 'The worktree has uncommitted changes; the worktree was not restored or changed.')
  }
  if (has(RECORD_MARKERS.cleanupInUse)) {
    return restoreRetained('WORKTREE_IN_USE', 'The worktree is locked by Git; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.restoreAddFailed) || has(RECORD_MARKERS.restoreFailed)) {
    return restoreRetained('WORKTREE_RESTORE_FAILED', 'git worktree add refused to restore the worktree; the worktree was not restored.')
  }
  if (has(RECORD_MARKERS.restored)) {
    return { status: 'restored', reason: null }
  }
  if (has(RECORD_MARKERS.restoreReady)) {
    return { status: 'prepared', reason: null }
  }
  return restoreRetained('WORKTREE_RESTORE_UNCONFIRMED', 'The remote restore reported no known outcome; the worktree was not restored.')
}

/** Recreate missing worktree state from the recorded baseline, reattach a retained branch, or verify an exact own tree. */
export async function prepareRemoteWorktreeRestore(
  runner: RemoteRunner,
  plan: RestoreInspection,
  signal: AbortSignal,
): Promise<RestoreOutcome> {
  if (plan.removedPayload === null) {
    return restoreRetained('WORKTREE_RESTORE_UNCONFIRMED', 'The removal tombstone is missing; the worktree was not restored.')
  }
  const result = await run(
    runner,
    restoreScript({
      mode: 'prepare',
      repo: plan.repo,
      worktreePath: plan.target.worktreePath,
      branch: plan.target.branch,
      baseBranch: plan.target.baseBranch ?? '',
      baseCommit: plan.target.baseCommit,
      lockPath: plan.lockPath,
      claimPath: plan.claimPath,
      createdPath: plan.createdPath,
      basePath: plan.basePath,
      removedPath: plan.removedPath,
      recordRoot: plan.recordRoot,
      container: plan.container,
      payload: plan.payload,
      basePayload: plan.basePayload,
      removedPayload: plan.removedPayload,
      expected: plan.expected,
    }),
    signal,
  )
  return restoreOutcome(result.stdout)
}

/** Verify, without changing anything, an exact own tree left by an interrupted restore whose tombstone is gone. */
export async function verifyRemoteWorktreeRestore(
  runner: RemoteRunner,
  plan: RestoreInspection,
  signal: AbortSignal,
): Promise<RestoreOutcome> {
  if (plan.removedPayload !== null) {
    return restoreRetained('WORKTREE_RECORD_CONFLICT', 'The removal tombstone still exists; the worktree was not restored.')
  }
  const result = await run(
    runner,
    restoreScript({
      mode: 'verify',
      repo: plan.repo,
      worktreePath: plan.target.worktreePath,
      branch: plan.target.branch,
      baseBranch: plan.target.baseBranch ?? '',
      baseCommit: plan.target.baseCommit,
      lockPath: plan.lockPath,
      claimPath: plan.claimPath,
      createdPath: plan.createdPath,
      basePath: plan.basePath,
      removedPath: plan.removedPath,
      recordRoot: plan.recordRoot,
      container: plan.container,
      payload: plan.payload,
      basePayload: plan.basePayload,
      removedPayload: '',
      expected: plan.expected,
    }),
    signal,
  )
  return restoreOutcome(result.stdout)
}

/** Delete the tombstone after verifying the records and the exact clean own tree under the lock. */
export async function commitRemoteWorktreeRestore(
  runner: RemoteRunner,
  plan: RestoreInspection,
  signal: AbortSignal,
): Promise<RestoreOutcome> {
  if (plan.removedPayload === null) {
    return restoreRetained('WORKTREE_RESTORE_UNCONFIRMED', 'The removal tombstone is already missing; nothing was committed.')
  }
  const result = await run(
    runner,
    restoreScript({
      mode: 'commit',
      repo: plan.repo,
      worktreePath: plan.target.worktreePath,
      branch: plan.target.branch,
      baseBranch: plan.target.baseBranch ?? '',
      baseCommit: plan.target.baseCommit,
      lockPath: plan.lockPath,
      claimPath: plan.claimPath,
      createdPath: plan.createdPath,
      basePath: plan.basePath,
      removedPath: plan.removedPath,
      recordRoot: plan.recordRoot,
      container: plan.container,
      payload: plan.payload,
      basePayload: plan.basePayload,
      removedPayload: plan.removedPayload,
      expected: plan.expected,
    }),
    signal,
  )
  return restoreOutcome(result.stdout)
}

/**
 * Create the worktree of one source Session beside the repository, or confirm the one an earlier
 * attempt of the same Session created. Ownership comes from a private record in the repository's
 * own git directory, written before the worktree and never backfilled: a tree without a confirmed
 * record, a record of another Session and every unverifiable collision are refused and left in place.
 */
export interface EnsureWorktreeOptions {
  /** The branch to base the worktree on; empty means the attached branch of the source checkout. */
  readonly baseBranch?: string | null
  /** Initialize the submodules of the new worktree before its creation record is published. */
  readonly submodules?: boolean
  /** The execution snapshot frozen into the baseline record; validated before anything runs. */
  readonly execution?: ExecutionRef | null
  /** Include the verified repository and baseline in the result. */
  readonly reportBaseline?: boolean
  /**
   * The observer of real preparation/checkout/submodule boundaries. A throwing observer never
   * changes the creation outcome; it is called at the boundary the Host actually observed.
   */
  readonly onStage?: (stage: WorktreeStage, state: WorktreeStageState, reason?: string) => void
}

export function ensureRemoteWorktree(
  runner: RemoteRunner,
  repoPath: string,
  sourceSessionId: string,
  signal: AbortSignal,
  options: EnsureWorktreeOptions & { readonly reportBaseline: true },
): Promise<WorktreeDetails>
export function ensureRemoteWorktree(
  runner: RemoteRunner,
  repoPath: string,
  sourceSessionId: string,
  signal: AbortSignal,
  options?: EnsureWorktreeOptions & { readonly reportBaseline?: false },
): Promise<WorktreeResult>
export async function ensureRemoteWorktree(
  runner: RemoteRunner,
  repoPath: string,
  sourceSessionId: string,
  signal: AbortSignal,
  options: EnsureWorktreeOptions = {},
): Promise<WorktreeResult | WorktreeDetails> {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new HandoffFailure('SETTINGS_INVALID', 'The worktree options must be an object.')
  }
  const requestedBase = options.baseBranch
  if (requestedBase !== undefined && requestedBase !== null && typeof requestedBase !== 'string') {
    throw new HandoffFailure('SETTINGS_INVALID', 'The configured base branch must be a string.')
  }
  const configuredBaseBranch = typeof requestedBase === 'string' && requestedBase.length > 0 ? requestedBase : ''
  if (configuredBaseBranch.length > 0 && parseSettingsPatch({ baseBranch: configuredBaseBranch }) === null) {
    throw new HandoffFailure('SETTINGS_INVALID', 'The configured base branch is not a usable branch name.')
  }
  if (options.submodules !== undefined && typeof options.submodules !== 'boolean') {
    throw new HandoffFailure('SETTINGS_INVALID', 'The submodule setting must be a boolean.')
  }
  const submodules = options.submodules === true
  const execution =
    options.execution === undefined || options.execution === null ? null : assertExecutionSnapshot(options.execution)
  const reportBaseline = options.reportBaseline === true
  const onStage = typeof options.onStage === 'function' ? options.onStage : null
  const emitStage = (stage: WorktreeStage, state: WorktreeStageState, reason?: string): void => {
    if (!onStage) return
    try {
      onStage(stage, state, reason)
    } catch {
      /* progress reporting is best-effort and never changes the creation outcome */
    }
  }
  const session = String(sourceSessionId ?? '')
  if (session.length === 0) {
    throw new HandoffFailure('INVALID_IDENTITY', 'The source Session identity is empty.')
  }
  const shortId = shortSessionId(session)
  const repo = normalizeRemotePath(repoPath)
  const { worktreePath, branch } = worktreeLocation(repo, shortId)
  const identity = await readDirectoryIdentity(runner, repo, signal)
  if (!identity || (identity.top !== repo && identity.top !== identity.physical)) {
    throw new HandoffFailure(
      'REPO_MISMATCH',
      `The remote repository root is "${identity?.top ?? 'unknown'}", not "${repo}".`,
    )
  }
  const repository = identity.top
  const common = await run(runner, `git -C ${shq(repo)} rev-parse --git-common-dir`, signal)
  const reported = normalizeRemotePath(firstLine(common.stdout))
  const recordRoot = reported.startsWith('/') ? reported : normalizeRemotePath(`${repo}/${reported}`)
  if (reported.length === 0 || !recordRoot.startsWith('/')) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_LOCATION_UNUSABLE',
      `The repository reports no absolute git directory ("${reported}").`,
    )
  }
  const recordDir = `${recordRoot}/${RECORD_CONTAINER}/${shortId}`
  const claimPath = `${recordDir}/${CLAIM_FILE}`
  const createdPath = `${recordDir}/${CREATED_FILE}`
  const basePath = `${recordDir}/${BASE_FILE}`
  const lockPath = `${recordDir}/${LOCK_FILE}`
  const expected = ownershipRecord(session, repository, worktreePath, branch)
  const payload = JSON.stringify(expected)
  const state = await run(
    runner,
    [
      `if ! command -v flock >/dev/null 2>&1; then printf '${RECORD_MARKERS.flockMissing}'; fi`,
      `if [ -f ${shq(claimPath)} ]; then printf '${RECORD_MARKERS.claim}'; cat ${shq(claimPath)} 2>/dev/null; printf '${RECORD_MARKERS.claimEnd}'; fi`,
      `if [ -f ${shq(createdPath)} ]; then printf '${RECORD_MARKERS.createdFile}'; cat ${shq(createdPath)} 2>/dev/null; printf '${RECORD_MARKERS.createdEnd}'; fi`,
      `if [ -e ${shq(lockPath)} ] && ! flock -n ${shq(lockPath)} -c true 2>/dev/null; then printf '${RECORD_MARKERS.lockHeld}'; else printf '${RECORD_MARKERS.lockFree}'; fi`,
    ].join('; '),
    signal,
  )
  const listed = await run(runner, `git -C ${shq(repo)} worktree list --porcelain`, signal)
  const entries = parseWorktreeList(listed.stdout)
  const existing = entries.find((entry) => normalizeRemotePath(entry.path) === worktreePath)
  const elsewhere = entries.some(
    (entry) => normalizeRemotePath(entry.path) !== worktreePath && entry.branch === branch,
  )
  let occupied = false
  let branchExists = false
  if (!existing) {
    const pathProbe = await run(
      runner,
      `if [ -e ${shq(worktreePath)} ]; then printf '${PATH_MARKER}'; fi`,
      signal,
    )
    occupied = pathProbe.stdout.includes(PATH_MARKER)
    const branchProbe = await run(
      runner,
      `if git -C ${shq(repo)} show-ref --verify --quiet ${shq(`refs/heads/${branch}`)}; then printf '${BRANCH_MARKER}'; fi`,
      signal,
    )
    branchExists = branchProbe.stdout.includes(BRANCH_MARKER)
  }
  if (state.stdout.includes(RECORD_MARKERS.flockMissing)) {
    throw new HandoffFailure(
      'WORKTREE_LOCK_UNAVAILABLE',
      'The remote host has no flock(1), so the creation lock cannot be held; nothing was changed.',
    )
  }
  const claimText = between(state.stdout, RECORD_MARKERS.claim, RECORD_MARKERS.claimEnd)
  const claim = parseOwnershipRecord(claimText)
  const createdText = between(state.stdout, RECORD_MARKERS.createdFile, RECORD_MARKERS.createdEnd)
  const lockHeld = state.stdout.includes(RECORD_MARKERS.lockHeld)
  const hasRecord = claimText !== null || createdText !== null
  let reuse = false

  if (!hasRecord) {
    if (existing) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_MISSING',
        `A worktree exists at "${worktreePath}" without an ownership record; nothing was changed.`,
      )
    }
    if (occupied) {
      throw new HandoffFailure(
        'WORKTREE_PATH_OCCUPIED',
        `The path "${worktreePath}" exists without being a worktree of this repository; nothing was changed.`,
      )
    }
    if (branchExists) {
      throw new HandoffFailure(
        'WORKTREE_BRANCH_UNVERIFIED',
        `The branch "${branch}" exists without a worktree, so its owner cannot be verified; nothing was changed.`,
      )
    }
    const claimed = await run(runner, claimScript(recordDir, claimPath, payload), signal)
    if (claimed.stdout.includes(RECORD_MARKERS.claimTaken)) {
      const reread = await run(
        runner,
        `if [ -f ${shq(claimPath)} ]; then printf '${RECORD_MARKERS.claim}'; cat ${shq(claimPath)} 2>/dev/null; printf '${RECORD_MARKERS.claimEnd}'; fi`,
        signal,
      )
      const published = parseOwnershipRecord(
        between(reread.stdout, RECORD_MARKERS.claim, RECORD_MARKERS.claimEnd),
      )
      if (!published) {
        throw new HandoffFailure(
          'WORKTREE_RECORD_UNREADABLE',
          `The ownership record at "${claimPath}" is missing or unreadable; nothing was changed.`,
        )
      }
      if (!sameRecord(published, expected)) {
        throw new HandoffFailure(
          'WORKTREE_RECORD_CONFLICT',
          `Another Session claimed the record "${recordDir}" first; nothing was changed.`,
        )
      }
    } else if (!claimed.stdout.includes(RECORD_MARKERS.claimed)) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_UNWRITTEN',
        `The ownership record at "${recordDir}" could not be written; nothing was changed.`,
      )
    }
  } else {
    if (!claim) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_UNREADABLE',
        `The ownership record at "${claimPath}" is missing or unreadable; nothing was changed.`,
      )
    }
    if (!sameRecord(claim, expected)) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_CONFLICT',
        `The ownership record at "${recordDir}" belongs to another Session or repository; nothing was changed.`,
      )
    }
    if (lockHeld) {
      throw new HandoffFailure(
        'WORKTREE_LOCKED',
        `Another operation holds the lock "${lockPath}"; nothing was changed. Try again once it finishes.`,
      )
    }
    if (createdText !== null) {
      const created = parseOwnershipRecord(createdText)
      if (!created) {
        throw new HandoffFailure(
          'WORKTREE_RECORD_UNREADABLE',
          `The creation record at "${createdPath}" is unreadable; nothing was changed.`,
        )
      }
      if (!sameRecord(created, expected)) {
        throw new HandoffFailure(
          'WORKTREE_RECORD_CONFLICT',
          `The creation record at "${createdPath}" does not match this Session; nothing was changed.`,
        )
      }
      if (!existing) {
        throw new HandoffFailure(
          'WORKTREE_RECORD_MISMATCH',
          `The creation record claims a worktree at "${worktreePath}" that no longer exists; nothing was changed.`,
        )
      }
      if (existing.branch !== branch || elsewhere) {
        throw new HandoffFailure(
          'WORKTREE_OWNERSHIP_UNVERIFIED',
          `The worktree at "${worktreePath}" is not this Session's own tree; nothing was changed.`,
        )
      }
      const tree = await readDirectoryIdentity(runner, worktreePath, signal)
      if (!tree || (tree.top !== worktreePath && tree.top !== tree.physical)) {
        throw new HandoffFailure(
          'WORKTREE_OWNERSHIP_UNVERIFIED',
          `The path "${worktreePath}" is no worktree root of this repository; nothing was changed.`,
        )
      }
      reuse = true
    } else {
      if (existing && existing.branch !== branch) {
        throw new HandoffFailure(
          'WORKTREE_OWNERSHIP_UNVERIFIED',
          `The worktree at "${worktreePath}" is not on this Session's branch; nothing was changed.`,
        )
      }
      if (elsewhere) {
        throw new HandoffFailure(
          'WORKTREE_OWNERSHIP_UNVERIFIED',
          `Another worktree already holds the branch "${branch}"; nothing was changed.`,
        )
      }
      if (occupied) {
        throw new HandoffFailure(
          'WORKTREE_PATH_OCCUPIED',
          `The path "${worktreePath}" exists without being a worktree of this repository; nothing was changed.`,
        )
      }
      if (branchExists) {
        throw new HandoffFailure(
          'WORKTREE_BRANCH_UNVERIFIED',
          `The branch "${branch}" exists without a worktree, so its owner cannot be verified; nothing was changed.`,
        )
      }
    }
  }

  const nonce = scanNonce(session)
  const scanned = await run(
    runner,
    scanScript({
      container: `${recordRoot}/${RECORD_CONTAINER}`,
      claimPath,
      createdPath,
      nonce,
    }),
    signal,
  )
  const scan = parseScan(scanned.stdout, nonce)
  if (scan.kind !== 'complete') {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The ownership records under "${recordRoot}/${RECORD_CONTAINER}" could not be read completely; no worktree was created or changed.`,
    )
  }
  for (const record of scan.records) {
    const other = parseOwnershipRecord(record.text)
    if (!other) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_UNREADABLE',
        `The ownership record at "${record.file}" is not a readable version ${RECORD_VERSION} record; no worktree was created or changed.`,
      )
    }
    if (claimsThisTree(other, expected)) {
      throw new HandoffFailure(
        'WORKTREE_RECORD_CONFLICT',
        `The ownership record at "${record.file}" already claims this worktree, its branch or this Session; no worktree was created or changed.`,
      )
    }
  }
  if (reuse) {
    const result: WorktreeResult = { worktreePath, branch, created: false }
    const finishReuse = <T extends WorktreeResult>(value: T): T => {
      emitStage('prepare', 'done')
      emitStage('checkout', 'skipped', 'already-created')
      emitStage('submodules', 'skipped', submodules ? 'already-created' : 'disabled')
      return value
    }
    if (!reportBaseline) return finishReuse(result)
    const stored = await run(runner, inspectScript({ claimPath, createdPath, basePath }), signal)
    const baseline = parseBaseRecord(between(stored.stdout, RECORD_MARKERS.baseFile, RECORD_MARKERS.baseEnd))
    const verified = baseline && sameIdentity(baseline, expected) ? baseline : null
    const details: WorktreeDetails = {
      ...result,
      repository,
      baseBranch: verified?.baseBranch ?? null,
      baseCommit: verified?.baseCommit ?? null,
      execution: verified?.execution ?? execution,
    }
    return finishReuse(details)
  }

  const headCommand =
    configuredBaseBranch.length > 0
      ? `bc=$(git -C ${shq(repo)} rev-parse --verify ${shq(`refs/heads/${configuredBaseBranch}^{commit}`)} 2>/dev/null) || bc=; printf '${RECORD_MARKERS.baseBranch}%s${RECORD_MARKERS.baseCommit}%s' ${shq(configuredBaseBranch)} "$bc"`
      : `bb=$(git -C ${shq(repo)} symbolic-ref --quiet --short HEAD 2>/dev/null) || bb=; bc=$(git -C ${shq(repo)} rev-parse --verify HEAD 2>/dev/null) || bc=; printf '${RECORD_MARKERS.baseBranch}%s${RECORD_MARKERS.baseCommit}%s' "$bb" "$bc"`
  const head = await run(
    runner,
    headCommand,
    signal,
  )
  const baseBranchText = between(head.stdout, RECORD_MARKERS.baseBranch, RECORD_MARKERS.baseCommit)
  const baseCommitText = between(head.stdout, RECORD_MARKERS.baseCommit, OK_MARKER)
  const baseBranchValue =
    configuredBaseBranch.length > 0
      ? configuredBaseBranch
      : typeof baseBranchText === 'string' && baseBranchText.length > 0
        ? baseBranchText
        : null
  const baseCommitValue = typeof baseCommitText === 'string' ? baseCommitText : ''
  const baseReady = /^[0-9a-f]{40,64}$/.test(baseCommitValue)
  if (baseBranchValue === null) {
    throw new HandoffFailure(
      'SOURCE_BRANCH_UNRESOLVED',
      'The source checkout is not on an attached branch and no base branch is configured; no worktree was created.',
    )
  }
  if (!baseReady) {
    throw new HandoffFailure(
      'SOURCE_BRANCH_UNRESOLVED',
      `The base branch "${baseBranchValue}" does not resolve to a commit; no worktree was created.`,
    )
  }
  const basePayload = baseReady
    ? JSON.stringify(
        worktreeBaseRecord(
          session,
          repository,
          worktreePath,
          branch,
          baseBranchValue,
          baseCommitValue,
          Date.now(),
          execution,
        ),
      )
    : ''

  emitStage('prepare', 'done')
  emitStage('checkout', 'running')
  const outcome = await run(
    runner,
    operationScript({
      repo,
      worktreePath,
      branch,
      lockPath,
      claimPath,
      createdPath,
      basePath,
      basePayload,
      baseBranch: baseBranchValue ?? '',
      baseCommit: baseReady ? baseCommitValue : '',
      baseFromBranch: configuredBaseBranch.length > 0,
      submodules,
      recordRoot,
      container: `${recordRoot}/${RECORD_CONTAINER}`,
      payload,
      nonce,
      expected: scan.digest ?? '',
    }),
    signal,
  )
  const parsedOutcome = parseSubmoduleFailure(outcome.stdout)
  const text = parsedOutcome.text
  if (text.includes(RECORD_MARKERS.created)) {
    emitStage('checkout', 'done')
    if (submodules) emitStage('submodules', 'done')
    else emitStage('submodules', 'skipped', 'disabled')
  } else if (text.includes(RECORD_MARKERS.recovered)) {
    emitStage('checkout', 'skipped', 'already-created')
    if (submodules) emitStage('submodules', 'done')
    else emitStage('submodules', 'skipped', 'disabled')
  } else if (text.includes(RECORD_MARKERS.reused)) {
    emitStage('checkout', 'skipped', 'already-created')
    emitStage('submodules', 'skipped', submodules ? 'already-created' : 'disabled')
  } else if (text.includes(RECORD_MARKERS.submoduleFailed)) {
    emitStage('checkout', 'done')
    emitStage('submodules', 'failed')
  }
  const finish = (created: boolean): WorktreeResult | WorktreeDetails => {
    const result: WorktreeResult = { worktreePath, branch, created }
    if (!reportBaseline) return result
    const details: WorktreeDetails = {
      ...result,
      repository,
      baseBranch: baseBranchValue,
      baseCommit: baseCommitValue,
      execution,
    }
    return details
  }
  if (text.includes(RECORD_MARKERS.created)) return finish(true)
  if (text.includes(RECORD_MARKERS.recovered) || text.includes(RECORD_MARKERS.reused)) {
    return finish(false)
  }
  if (text.includes(RECORD_MARKERS.flockMissing) || text.includes(RECORD_MARKERS.lockFailed)) {
    throw new HandoffFailure(
      'WORKTREE_LOCK_UNAVAILABLE',
      `The creation lock "${lockPath}" could not be held on the remote host; nothing was changed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.locked)) {
    throw new HandoffFailure(
      'WORKTREE_LOCKED',
      `Another operation holds the lock "${lockPath}"; nothing was changed. Try again once it finishes.`,
    )
  }
  if (text.includes(RECORD_MARKERS.recordsChanged)) {
    throw new HandoffFailure(
      'WORKTREE_RECORDS_CHANGED',
      `The ownership records under "${recordRoot}/${RECORD_CONTAINER}" changed while the operation was prepared; no worktree was created or changed. Try again.`,
    )
  }
  if (text.includes(RECORD_MARKERS.scanUnverifiable)) {
    throw new HandoffFailure(
      'WORKTREE_SCAN_UNAVAILABLE',
      'The remote host cannot verify that the ownership records are unchanged (no cksum(1)); no worktree was created or changed.',
    )
  }
  if (text.includes(RECORD_MARKERS.createdUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The creation record at "${createdPath}" is damaged; nothing was changed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.claimUnreadable)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The ownership claim at "${claimPath}" is missing or unreadable; nothing was changed.`,
    )
  }
  if (
    text.includes(RECORD_MARKERS.claimMismatch) ||
    text.includes(RECORD_MARKERS.createdMismatch)
  ) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_CONFLICT',
      `The records at "${recordDir}" belong to another Session or tree; nothing was changed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.recoverScanFailed)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNREADABLE',
      `The records under "${recordRoot}/${RECORD_CONTAINER}" could not be read; nothing was changed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.pathTaken)) {
    throw new HandoffFailure(
      'WORKTREE_PATH_OCCUPIED',
      `The path "${worktreePath}" is occupied without being this Session's worktree; nothing was changed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.branchTaken)) {
    throw new HandoffFailure(
      'WORKTREE_BRANCH_UNVERIFIED',
      `The branch "${branch}" appeared during the operation; nothing was changed.`,
    )
  }
  if (
    text.includes(RECORD_MARKERS.recoverTreeCount) ||
    text.includes(RECORD_MARKERS.recoverBranchElsewhere) ||
    text.includes(RECORD_MARKERS.recoverCommon)
  ) {
    throw new HandoffFailure(
      'WORKTREE_OWNERSHIP_UNVERIFIED',
      `The worktree at "${worktreePath}" could not be verified as this Session's own tree; nothing was changed.`,
    )
  }
  if (text.includes(RECORD_MARKERS.baseChanged)) {
    throw new HandoffFailure(
      'WORKTREE_BASE_CHANGED',
      `The base branch of the worktree at "${worktreePath}" changed while it was prepared; nothing was created. Try again.`,
    )
  }
  if (text.includes(RECORD_MARKERS.baseUnknown)) {
    throw new HandoffFailure(
      'WORKTREE_BASE_UNKNOWN',
      `The baseline record at "${basePath}" is unreadable or does not match this worktree; nothing was created.`,
    )
  }
  if (text.includes(RECORD_MARKERS.addFailed)) {
    throw new HandoffFailure(
      'WORKTREE_ADD_FAILED',
      `The remote host refused to create the worktree at "${worktreePath}"; nothing was recorded.`,
    )
  }
  if (text.includes(RECORD_MARKERS.addUnverified)) {
    throw new HandoffFailure(
      'WORKTREE_UNCONFIRMED',
      `The worktree at "${worktreePath}" could not be verified as this Session's own tree; it was left in place.`,
    )
  }
  if (text.includes(RECORD_MARKERS.submoduleFailed)) {
    const detail = parsedOutcome.detail
    throw new HandoffFailure(
      'WORKTREE_SUBMODULE_FAILED',
      `The submodules of the worktree at "${worktreePath}" could not be initialized; its creation record was not written.${detail === '' ? '' : `\n${detail}`}`,
    )
  }
  if (text.includes(RECORD_MARKERS.recordFailed)) {
    throw new HandoffFailure(
      'WORKTREE_RECORD_UNWRITTEN',
      `The creation record at "${createdPath}" could not be written; the worktree was left in place.`,
    )
  }
  throw new HandoffFailure(
    'WORKTREE_UNCONFIRMED',
    'The remote creation reported no known outcome; nothing was claimed.',
  )
}
