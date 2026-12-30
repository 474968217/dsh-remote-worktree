/**
 * Plugin-owned worktree settings: one profile file with a global layer and per-workspace layers.
 * The plugin deliberately does not use the Host config service; these settings are plugin data
 * and keeping them in the profile directory avoids a runtime dependency. A missing file means
 * defaults. A damaged file, an unknown version, or any unknown field makes the store unavailable
 * and is never overwritten, so a hand-edited file with a typo cannot be erased.
 */

import { HandoffFailure } from './remote.js'
import type {
  ExecutionMode,
  PartialWorktreeSettings,
  SettingsFile,
  SettingsScope,
  WorktreeSettingKey,
  WorktreeSettings,
} from './types.js'

export const SETTINGS_VERSION = 1
export const SETTINGS_DIR = 'dsh-remote-worktree'
export const SETTINGS_FILE = 'settings.json'
export const EXECUTION_MODES: readonly ExecutionMode[] = ['auto', 'dsh-remote', 'ssh']

/** One SSH config alias only: no user@host, path, whitespace, control character, or leading '-'. */
export const SSH_ALIAS_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/

/** The largest accepted retention quota in GiB. */
export const MAX_QUOTA_GIB = 1048576

export const DEFAULT_WORKTREE_SETTINGS: WorktreeSettings = Object.freeze({
  executionMode: 'auto' as const,
  sshAlias: '',
  submodules: false,
  baseBranch: '',
  archiveCleanup: true,
  quotaGiB: 0,
  localMirrorQuotaGiB: 0,
  localMirrorCleanup: false,
})

const SETTING_KEYS: readonly string[] = [
  'executionMode',
  'sshAlias',
  'submodules',
  'baseBranch',
  'archiveCleanup',
  'quotaGiB',
  'localMirrorQuotaGiB',
  'localMirrorCleanup',
]
const SETTINGS_FILE_KEYS: readonly string[] = ['version', 'revision', 'global', 'workspaces']
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_WORKSPACE_ID_LENGTH = 256
const MAX_BASE_BRANCH_LENGTH = 255
const SETTINGS_UNAVAILABLE_MESSAGE =
  'The worktree settings are unavailable, so settings cannot be read or changed.'

interface SettingsPatch {
  executionMode?: ExecutionMode
  sshAlias?: string
  submodules?: boolean
  baseBranch?: string
  archiveCleanup?: boolean
  quotaGiB?: number
  localMirrorQuotaGiB?: number
  localMirrorCleanup?: boolean
}

export interface SettingsMutationOptions {
  /** Reject the write with SETTINGS_CONFLICT unless the stored revision matches this value. */
  readonly expectedRevision?: number
}

export interface WorkspaceSettingsChanges {
  /** Workspace layer fields to set in this mutation. */
  readonly patch?: PartialWorktreeSettings
  /** Workspace layer fields to remove in this mutation; must not overlap with the patch. */
  readonly clear?: readonly WorktreeSettingKey[]
}

export interface ResolvedSettings {
  readonly settings: WorktreeSettings
  readonly scope: SettingsScope
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function serviceOf(ctx: any, name: string): any {
  try {
    if (typeof ctx?.get !== 'function') return undefined
    return ctx.get(name)
  } catch {
    return undefined
  }
}

export function isValidSshAlias(value: unknown): value is string {
  return typeof value === 'string' && SSH_ALIAS_PATTERN.test(value)
}

/** A retention quota is 0 (disabled) or a positive integer number of GiB up to MAX_QUOTA_GIB. */
export function isValidQuotaGiB(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_QUOTA_GIB
}

function isValidRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isValidWorkspaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORKSPACE_ID_LENGTH &&
    value.trim() === value &&
    !/[\s\x00-\x1f\x7f]/.test(value) &&
    !value.includes('/') &&
    !value.includes('\\') &&
    value !== '.' &&
    value !== '..' &&
    !UNSAFE_OBJECT_KEYS.has(value)
  )
}

