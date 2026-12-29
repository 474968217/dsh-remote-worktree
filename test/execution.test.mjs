import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DEFAULT_WORKTREE_SETTINGS, SETTINGS_DIR, SETTINGS_FILE, SettingsStore } from "../dist/config.js"
import {
  assertExecutionRef,
  createExecutionRunner,
  normalizeExecutionRef,
  resolveExecution,
} from "../dist/execution.js"
import { HandoffFailure, OK_MARKER } from "../dist/remote.js"
import { SshRunner } from "../dist/ssh.js"

const ALIAS = "demo-host"
const TARGET = {
  machineId: "m1",
  alias: "demo",
  host: "192.0.2.1",
  port: 2222,
  username: "demo",
  remotePath: "/work/demo",
  localMirror: "/mirror/demo",
}

function settings(overrides = {}) {
  return { ...DEFAULT_WORKTREE_SETTINGS, ...overrides }
}

const SSH_SETTINGS = settings({ executionMode: "ssh", sshAlias: ALIAS })

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code)
    return true
  })
}

test("auto chooses dsh-remote only when the source binding is usable", async () => {
  let probed = false
  const resolved = await resolveExecution({
    sourceBoundDshRemote: true,
    settings: settings({ executionMode: "auto", sshAlias: ALIAS }),
    configScope: "workspace",
    probe: async () => {
      probed = true
      return true
    },
  })
  assert.deepEqual(resolved.ref, { provider: "dsh-remote" })
  assert.equal(resolved.configScope, "workspace")
  assert.equal(resolved.canHostAgentSession, true)
  assert.deepEqual(resolved.settings, settings({ executionMode: "auto", sshAlias: ALIAS }))
  assert.equal(probed, false)
  assert.equal(Object.isFrozen(resolved), true)
  assert.equal(Object.isFrozen(resolved.ref), true)
  assert.equal(Object.isFrozen(resolved.settings), true)
})

test("auto chooses ssh without a source binding only when an alias probe passes", async () => {
  const signal = new AbortController().signal
  const seen = []
  const resolved = await resolveExecution({
    sourceBoundDshRemote: false,
    settings: SSH_SETTINGS,
    configScope: "global",
    signal,
    probe: async (alias, probeSignal) => {
      seen.push({ alias, probeSignal })
      return true
    },
  })
  assert.deepEqual(resolved.ref, { provider: "ssh", sshAlias: ALIAS })
  assert.equal(resolved.configScope, "global")
  assert.equal(resolved.canHostAgentSession, false)
  assert.deepEqual(seen, [{ alias: ALIAS, probeSignal: signal }])
  const noProbe = await resolveExecution({
    sourceBoundDshRemote: false,
    settings: SSH_SETTINGS,
  })
  assert.deepEqual(noProbe.ref, { provider: "ssh", sshAlias: ALIAS })
})

test("auto reports configuration gaps instead of falling back silently", async () => {
  let probed = false
  const probe = async () => {
    probed = true
    return true
  }
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: settings({ executionMode: "auto" }),
      probe,
    }),
    "SOURCE_NOT_BOUND",
  )
  assert.equal(probed, false)
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: SSH_SETTINGS,
      probe: async () => false,
    }),
    "SSH_PROBE_FAILED",
  )
})

test("explicit dsh-remote never probes or falls back", async () => {
  let probed = false
  const probe = async () => {
    probed = true
    return true
  }
  const resolved = await resolveExecution({
    sourceBoundDshRemote: true,
    settings: settings({ executionMode: "dsh-remote", sshAlias: ALIAS }),
    probe,
  })
  assert.deepEqual(resolved.ref, { provider: "dsh-remote" })
  assert.equal(resolved.canHostAgentSession, true)
  assert.equal(probed, false)
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: settings({ executionMode: "dsh-remote", sshAlias: ALIAS }),
      probe,
    }),
    "SOURCE_NOT_BOUND",
  )
  assert.equal(probed, false)
})

test("explicit ssh never falls back to dsh-remote and still records the capability note", async () => {
  let probed = false
  const probe = async () => {
    probed = true
    return true
  }
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: true,
      settings: settings({ executionMode: "ssh", sshAlias: "" }),
      probe,
    }),
    "SSH_ALIAS_MISSING",
  )
  assert.equal(probed, false)
  const resolved = await resolveExecution({
    sourceBoundDshRemote: true,
    settings: SSH_SETTINGS,
    configScope: "workspace",
    probe,
  })
  assert.equal(probed, true)
  assert.deepEqual(resolved.ref, { provider: "ssh", sshAlias: ALIAS })
  assert.equal(resolved.canHostAgentSession, false)
  assert.equal(resolved.configScope, "workspace")
  assert.deepEqual(resolved.settings, SSH_SETTINGS)
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: true,
      settings: SSH_SETTINGS,
      probe: async () => false,
    }),
    "SSH_PROBE_FAILED",
  )
})

