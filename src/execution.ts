/**
 * Execution provider selection: resolves once per operation into an immutable snapshot.
 *
 * The snapshot is recorded with the worktree record; later config changes affect new
 * operations only, and an explicit mode never silently falls back to another provider.
 * A provider snapshot of 'ssh' replaces only the remote Git/worktree transport; the Agent
 * Session itself may still use dshRemote and its source mirror binding.
 */

import { isValidSshAlias, mergeWorktreeSettings } from './config.js'
import { HandoffFailure, createRemoteRunner } from './remote.js'
import type { RemoteRunner, RemoteTarget } from './remote.js'
import { createSshRunner } from './ssh.js'
import type { SshRunnerOptions } from './ssh.js'
import type {
  ExecutionRef,
  ExecutionMode,
  PartialWorktreeSettings,
  ProviderKind,
  ResolvedExecution,
  SettingsScope,
  WorktreeSettings,
} from './types.js'

export type SshProbe = (sshAlias: string, signal?: AbortSignal) => Promise<boolean | void> | boolean | void

export interface ExecutionResolutionOptions {
  /** Whether the source Session has a usable dsh-remote mirror binding. */
  readonly sourceBoundDshRemote: boolean
  readonly settings: WorktreeSettings
  readonly configScope?: SettingsScope
  /** Optional SSH probe; it must report true (or void) to select the ssh provider. */
  readonly probe?: SshProbe
  readonly signal?: AbortSignal
}