function isValidBaseBranch(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_BASE_BRANCH_LENGTH) return false
  if (value.length === 0) return true
  if (/[\x00-\x1f\x7f]/.test(value)) return false
  if (/^\s|\s$/.test(value)) return false
  if (value.startsWith('-') || value.startsWith('/') || value.startsWith('.')) return false
  if (value.endsWith('/') || value.endsWith('.') || value.endsWith('.lock')) return false
  if (value.includes('..') || value.includes('//') || value.includes('@{')) return false
  if (value === '@') return false
  if (/[~^:?*\[\\\s]/.test(value)) return false
  return !value.split('/').some((part) => part.length === 0 || part.startsWith('.'))
}

/** Parse one settings patch; any unknown key or wrong-typed value returns null. */
export function parseSettingsPatch(value: unknown): PartialWorktreeSettings | null {
  if (!isObject(value)) return null
  for (const key of Object.keys(value)) {
    if (!SETTING_KEYS.includes(key)) return null
  }
  const patch: SettingsPatch = {}
  if (hasOwn(value, 'executionMode')) {
    const mode = value.executionMode
    if (typeof mode !== 'string' || !(EXECUTION_MODES as readonly string[]).includes(mode)) return null
    patch.executionMode = mode as ExecutionMode
  }
  if (hasOwn(value, 'sshAlias')) {
    const alias = value.sshAlias
    if (typeof alias !== 'string') return null
    if (alias !== '' && !isValidSshAlias(alias)) return null
    patch.sshAlias = alias
  }
  if (hasOwn(value, 'submodules')) {
    if (typeof value.submodules !== 'boolean') return null
    patch.submodules = value.submodules
  }
  if (hasOwn(value, 'baseBranch')) {
    if (!isValidBaseBranch(value.baseBranch)) return null
    patch.baseBranch = value.baseBranch
  }
  if (hasOwn(value, 'archiveCleanup')) {
    if (typeof value.archiveCleanup !== 'boolean') return null
    patch.archiveCleanup = value.archiveCleanup
  }
  if (hasOwn(value, 'quotaGiB')) {
    if (!isValidQuotaGiB(value.quotaGiB)) return null
    patch.quotaGiB = value.quotaGiB
  }
  if (hasOwn(value, 'localMirrorQuotaGiB')) {
    if (!isValidQuotaGiB(value.localMirrorQuotaGiB)) return null
    patch.localMirrorQuotaGiB = value.localMirrorQuotaGiB
  }
  if (hasOwn(value, 'localMirrorCleanup')) {
    if (typeof value.localMirrorCleanup !== 'boolean') return null
    patch.localMirrorCleanup = value.localMirrorCleanup
  }
  return patch
}

/** Parse one complete settings file; unknown top-level keys or unsupported versions return null. */
export function parseSettingsFile(value: unknown): SettingsFile | null {
  if (!isObject(value)) return null
  for (const key of Object.keys(value)) {
    if (!SETTINGS_FILE_KEYS.includes(key)) return null
  }
  if (value.version !== SETTINGS_VERSION) return null
  let revision = 0
  if (hasOwn(value, 'revision')) {
    if (!isValidRevision(value.revision)) return null
    revision = value.revision
  }
  let globalPatch: PartialWorktreeSettings = {}
  if (hasOwn(value, 'global')) {
    const parsed = parseSettingsPatch(value.global)
    if (parsed === null) return null
    globalPatch = parsed
  }
  const workspaces: Record<string, PartialWorktreeSettings> = {}
  if (hasOwn(value, 'workspaces')) {
    if (!isObject(value.workspaces)) return null
    for (const key of Object.keys(value.workspaces)) {
      if (!isValidWorkspaceId(key)) return null
      const parsed = parseSettingsPatch(value.workspaces[key])
      if (parsed === null) return null
      workspaces[key] = orderedPatch(parsed)
    }
  }
  return {
    version: SETTINGS_VERSION,
    revision,
    global: completeWorktreeSettings(globalPatch),
    workspaces,
  }
}