test("probe failures, cancellation, and malformed probe results fail closed", async () => {
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: SSH_SETTINGS,
      probe: async () => {
        throw new Error("probe exploded")
      },
    }),
    "SSH_PROBE_FAILED",
  )
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: SSH_SETTINGS,
      probe: async () => null,
    }),
    "SSH_PROBE_FAILED",
  )
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: SSH_SETTINGS,
      probe: async () => {
        throw new HandoffFailure("SSH_CONNECT_FAILED", "ssh connect failed")
      },
    }),
    "SSH_CONNECT_FAILED",
  )
  const preAborted = new AbortController()
  preAborted.abort()
  let called = false
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: SSH_SETTINGS,
      signal: preAborted.signal,
      probe: async () => {
        called = true
        return true
      },
    }),
    "SSH_CANCELLED",
  )
  assert.equal(called, false)
  const midAbort = new AbortController()
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: false,
      settings: SSH_SETTINGS,
      signal: midAbort.signal,
      probe: async () => {
        midAbort.abort()
        return true
      },
    }),
    "SSH_CANCELLED",
  )
})

test("malformed resolution inputs fail closed", async () => {
  await rejectsWith(resolveExecution(null), "EXECUTION_CONFIG_INVALID")
  await rejectsWith(
    resolveExecution({ sourceBoundDshRemote: "yes", settings: SSH_SETTINGS }),
    "EXECUTION_CONFIG_INVALID",
  )
  for (const invalid of [null, [], "ssh", 7]) {
    await rejectsWith(
      resolveExecution({ sourceBoundDshRemote: false, settings: invalid }),
      "SETTINGS_INVALID",
    )
  }
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: true,
      settings: settings({ executionMode: "ssh", sshAlias: "user@host" }),
    }),
    "SETTINGS_INVALID",
  )
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: true,
      settings: settings({ executionMode: "git" }),
    }),
    "SETTINGS_INVALID",
  )
  await rejectsWith(
    resolveExecution({
      sourceBoundDshRemote: true,
      settings: settings(),
      configScope: "other",
    }),
    "SETTINGS_INVALID",
  )
})

test("execution references validate strictly and return frozen snapshots", () => {
  const sshRef = normalizeExecutionRef({ provider: "ssh", sshAlias: ALIAS })
  assert.deepEqual(sshRef, { provider: "ssh", sshAlias: ALIAS })
  assert.equal(Object.isFrozen(sshRef), true)
  const dshRef = normalizeExecutionRef({ provider: "dsh-remote" })
  assert.deepEqual(dshRef, { provider: "dsh-remote" })
  assert.equal(Object.isFrozen(dshRef), true)
  const invalid = [
    null,
    [],
    {},
    { provider: "ssh" },
    { provider: "ssh", sshAlias: "" },
    { provider: "ssh", sshAlias: "user@host" },
    { provider: "ssh", sshAlias: ALIAS, extra: true },
    { provider: "dsh-remote", sshAlias: ALIAS },
    { provider: "other" },
    { provider: "dsh-remote", extra: true },
  ]
  for (const value of invalid) {
    assert.equal(normalizeExecutionRef(value), null, JSON.stringify(value))
    assert.throws(() => assertExecutionRef(value), (error) => error.code === "EXECUTION_REF_INVALID")
  }
  assert.deepEqual(assertExecutionRef({ provider: "ssh", sshAlias: ALIAS }), { provider: "ssh", sshAlias: ALIAS })
})

test("createExecutionRunner rejects damaged refs and incomplete dsh-remote bindings", () => {
  assert.throws(
    () => createExecutionRunner({ provider: "ssh", sshAlias: "bad alias" }),
    (error) => error.code === "EXECUTION_REF_INVALID",
  )
  assert.throws(
    () => createExecutionRunner({ provider: "dsh-remote" }),
    (error) => error.code === "SOURCE_NOT_BOUND",
  )
  for (const target of [
    null,
    {},
    { alias: "", remotePath: "/work/demo" },
    { alias: "demo", remotePath: "" },
    { alias: "demo" },
  ]) {
    assert.throws(
      () => createExecutionRunner({ provider: "dsh-remote" }, { dshRemoteTarget: target }),
      (error) => error.code === "SOURCE_NOT_BOUND",
    )
  }
  assert.throws(
    () =>
      createExecutionRunner(
        { provider: "dsh-remote" },
        { dshRemoteTarget: { alias: "demo", remotePath: "work/demo" } },
      ),
    (error) => error.code === "REMOTE_PATH_UNUSABLE",
  )
})