export interface ExecutionRunnerOptions extends SshRunnerOptions {
  /** The source mirror binding; required for provider 'dsh-remote', never guessed. */
  readonly dshRemoteTarget?: RemoteTarget
  /** Optional pool override for tests, forwarded to the dsh-remote runner. */
  readonly Pool?: new (config: Record<string, unknown>, options?: Record<string, unknown>) => any
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

async function runSshProbe(alias: string, options: ExecutionResolutionOptions): Promise<void> {
  if (options.signal?.aborted) {
    throw new HandoffFailure('SSH_CANCELLED', 'The execution provider selection was cancelled.')
  }
  if (typeof options.probe !== 'function') return
  let result: unknown
  try {
    result = await options.probe(alias, options.signal)
  } catch (error) {
    if (error instanceof HandoffFailure) throw error
    if (options.signal?.aborted) {
      throw new HandoffFailure('SSH_CANCELLED', 'The execution provider selection was cancelled.')
    }
    const message =
      error instanceof Error && error.message.length > 0
        ? error.message
        : 'The SSH execution provider probe failed.'
    throw new HandoffFailure('SSH_PROBE_FAILED', message)
  }
  if (options.signal?.aborted) {
    throw new HandoffFailure('SSH_CANCELLED', 'The execution provider selection was cancelled.')
  }
  if (result !== undefined && result !== true) {
    throw new HandoffFailure('SSH_PROBE_FAILED', 'The SSH execution provider probe failed.')
  }
}

function resolvedExecution(
  provider: ProviderKind,
  settings: WorktreeSettings,
  scope: SettingsScope,
): ResolvedExecution {
  const ref: ExecutionRef = Object.freeze(
    provider === 'ssh'
      ? { provider: 'ssh' as const, sshAlias: settings.sshAlias }
      : { provider: 'dsh-remote' as const },
  )
  return Object.freeze({
    ref,
    configScope: scope,
    canHostAgentSession: provider === 'dsh-remote',
    settings: Object.freeze({ ...settings }),
  })
}

/**
 * Resolve the execution provider once. auto prefers dsh-remote only when the source binding is
 * usable, otherwise ssh only when an alias is configured and its probe passes. Explicit modes
 * never fall back; a missing configuration gap is reported instead of guessing a provider.
 */
export async function resolveExecution(options: ExecutionResolutionOptions): Promise<ResolvedExecution> {
  if (!isObject(options)) {
    throw new HandoffFailure('EXECUTION_CONFIG_INVALID', 'Execution resolution needs an options object.')
  }
  if (typeof options.sourceBoundDshRemote !== 'boolean') {
    throw new HandoffFailure('EXECUTION_CONFIG_INVALID', 'sourceBoundDshRemote must be a boolean.')
  }
  if (!isObject(options.settings)) {
    throw new HandoffFailure('SETTINGS_INVALID', 'Execution resolution needs validated worktree settings.')
  }
  const settings = mergeWorktreeSettings(options.settings as PartialWorktreeSettings)
  const scope = options.configScope ?? 'default'
  if (scope !== 'default' && scope !== 'global' && scope !== 'workspace') {
    throw new HandoffFailure('SETTINGS_INVALID', 'The settings scope is not valid.')
  }
  const mode: ExecutionMode = settings.executionMode
  if (mode === 'dsh-remote') {
    if (!options.sourceBoundDshRemote) {
      throw new HandoffFailure('SOURCE_NOT_BOUND', 'The dsh-remote execution provider requires a usable source mirror binding.')
    }
    return resolvedExecution('dsh-remote', settings, scope)
  }
  if (mode === 'ssh') {
    if (settings.sshAlias.length === 0) {
      throw new HandoffFailure('SSH_ALIAS_MISSING', 'The ssh execution mode requires a configured sshAlias.')
    }
    await runSshProbe(settings.sshAlias, options)
    return resolvedExecution('ssh', settings, scope)
  }
  if (mode === 'auto') {
    if (options.sourceBoundDshRemote) {
      return resolvedExecution('dsh-remote', settings, scope)
    }
    if (settings.sshAlias.length === 0) {
      throw new HandoffFailure(
        'SOURCE_NOT_BOUND',
        'No source dsh-remote mirror binding is available and no sshAlias is configured for the ssh provider.',
      )
    }
    await runSshProbe(settings.sshAlias, options)
    return resolvedExecution('ssh', settings, scope)
  }
  throw new HandoffFailure('SETTINGS_INVALID', 'The execution mode is not supported.')
}

/** Validate a recorded provider snapshot (for example from an older or damaged record). */
export function normalizeExecutionRef(value: unknown): ExecutionRef | null {
  if (!isObject(value)) return null
  for (const key of Object.keys(value)) {
    if (key !== 'provider' && key !== 'sshAlias') return null
  }
  if (value.provider === 'dsh-remote') {
    if (hasOwn(value, 'sshAlias')) return null
    return Object.freeze({ provider: 'dsh-remote' as const })
  }
  if (value.provider === 'ssh') {
    if (!hasOwn(value, 'sshAlias') || !isValidSshAlias(value.sshAlias)) return null
    return Object.freeze({ provider: 'ssh' as const, sshAlias: value.sshAlias })
  }
  return null
}

/** Validate a recorded provider snapshot or fail closed. */
export function assertExecutionRef(value: unknown): ExecutionRef {
  const ref = normalizeExecutionRef(value)
  if (ref === null) {
    throw new HandoffFailure('EXECUTION_REF_INVALID', 'The recorded execution reference is damaged or unsupported.')
  }
  return ref
}

/**
 * Create the runner for one execution snapshot. The dsh-remote provider needs the source mirror
 * binding and fails closed without guessing a remote repository path.
 */
export function createExecutionRunner(
  ref: ExecutionRef,
  options: ExecutionRunnerOptions = {},
): RemoteRunner {
  const snapshot = assertExecutionRef(ref)
  const target = options?.dshRemoteTarget
  if (snapshot.provider === 'ssh') {
    if (!target || typeof target !== 'object') {
      throw new HandoffFailure(
        'SSH_ENDPOINT_UNVERIFIED',
        'The SSH execution provider requires the source dsh-remote target to verify the configured alias.',
      )
    }
    return createSshRunner(snapshot.sshAlias as string, {
      ctx: options.ctx,
      subprocess: options.subprocess,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      outputLimitBytes: options.outputLimitBytes,
      graceMs: options.graceMs,
      dshRemoteTarget: target,
    })
  }
  if (!target || typeof target !== 'object') {
    throw new HandoffFailure(
      'SOURCE_NOT_BOUND',
      'The dsh-remote execution provider requires the source mirror binding; no remote path is guessed.',
    )
  }
  if (
    typeof target.alias !== 'string' ||
    target.alias.trim().length === 0 ||
    typeof target.remotePath !== 'string' ||
    target.remotePath.trim().length === 0
  ) {
    throw new HandoffFailure('SOURCE_NOT_BOUND', 'The source dsh-remote mirror binding is incomplete.')
  }
  if (!target.remotePath.startsWith('/')) {
    throw new HandoffFailure(
      'REMOTE_PATH_UNUSABLE',
      'The source dsh-remote mirror binding has no absolute remote repository path.',
    )
  }
  return createRemoteRunner(target, { Pool: options.Pool, ctx: options.ctx })
}