function completeWorktreeSettings(patch: PartialWorktreeSettings): WorktreeSettings {
  return {
    executionMode: patch.executionMode ?? DEFAULT_WORKTREE_SETTINGS.executionMode,
    sshAlias: patch.sshAlias ?? DEFAULT_WORKTREE_SETTINGS.sshAlias,
    submodules: patch.submodules ?? DEFAULT_WORKTREE_SETTINGS.submodules,
    baseBranch: patch.baseBranch ?? DEFAULT_WORKTREE_SETTINGS.baseBranch,
    archiveCleanup: patch.archiveCleanup ?? DEFAULT_WORKTREE_SETTINGS.archiveCleanup,
    quotaGiB: patch.quotaGiB ?? DEFAULT_WORKTREE_SETTINGS.quotaGiB,
    localMirrorQuotaGiB: patch.localMirrorQuotaGiB ?? DEFAULT_WORKTREE_SETTINGS.localMirrorQuotaGiB,
    localMirrorCleanup: patch.localMirrorCleanup ?? DEFAULT_WORKTREE_SETTINGS.localMirrorCleanup,
  }
}

function orderedPatch(patch: PartialWorktreeSettings): PartialWorktreeSettings {
  const ordered: SettingsPatch = {}
  if (patch.executionMode !== undefined) ordered.executionMode = patch.executionMode
  if (patch.sshAlias !== undefined) ordered.sshAlias = patch.sshAlias
  if (patch.submodules !== undefined) ordered.submodules = patch.submodules
  if (patch.baseBranch !== undefined) ordered.baseBranch = patch.baseBranch
  if (patch.archiveCleanup !== undefined) ordered.archiveCleanup = patch.archiveCleanup
  if (patch.quotaGiB !== undefined) ordered.quotaGiB = patch.quotaGiB
  if (patch.localMirrorQuotaGiB !== undefined) ordered.localMirrorQuotaGiB = patch.localMirrorQuotaGiB
  if (patch.localMirrorCleanup !== undefined) ordered.localMirrorCleanup = patch.localMirrorCleanup
  return ordered
}

/** Compose the global and workspace layers on top of the defaults; invalid layers fail closed. */
export function mergeWorktreeSettings(
  globalInput: PartialWorktreeSettings = {},
  workspaceInput: PartialWorktreeSettings = {},
): WorktreeSettings {
  const global = parseSettingsPatch(globalInput)
  if (global === null) {
    throw new HandoffFailure('SETTINGS_INVALID', 'The global worktree settings contain unsupported or invalid fields.')
  }
  const workspace = parseSettingsPatch(workspaceInput)
  if (workspace === null) {
    throw new HandoffFailure('SETTINGS_INVALID', 'The workspace worktree settings contain unsupported or invalid fields.')
  }
  return {
    executionMode: workspace.executionMode ?? global.executionMode ?? DEFAULT_WORKTREE_SETTINGS.executionMode,
    sshAlias: workspace.sshAlias ?? global.sshAlias ?? DEFAULT_WORKTREE_SETTINGS.sshAlias,
    submodules: workspace.submodules ?? global.submodules ?? DEFAULT_WORKTREE_SETTINGS.submodules,
    baseBranch: workspace.baseBranch ?? global.baseBranch ?? DEFAULT_WORKTREE_SETTINGS.baseBranch,
    archiveCleanup: workspace.archiveCleanup ?? global.archiveCleanup ?? DEFAULT_WORKTREE_SETTINGS.archiveCleanup,
    quotaGiB: workspace.quotaGiB ?? global.quotaGiB ?? DEFAULT_WORKTREE_SETTINGS.quotaGiB,
    localMirrorQuotaGiB:
      workspace.localMirrorQuotaGiB ?? global.localMirrorQuotaGiB ?? DEFAULT_WORKTREE_SETTINGS.localMirrorQuotaGiB,
    localMirrorCleanup:
      workspace.localMirrorCleanup ?? global.localMirrorCleanup ?? DEFAULT_WORKTREE_SETTINGS.localMirrorCleanup,
  }
}

function cloneSettingsFile(file: SettingsFile): SettingsFile {
  const workspaces: Record<string, PartialWorktreeSettings> = {}
  for (const key of Object.keys(file.workspaces)) {
    workspaces[key] = orderedPatch(file.workspaces[key])
  }
  return {
    version: SETTINGS_VERSION,
    revision: file.revision,
    global: completeWorktreeSettings(file.global),
    workspaces,
  }
}