test("createExecutionRunner builds ssh from the snapshot and dsh-remote from the binding", async () => {
  for (const target of [
    undefined,
    null,
    {},
    { ...TARGET, host: "" },
    { ...TARGET, port: 0 },
    { ...TARGET, username: "" },
  ]) {
    assert.throws(
      () =>
        createExecutionRunner(
          { provider: "ssh", sshAlias: ALIAS },
          target === undefined ? {} : { dshRemoteTarget: target },
        ),
      (error) => error.code === "SSH_ENDPOINT_UNVERIFIED",
    )
  }
  const sshRunner = createExecutionRunner(
    { provider: "ssh", sshAlias: ALIAS },
    { dshRemoteTarget: TARGET },
  )
  assert.equal(sshRunner instanceof SshRunner, true)
  assert.equal(sshRunner.alias, ALIAS)
  assert.throws(
    () => createExecutionRunner({ provider: "ssh" }),
    (error) => error.code === "EXECUTION_REF_INVALID",
  )

  const configs = []
  const instances = []
  class FakePool {
    constructor(config, options) {
      this.config = config
      this.options = options
      this.closed = 0
      configs.push(config)
      instances.push(this)
    }
    async exec(command, options) {
      this.lastExec = { command, options }
      return { stdout: `remote:${command}\n${OK_MARKER}`, stderr: "", exitCode: 0 }
    }
    async close() {
      this.closed += 1
    }
  }
  const runner = createExecutionRunner(
    { provider: "dsh-remote" },
    { dshRemoteTarget: TARGET, Pool: FakePool },
  )
  const signal = new AbortController().signal
  const result = await runner.run("git status", signal)
  assert.equal(result.ok, true)
  assert.equal(result.stdout.includes("remote:git status"), true)
  assert.deepEqual(configs, [
    { host: "demo", port: 2222, username: "demo", backend: "openssh", maxOutputChars: 200000 },
  ])
  assert.equal(instances[0].lastExec.command, "git status")
  assert.equal(instances[0].lastExec.options.signal, signal)
  assert.equal(instances[0].lastExec.options.timeoutMs, 120000)
  await runner.close()
  assert.equal(instances[0].closed, 1)
})

test("the ssh execution runner verifies the alias against the source target before running", async () => {
  const specs = []
  const fake = {
    async resolveExecutable() {
      return "/usr/bin/ssh"
    },
    spawn(spec) {
      specs.push(spec)
      const inspect = spec.argv.includes("-G")
      const stdout = inspect
        ? "hostname 192.0.2.9\nport 2222\nuser demo\nproxycommand none\nproxyjump none\n"
        : OK_MARKER
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
        waitForExit() {
          return Promise.resolve(true)
        },
        collected: {
          stdout: {
            readFrom: (offset) => ({ text: stdout.slice(offset), nextOffset: stdout.length, lossy: false }),
          },
          stderr: {
            readFrom: (offset) => ({ text: "", nextOffset: offset, lossy: false }),
          },
        },
      }
    },
  }
  const runner = createExecutionRunner(
    { provider: "ssh", sshAlias: ALIAS },
    { dshRemoteTarget: TARGET, subprocess: fake },
  )
  await assert.rejects(
    runner.run("git status"),
    (error) => error.code === "SSH_ENDPOINT_MISMATCH",
  )
  assert.equal(specs.length, 1)
  assert.equal(specs[0].argv[1], "-G")
})

test("settings snapshots feed selection and later updates only affect new selections", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-execution-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, SETTINGS_DIR, SETTINGS_FILE)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      global: { executionMode: "auto", sshAlias: ALIAS },
      workspaces: { "ws-local": { executionMode: "dsh-remote", submodules: true } },
    }),
    "utf8",
  )
  const ctx = {
    get(name) {
      if (name === "profileContext") return { dir: root }
      return undefined
    },
  }
  const store = new SettingsStore({ ctx })
  await store.ready
  const local = await store.resolve("ws-local")
  assert.equal(local.scope, "workspace")
  assert.equal(local.settings.executionMode, "dsh-remote")
  await rejectsWith(
    resolveExecution({ sourceBoundDshRemote: false, settings: local.settings, configScope: local.scope }),
    "SOURCE_NOT_BOUND",
  )
  const global = await store.resolve("ws-other")
  assert.equal(global.scope, "global")
  const first = await resolveExecution({
    sourceBoundDshRemote: false,
    settings: global.settings,
    configScope: global.scope,
    probe: async () => true,
  })
  assert.deepEqual(first.ref, { provider: "ssh", sshAlias: ALIAS })
  assert.equal(first.configScope, "global")
  assert.equal(first.settings.sshAlias, ALIAS)
  await store.updateGlobal({ sshAlias: "new-host" })
  assert.equal(first.settings.sshAlias, ALIAS)
  const latest = await store.resolve("ws-other")
  const second = await resolveExecution({
    sourceBoundDshRemote: false,
    settings: latest.settings,
    configScope: latest.scope,
    probe: async () => true,
  })
  assert.deepEqual(second.ref, { provider: "ssh", sshAlias: "new-host" })
})