function canonicalSettingsFile(file: SettingsFile): SettingsFile {
  const workspaces: Record<string, PartialWorktreeSettings> = {}
  for (const key of Object.keys(file.workspaces).sort()) {
    workspaces[key] = orderedPatch(file.workspaces[key])
  }
  return {
    version: SETTINGS_VERSION,
    revision: file.revision,
    global: completeWorktreeSettings(file.global),
    workspaces,
  }
}

function defaultSettingsFile(): SettingsFile {
  return {
    version: SETTINGS_VERSION,
    revision: 0,
    global: completeWorktreeSettings({}),
    workspaces: {},
  }
}

function parseMutationOptions(options: unknown): number | undefined {
  if (options === undefined) return undefined
  if (!isObject(options)) {
    throw new HandoffFailure('SETTINGS_INVALID', 'The settings update options are not valid.')
  }
  for (const key of Object.keys(options)) {
    if (key !== 'expectedRevision') {
      throw new HandoffFailure('SETTINGS_INVALID', 'The settings update options contain unsupported fields.')
    }
  }
  if (!hasOwn(options, 'expectedRevision') || options.expectedRevision === undefined) return undefined
  if (!isValidRevision(options.expectedRevision)) {
    throw new HandoffFailure('SETTINGS_INVALID', 'The expected settings revision must be a non-negative integer.')
  }
  return options.expectedRevision
}

function assertExpectedRevision(expectedRevision: number | undefined, actualRevision: number): void {
  if (expectedRevision !== undefined && expectedRevision !== actualRevision) {
    throw new HandoffFailure(
      'SETTINGS_CONFLICT',
      'The worktree settings changed since the revision that was read; reload the settings before saving.',
    )
  }
}

function parseClearFields(fields: unknown): readonly WorktreeSettingKey[] {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new HandoffFailure('SETTINGS_INVALID', 'At least one workspace setting field is required.')
  }
  const keys: WorktreeSettingKey[] = []
  for (const field of fields) {
    if (typeof field !== 'string' || !SETTING_KEYS.includes(field)) {
      throw new HandoffFailure('SETTINGS_INVALID', 'The workspace settings clear request contains an unsupported field.')
    }
    const key = field as WorktreeSettingKey
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

/**
 * Resolve the stable workspace identity of one Session through the public workspace registry.
 * An unresolved or unusable identity returns null; no path is ever guessed as a workspace key.
 */
export function workspaceIdOfSession(ctx: any, sessionId: unknown): string | null {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.resolveBySession !== 'function') return null
  try {
    const workspace = registry.resolveBySession(sessionId)
    return isValidWorkspaceId(workspace?.id) ? workspace.id : null
  } catch {
    return null
  }
}

/**
 * One profile's settings store. Reads snapshot the validated file; writes are serialized, write a
 * temporary file in the same directory and rename it atomically. When the profile, file, or
 * contents are unusable the store keeps its last valid snapshot and never overwrites the file.
 * A failed write reports SETTINGS_WRITE_FAILED, leaves the previous file and snapshot intact,
 * and may be retried later.
 */
export class SettingsStore {
  private readonly ctx: any
  private readonly now: () => number
  private fsp: any
  private nodePath: any
  private settingsDir: string | null = null
  private settingsFile: string | null = null
  private file: SettingsFile = defaultSettingsFile()
  private fileExists = false
  private writeChain: Promise<void> = Promise.resolve()
  private unavailableMessage = ''
  readonly ready: Promise<void>

  constructor(options: { readonly ctx?: any; readonly now?: () => number } = {}) {
    this.ctx = options?.ctx
    this.now = typeof options?.now === 'function' ? options.now : () => Date.now()
    this.ready = this.initialize()
  }

  /** Whether the settings file was loaded (or found absent) and can still be safely written. */
  get available(): boolean {
    return this.unavailableMessage.length === 0
  }

  get unavailableReason(): string {
    return this.unavailableMessage
  }

  private markUnavailable(message: string): void {
    this.unavailableMessage = message
    this.file = defaultSettingsFile()
  }

  private assertAvailable(): void {
    if (this.unavailableMessage.length > 0) {
      throw new HandoffFailure('SETTINGS_UNAVAILABLE', this.unavailableMessage)
    }
  }

  private async initialize(): Promise<void> {
    const fsSpecifier: string = 'node:fs/promises'
    const pathSpecifier: string = 'node:path'
    try {
      this.fsp = await import(fsSpecifier)
      this.nodePath = await import(pathSpecifier)
    } catch {
      this.markUnavailable('The Host does not expose file access for worktree settings.')
      return
    }
    const profile = serviceOf(this.ctx, 'profileContext')
    const dir = typeof profile?.dir === 'string' ? profile.dir.trim() : ''
    if (dir.length === 0) {
      this.markUnavailable('The Host exposes no profile directory for worktree settings.')
      return
    }
    try {
      if (!this.fsp || !this.nodePath || typeof this.nodePath.join !== 'function') {
        throw new Error('missing file access')
      }
      this.settingsDir = this.nodePath.join(dir, SETTINGS_DIR)
      this.settingsFile = this.nodePath.join(this.settingsDir, SETTINGS_FILE)
    } catch {
      this.markUnavailable('The Host does not expose file access for worktree settings.')
      return
    }
    let text: unknown
    try {
      text = await this.fsp.readFile(this.settingsFile, 'utf8')
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        this.file = defaultSettingsFile()
        this.fileExists = false
        return
      }
      this.markUnavailable('The worktree settings file could not be read; it was left untouched.')
      return
    }
    if (typeof text !== 'string') {
      this.markUnavailable('The worktree settings file could not be read; it was left untouched.')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      this.markUnavailable('The worktree settings file is not valid JSON; it was left untouched.')
      return
    }
    const file = parseSettingsFile(parsed)
    if (file === null) {
      this.markUnavailable('The worktree settings file is damaged or contains unsupported fields; it was left untouched.')
      return
    }
    this.file = file
    this.fileExists = true
  }

  /** Return a validated snapshot of the whole file, including every workspace layer. */
  async read(): Promise<SettingsFile> {
    await this.ready
    await this.writeChain
    this.assertAvailable()
    return cloneSettingsFile(this.file)
  }

  /**
   * Resolve effective settings for one optional workspace id. An absent/empty workspace id
   * resolves the global layer; an invalid provided id fails closed instead of guessing.
   */
  async resolve(workspaceId?: string | null): Promise<ResolvedSettings> {
    await this.ready
    await this.writeChain
    this.assertAvailable()
    let id: string | null = null
    if (workspaceId !== undefined && workspaceId !== null && workspaceId !== '') {
      if (!isValidWorkspaceId(workspaceId)) {
        throw new HandoffFailure('SETTINGS_INVALID', 'The workspace identity is not usable for workspace settings.')
      }
      id = workspaceId
    }
    const snapshot = cloneSettingsFile(this.file)
    const workspace = id === null ? undefined : snapshot.workspaces[id]
    const settings = mergeWorktreeSettings(snapshot.global, workspace ?? {})
    let scope: SettingsScope = 'default'
    if (workspace !== undefined && Object.keys(workspace).length > 0) scope = 'workspace'
    else if (this.fileExists) scope = 'global'
    return { settings, scope }
  }

  /**
   * Replace the global layer; rejected patches never touch memory or the file. Supplying
   * expectedRevision rejects a stale write with SETTINGS_CONFLICT before anything changes.
   */
  async updateGlobal(patch: PartialWorktreeSettings, options?: SettingsMutationOptions): Promise<SettingsFile> {
    await this.ready
    const parsed = parseSettingsPatch(patch)
    if (parsed === null) {
      throw new HandoffFailure('SETTINGS_INVALID', 'The settings update contains unsupported or invalid fields.')
    }
    const expectedRevision = parseMutationOptions(options)
    return this.enqueue(async () => {
      this.assertAvailable()
      const previous = cloneSettingsFile(this.file)
      assertExpectedRevision(expectedRevision, previous.revision)
      const next: SettingsFile = {
        version: SETTINGS_VERSION,
        revision: previous.revision + 1,
        global: mergeWorktreeSettings(previous.global, parsed),
        workspaces: previous.workspaces,
      }
      await this.persist(next)
      this.file = next
      this.fileExists = true
      return cloneSettingsFile(next)
    })
  }

  /**
   * Merge one workspace layer. A known stable workspace id is required; an unknown or unsafe
   * id is rejected instead of creating a layer keyed by a path or a guessed value.
   */
  async updateWorkspace(
    workspaceId: string,
    patch: PartialWorktreeSettings,
    options?: SettingsMutationOptions,
  ): Promise<SettingsFile> {
    await this.ready
    if (!isValidWorkspaceId(workspaceId)) {
      throw new HandoffFailure('SETTINGS_INVALID', 'A known workspace identity is required to save workspace settings.')
    }
    const parsed = parseSettingsPatch(patch)
    if (parsed === null) {
      throw new HandoffFailure('SETTINGS_INVALID', 'The settings update contains unsupported or invalid fields.')
    }
    const expectedRevision = parseMutationOptions(options)
    return this.enqueue(async () => {
      this.assertAvailable()
      const previous = cloneSettingsFile(this.file)
      assertExpectedRevision(expectedRevision, previous.revision)
      const merged = parseSettingsPatch({
        ...(previous.workspaces[workspaceId] ?? {}),
        ...parsed,
      })
      if (merged === null) {
        throw new HandoffFailure('SETTINGS_INVALID', 'The workspace settings update is not valid.')
      }
      const workspaces: Record<string, PartialWorktreeSettings> = { ...previous.workspaces }
      if (Object.keys(merged).length === 0) delete workspaces[workspaceId]
      else workspaces[workspaceId] = orderedPatch(merged)
      const next: SettingsFile = {
        version: SETTINGS_VERSION,
        revision: previous.revision + 1,
        global: previous.global,
        workspaces,
      }
      await this.persist(next)
      this.file = next
      this.fileExists = true
      return cloneSettingsFile(next)
    })
  }

  /**
   * Clear selected override fields from one workspace layer. Removing every remaining field
   * deletes the workspace layer so the all values inherit from the global layer again.
   */
  async clearWorkspaceFields(
    workspaceId: string,
    fields: readonly WorktreeSettingKey[],
    options?: SettingsMutationOptions,
  ): Promise<SettingsFile> {
    await this.ready
    if (!isValidWorkspaceId(workspaceId)) {
      throw new HandoffFailure('SETTINGS_INVALID', 'A known workspace identity is required to clear workspace settings.')
    }
    const keys = parseClearFields(fields)
    const expectedRevision = parseMutationOptions(options)
    return this.enqueue(async () => {
      this.assertAvailable()
      const previous = cloneSettingsFile(this.file)
      assertExpectedRevision(expectedRevision, previous.revision)
      const target = previous.workspaces[workspaceId]
      if (target === undefined) return cloneSettingsFile(previous)
      const layer: Record<string, unknown> = { ...target }
      for (const field of keys) delete layer[field]
      const remaining = parseSettingsPatch(layer)
      if (remaining === null) {
        throw new HandoffFailure('SETTINGS_INVALID', 'The workspace settings update is not valid.')
      }
      const remainingKeys = Object.keys(remaining)
      const changed =
        remainingKeys.length === 0 ||
        JSON.stringify(orderedPatch(target)) !== JSON.stringify(orderedPatch(remaining))
      if (!changed) return cloneSettingsFile(previous)
      const workspaces: Record<string, PartialWorktreeSettings> = { ...previous.workspaces }
      if (remainingKeys.length === 0) delete workspaces[workspaceId]
      else workspaces[workspaceId] = orderedPatch(remaining)
      const next: SettingsFile = {
        version: SETTINGS_VERSION,
        revision: previous.revision + 1,
        global: previous.global,
        workspaces,
      }
      await this.persist(next)
      this.file = next
      this.fileExists = true
      return cloneSettingsFile(next)
    })
  }

  /**
   * Apply one workspace patch and optional clears as a single serialized operation: validate
   * once, persist once, and advance the revision once. A field cannot be both patched and
   * cleared. A clear-only request that changes nothing keeps the previous snapshot without
   * writing.
   */
  async applyWorkspaceChanges(
    workspaceId: string,
    changes: WorkspaceSettingsChanges,
    options?: SettingsMutationOptions,
  ): Promise<SettingsFile> {
    await this.ready
    if (!isValidWorkspaceId(workspaceId)) {
      throw new HandoffFailure('SETTINGS_INVALID', 'A known workspace identity is required to save workspace settings.')
    }
    if (!isObject(changes)) {
      throw new HandoffFailure('SETTINGS_INVALID', 'The workspace settings change is not valid.')
    }
    for (const key of Object.keys(changes)) {
      if (key !== 'patch' && key !== 'clear') {
        throw new HandoffFailure('SETTINGS_INVALID', 'The workspace settings change contains unsupported fields.')
      }
    }
    const hasPatch = hasOwn(changes, 'patch') && changes.patch !== undefined
    const parsed = hasPatch ? parseSettingsPatch(changes.patch) : {}
    if (parsed === null) {
      throw new HandoffFailure('SETTINGS_INVALID', 'The settings update contains unsupported or invalid fields.')
    }
    const hasClear = hasOwn(changes, 'clear') && changes.clear !== undefined
    const clearKeys = hasClear ? parseClearFields(changes.clear) : []
    for (const key of clearKeys) {
      if (hasOwn(parsed, key)) {
        throw new HandoffFailure('SETTINGS_INVALID', 'A workspace setting field cannot be both updated and cleared.')
      }
    }
    const expectedRevision = parseMutationOptions(options)
    const patchKeys = Object.keys(parsed)
    return this.enqueue(async () => {
      this.assertAvailable()
      const previous = cloneSettingsFile(this.file)
      assertExpectedRevision(expectedRevision, previous.revision)
      const base = previous.workspaces[workspaceId] ?? {}
      const layer: Record<string, unknown> = { ...base, ...parsed }
      for (const key of clearKeys) delete layer[key]
      const merged = parseSettingsPatch(layer)
      if (merged === null) {
        throw new HandoffFailure('SETTINGS_INVALID', 'The workspace settings update is not valid.')
      }
      const changedByClear = hasClear && clearKeys.some((key) => hasOwn(base, key))
      if (patchKeys.length === 0 && !changedByClear && hasClear) return cloneSettingsFile(previous)
      const workspaces: Record<string, PartialWorktreeSettings> = { ...previous.workspaces }
      if (Object.keys(merged).length === 0) delete workspaces[workspaceId]
      else workspaces[workspaceId] = orderedPatch(merged)
      const next: SettingsFile = {
        version: SETTINGS_VERSION,
        revision: previous.revision + 1,
        global: previous.global,
        workspaces,
      }
      await this.persist(next)
      this.file = next
      this.fileExists = true
      return cloneSettingsFile(next)
    })
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(operation)
    this.writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  private async persist(next: SettingsFile): Promise<void> {
    if (!this.fsp || !this.settingsDir || !this.settingsFile) {
      throw new HandoffFailure('SETTINGS_UNAVAILABLE', SETTINGS_UNAVAILABLE_MESSAGE)
    }
    const data = JSON.stringify(canonicalSettingsFile(next), null, 2) + '\n'
    let temp: string | null = null
    try {
      await this.fsp.mkdir(this.settingsDir, { recursive: true })
      temp = `${this.settingsFile}.${String(this.now())}-${Math.random().toString(16).slice(2)}.tmp`
      await this.fsp.writeFile(temp, data, { encoding: 'utf8' })
      let lastError: any = null
      for (let attempt = 0; ; attempt += 1) {
        try {
          await this.fsp.rename(temp, this.settingsFile)
          temp = null
          return
        } catch (error: any) {
          const code = String(error?.code ?? '')
          if (attempt >= 4 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(code)) {
            lastError = error
            break
          }
          await new Promise((resolve) => setTimeout(resolve, [5, 10, 20, 40][attempt]))
        }
      }
      throw lastError ?? new Error('rename failed')
    } catch (error) {
      if (temp !== null && this.fsp && typeof this.fsp.unlink === 'function') {
        try {
          await this.fsp.unlink(temp)
        } catch {
          /* best-effort temporary file cleanup */
        }
      }
      if (error instanceof HandoffFailure) throw error
      throw new HandoffFailure(
        'SETTINGS_WRITE_FAILED',
        'The worktree settings could not be saved; the previous settings were kept.',
      )
    }
  }
}
