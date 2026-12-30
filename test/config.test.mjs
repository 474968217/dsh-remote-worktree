import assert from "node:assert/strict"
import test from "node:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_WORKTREE_SETTINGS,
  EXECUTION_MODES,
  MAX_QUOTA_GIB,
  SETTINGS_DIR,
  SETTINGS_FILE,
  SETTINGS_VERSION,
  SettingsStore,
  SSH_ALIAS_PATTERN,
  isValidSshAlias,
  isValidQuotaGiB,
  mergeWorktreeSettings,
  parseSettingsFile,
  parseSettingsPatch,
  workspaceIdOfSession,
} from "../dist/config.js"

const ALIAS = "demo-host"
const WORKSPACE = "ws-1"

function makeTemp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-config-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function settingsPath(profile) {
  return path.join(profile, SETTINGS_DIR, SETTINGS_FILE)
}

function makeContext(profile, workspaces) {
  const services = {
    profileContext: profile === null ? undefined : { dir: profile },
    workspaceRegistry:
      workspaces === undefined
        ? undefined
        : {
            resolveBySession(sessionId) {
              if (workspaces instanceof Error) throw workspaces
              if (typeof workspaces === "function") return workspaces(sessionId)
              return workspaces[sessionId]
            },
          },
  }
  return {
    get(name) {
      return services[name]
    },
  }
}

function writeRaw(profile, text) {
  const file = settingsPath(profile)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, "utf8")
  return file
}

function writeJson(profile, value) {
  return writeRaw(profile, JSON.stringify(value, null, 2) + "\n")
}

function settingsFile(body) {
  return { version: SETTINGS_VERSION, global: {}, workspaces: {}, ...body }
}

async function rejectsWith(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code)
    return true
  })
}

test("missing settings file resolves defaults and reports default scope", async (t) => {
  const profile = makeTemp(t)
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  assert.equal(store.available, true)
  const resolved = await store.resolve(WORKSPACE)
  assert.deepEqual(resolved.settings, {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.equal(resolved.scope, "default")
  assert.deepEqual(await store.read(), {
    version: 1,
    revision: 0,
    global: {
      executionMode: "auto",
      sshAlias: "",
      submodules: false,
      baseBranch: "",
      archiveCleanup: true,
      quotaGiB: 0,
      localMirrorQuotaGiB: 0,
      localMirrorCleanup: false,
    },
    workspaces: {},
  })
  assert.equal(fs.existsSync(settingsPath(profile)), false)
})

test("global layer applies to every workspace and reports global scope", async (t) => {
  const profile = makeTemp(t)
  writeJson(
    profile,
    settingsFile({
      global: { executionMode: "ssh", sshAlias: ALIAS, submodules: true, baseBranch: "main" },
    }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const withoutWorkspace = await store.resolve()
  assert.deepEqual(withoutWorkspace.settings, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.equal(withoutWorkspace.scope, "global")
  const other = await store.resolve("ws-other")
  assert.equal(other.scope, "global")
  assert.deepEqual(other.settings, withoutWorkspace.settings)
})

test("workspace layer overrides only its fields and leaves other workspaces alone", async (t) => {
  const profile = makeTemp(t)
  writeJson(
    profile,
    settingsFile({
      global: { executionMode: "ssh", sshAlias: "global-host", submodules: false, baseBranch: "main" },
      workspaces: {
        [WORKSPACE]: { sshAlias: "workspace-host", baseBranch: "release/1.2", submodules: true },
        "ws-other": { executionMode: "dsh-remote" },
      },
    }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const first = await store.resolve(WORKSPACE)
  assert.equal(first.scope, "workspace")
  assert.deepEqual(first.settings, {
    executionMode: "ssh",
    sshAlias: "workspace-host",
    submodules: true,
    baseBranch: "release/1.2",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  const second = await store.resolve("ws-other")
  assert.equal(second.scope, "workspace")
  assert.deepEqual(second.settings, {
    executionMode: "dsh-remote",
    sshAlias: "global-host",
    submodules: false,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  const third = await store.resolve("ws-third")
  assert.equal(third.scope, "global")
  assert.equal(third.settings.sshAlias, "global-host")
})

test("partial global and empty workspace layers fall back to defaults and global scope", async (t) => {
  const profile = makeTemp(t)
  writeJson(
    profile,
    settingsFile({
      global: { submodules: true },
      workspaces: { [WORKSPACE]: {} },
    }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const resolved = await store.resolve(WORKSPACE)
  assert.deepEqual(resolved.settings, {
    executionMode: "auto",
    sshAlias: "",
    submodules: true,
    baseBranch: "",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.equal(resolved.scope, "global")
})

test("damaged, unknown-field, or unsupported-version files fail closed without overwriting", async (t) => {
  const cases = [
    { name: "invalid JSON", raw: "{not json\n" },
    { name: "non-object root", raw: "[]\n" },
    { name: "null root", raw: "null\n" },
    { name: "missing version", raw: JSON.stringify({ global: {} }) },
    { name: "wrong version", raw: JSON.stringify({ version: 2, global: {}, workspaces: {} }) },
    { name: "unknown top-level field", raw: JSON.stringify({ version: 1, extra: true }) },
    {
      name: "unknown settings field",
      raw: JSON.stringify({ version: 1, global: { host: "example.org" } }),
    },
    {
      name: "credential-shaped field",
      raw: JSON.stringify({ version: 1, global: { executionMode: "ssh", sshAlias: ALIAS, password: "x" } }),
    },
    {
      name: "invalid executionMode",
      raw: JSON.stringify({ version: 1, global: { executionMode: "git" } }),
    },
    {
      name: "ssh alias with user@host",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "user@host" } }),
    },
    {
      name: "ssh alias with whitespace",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "demo host" } }),
    },
    {
      name: "ssh alias with leading dash",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "-oProxyCommand=x" } }),
    },
    {
      name: "ssh alias too long",
      raw: JSON.stringify({ version: 1, global: { sshAlias: "a".repeat(129) } }),
    },
    {
      name: "submodules not boolean",
      raw: JSON.stringify({ version: 1, global: { submodules: "yes" } }),
    },
    {
      name: "baseBranch with double dot",
      raw: JSON.stringify({ version: 1, global: { baseBranch: "main..next" } }),
    },
    {
      name: "baseBranch with leading dash",
      raw: JSON.stringify({ version: 1, global: { baseBranch: "-main" } }),
    },
    {
      name: "baseBranch with space",
      raw: JSON.stringify({ version: 1, global: { baseBranch: "main next" } }),
    },
    {
      name: "unsafe workspace key",
      raw: '{"version":1,"workspaces":{"__proto__":{"sshAlias":"demo-host"}}}',
    },
    {
      name: "workspace key with whitespace",
      raw: JSON.stringify({ version: 1, workspaces: { "ws 1": { sshAlias: ALIAS } } }),
    },
    {
      name: "workspace unknown field",
      raw: JSON.stringify({ version: 1, workspaces: { [WORKSPACE]: { host: "example.org" } } }),
    },
    {
      name: "global wrong type",
      raw: JSON.stringify({ version: 1, global: [] }),
    },
    {
      name: "workspaces wrong type",
      raw: JSON.stringify({ version: 1, workspaces: [] }),
    },
    {
      name: "negative revision",
      raw: JSON.stringify({ version: 1, revision: -1, global: {}, workspaces: {} }),
    },
    {
      name: "fractional revision",
      raw: JSON.stringify({ version: 1, revision: 1.5, global: {}, workspaces: {} }),
    },
    {
      name: "string revision",
      raw: JSON.stringify({ version: 1, revision: "0", global: {}, workspaces: {} }),
    },
    {
      name: "null revision",
      raw: JSON.stringify({ version: 1, revision: null, global: {}, workspaces: {} }),
    },
    {
      name: "archiveCleanup not boolean",
      raw: JSON.stringify({ version: 1, global: { archiveCleanup: "yes" } }),
    },
    {
      name: "quotaGiB negative",
      raw: JSON.stringify({ version: 1, global: { quotaGiB: -1 } }),
    },
    {
      name: "quotaGiB fractional",
      raw: JSON.stringify({ version: 1, global: { quotaGiB: 1.5 } }),
    },
    {
      name: "quotaGiB over limit",
      raw: JSON.stringify({ version: 1, global: { quotaGiB: 1048577 } }),
    },
    {
      name: "quotaGiB not number",
      raw: JSON.stringify({ version: 1, global: { quotaGiB: "5" } }),
    },
    {
      name: "localMirrorCleanup not boolean",
      raw: JSON.stringify({ version: 1, global: { localMirrorCleanup: 1 } }),
    },
    {
      name: "workspace invalid quotaGiB",
      raw: JSON.stringify({ version: 1, workspaces: { [WORKSPACE]: { quotaGiB: 0.5 } } }),
    },
    {
      name: "localMirrorQuotaGiB negative",
      raw: JSON.stringify({ version: 1, global: { localMirrorQuotaGiB: -1 } }),
    },
    {
      name: "localMirrorQuotaGiB fractional",
      raw: JSON.stringify({ version: 1, global: { localMirrorQuotaGiB: 1.5 } }),
    },
    {
      name: "localMirrorQuotaGiB over limit",
      raw: JSON.stringify({ version: 1, global: { localMirrorQuotaGiB: 1048577 } }),
    },
    {
      name: "localMirrorQuotaGiB not number",
      raw: JSON.stringify({ version: 1, global: { localMirrorQuotaGiB: "5" } }),
    },
    {
      name: "workspace invalid localMirrorQuotaGiB",
      raw: JSON.stringify({ version: 1, workspaces: { [WORKSPACE]: { localMirrorQuotaGiB: 0.5 } } }),
    },
  ]
  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      const profile = makeTemp(st)
      const file = writeRaw(profile, entry.raw)
      const before = fs.readFileSync(file, "utf8")
      const store = new SettingsStore({ ctx: makeContext(profile) })
      await store.ready
      assert.equal(store.available, false)
      assert.notEqual(store.unavailableReason, "")
      await rejectsWith(store.read(), "SETTINGS_UNAVAILABLE")
      await rejectsWith(store.resolve(WORKSPACE), "SETTINGS_UNAVAILABLE")
      await rejectsWith(store.updateGlobal({ submodules: true }), "SETTINGS_UNAVAILABLE")
      await rejectsWith(store.updateWorkspace(WORKSPACE, { submodules: true }), "SETTINGS_UNAVAILABLE")
      await rejectsWith(store.clearWorkspaceFields(WORKSPACE, ["sshAlias"]), "SETTINGS_UNAVAILABLE")
      await rejectsWith(
        store.applyWorkspaceChanges(WORKSPACE, { patch: { submodules: true }, clear: ["sshAlias"] }),
        "SETTINGS_UNAVAILABLE",
      )
      await rejectsWith(
        store.updateGlobal({ submodules: true }, { expectedRevision: 0 }),
        "SETTINGS_UNAVAILABLE",
      )
      assert.equal(fs.readFileSync(file, "utf8"), before)
      assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), [SETTINGS_FILE])
    })
  }
})

test("invalid patches and workspace ids are rejected without touching file or memory", async (t) => {
  const profile = makeTemp(t)
  const file = writeJson(
    profile,
    settingsFile({
      global: { executionMode: "ssh", sshAlias: ALIAS, submodules: false, baseBranch: "main" },
    }),
  )
  const before = fs.readFileSync(file, "utf8")
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const patches = [
    { host: "example.org" },
    { user: "demo" },
    { port: 22 },
    { password: "x" },
    { identityFile: "/work/demo/key" },
    { executionMode: "git" },
    { executionMode: null },
    { sshAlias: "user@host" },
    { sshAlias: "demo host" },
    { sshAlias: "-option" },
    { sshAlias: "host/path" },
    { sshAlias: "host:22" },
    { sshAlias: "a".repeat(129) },
    { sshAlias: 7 },
    { submodules: "yes" },
    { baseBranch: "main..next" },
    { baseBranch: "-main" },
    { baseBranch: "main next" },
    { baseBranch: "main/" },
    { baseBranch: "main.lock" },
    { baseBranch: null },
    { archiveCleanup: "yes" },
    { archiveCleanup: 1 },
    { archiveCleanup: null },
    { quotaGiB: -1 },
    { quotaGiB: 1.5 },
    { quotaGiB: 1048577 },
    { quotaGiB: "5" },
    { quotaGiB: null },
    { localMirrorQuotaGiB: -1 },
    { localMirrorQuotaGiB: 1.5 },
    { localMirrorQuotaGiB: 1048577 },
    { localMirrorQuotaGiB: "5" },
    { localMirrorQuotaGiB: null },
    { localMirrorCleanup: "no" },
    { localMirrorCleanup: 0 },
    null,
    [],
    "ssh",
  ]
  for (const patch of patches) {
    await rejectsWith(store.updateGlobal(patch), "SETTINGS_INVALID")
    assert.equal(fs.readFileSync(file, "utf8"), before)
  }
  const ids = ["", " ", "ws 1", "__proto__", "constructor", "prototype", "a/b", "a".repeat(257), null, undefined]
  for (const id of ids) {
    await rejectsWith(store.updateWorkspace(id, { submodules: true }), "SETTINGS_INVALID")
    assert.equal(fs.readFileSync(file, "utf8"), before)
  }
  for (const id of ["ws 1", "__proto__", "a/b"]) {
    await rejectsWith(store.resolve(id), "SETTINGS_INVALID")
  }
  assert.equal(fs.readFileSync(file, "utf8"), before)
  const resolved = await store.resolve("")
  assert.equal(resolved.scope, "global")
  assert.deepEqual(resolved.settings, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: false,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
})

test("updates create directories, write LF JSON atomically, merge layers, and keep key order", async (t) => {
  const root = makeTemp(t)
  const profile = path.join(root, "new", "profile")
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  assert.equal(fs.existsSync(profile), false)
  const created = await store.updateGlobal({ executionMode: "ssh", sshAlias: ALIAS })
  assert.deepEqual(created, {
    version: 1,
    revision: 1,
    global: {
      executionMode: "ssh",
      sshAlias: ALIAS,
      submodules: false,
      baseBranch: "",
      archiveCleanup: true,
      quotaGiB: 0,
      localMirrorQuotaGiB: 0,
      localMirrorCleanup: false,
    },
    workspaces: {},
  })
  const file = settingsPath(profile)
  const raw = fs.readFileSync(file, "utf8")
  assert.equal(raw.endsWith("\n"), true)
  assert.equal(raw.includes("\r"), false)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])
  const parsed = JSON.parse(raw)
  assert.deepEqual(Object.keys(parsed.global), [
    "executionMode",
    "sshAlias",
    "submodules",
    "baseBranch",
    "archiveCleanup",
    "quotaGiB",
    "localMirrorQuotaGiB",
    "localMirrorCleanup",
  ])
  assert.deepEqual(Object.keys(parsed), ["version", "revision", "global", "workspaces"])
  const afterGlobal = await store.resolve(WORKSPACE)
  assert.equal(afterGlobal.scope, "global")

  await store.updateGlobal({ submodules: true, baseBranch: "main" })
  await store.updateWorkspace(WORKSPACE, { sshAlias: "workspace-host", submodules: false })
  await store.updateWorkspace("ws-2", { executionMode: "dsh-remote" })
  await store.updateWorkspace(WORKSPACE, { baseBranch: "release/1.2" })
  await store.updateWorkspace(WORKSPACE, {})
  await store.updateWorkspace("ws-3", {})
  const data = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(Object.keys(data.workspaces), ["ws-1", "ws-2"])
  assert.deepEqual(data.workspaces[WORKSPACE], {
    sshAlias: "workspace-host",
    submodules: false,
    baseBranch: "release/1.2",
  })
  assert.deepEqual(data.workspaces["ws-2"], { executionMode: "dsh-remote" })
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])

  const first = await store.resolve(WORKSPACE)
  assert.equal(first.scope, "workspace")
  assert.deepEqual(first.settings, {
    executionMode: "ssh",
    sshAlias: "workspace-host",
    submodules: false,
    baseBranch: "release/1.2",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  const second = await store.resolve("ws-2")
  assert.deepEqual(second.settings, {
    executionMode: "dsh-remote",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  const third = await store.resolve("ws-third")
  assert.equal(third.scope, "global")
})

test("concurrent updates are serialized without losing either layer", async (t) => {
  const profile = makeTemp(t)
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  await Promise.all([
    store.updateGlobal({ executionMode: "ssh", sshAlias: ALIAS }),
    store.updateWorkspace(WORKSPACE, { submodules: true }),
    store.updateGlobal({ baseBranch: "main" }),
  ])
  const data = (await store.read())
  assert.deepEqual(data.global, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: false,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.equal(data.revision, 3)
  assert.deepEqual(data.workspaces, { [WORKSPACE]: { submodules: true } })
  const resolved = await store.resolve(WORKSPACE)
  assert.deepEqual(resolved.settings, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
})

test("write failure keeps the previous file and in-memory snapshot", async (t) => {
  const profile = makeTemp(t)
  const file = writeJson(
    profile,
    settingsFile({ global: { executionMode: "ssh", sshAlias: ALIAS } }),
  )
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const before = await store.resolve(WORKSPACE)
  fs.rmSync(file)
  fs.mkdirSync(file)
  await rejectsWith(store.updateGlobal({ submodules: true }), "SETTINGS_WRITE_FAILED")
  assert.equal(fs.statSync(file).isDirectory(), true)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])
  const afterFailure = await store.resolve(WORKSPACE)
  assert.deepEqual(afterFailure.settings, before.settings)
  assert.equal(afterFailure.scope, "global")
  fs.rmdirSync(file)
  fs.writeFileSync(file, JSON.stringify({ version: 1, global: { executionMode: "ssh", sshAlias: ALIAS }, workspaces: {} }), "utf8")
  await store.updateGlobal({ submodules: true })
  const recovered = await store.resolve(WORKSPACE)
  assert.equal(recovered.settings.submodules, true)
  assert.equal(recovered.settings.sshAlias, ALIAS)
})

test("missing profile context or file access fails closed for reads and writes", async () => {
  const contexts = [
    {},
    { get: undefined },
    makeContext(null),
    makeContext(""),
    makeContext("   "),
  ]
  for (const ctx of contexts) {
    const store = new SettingsStore({ ctx })
    await store.ready
    assert.equal(store.available, false)
    await rejectsWith(store.read(), "SETTINGS_UNAVAILABLE")
    await rejectsWith(store.resolve(), "SETTINGS_UNAVAILABLE")
    await rejectsWith(store.updateGlobal({ submodules: true }), "SETTINGS_UNAVAILABLE")
    await rejectsWith(store.updateWorkspace(WORKSPACE, { submodules: true }), "SETTINGS_UNAVAILABLE")
  }
})

test("workspaceIdOfSession resolves only a known stable workspace id", async () => {
  const ctx = makeContext("/work/demo/profile", {
    "session-alpha": { id: "ws-1" },
    "session-bad-id": { id: "ws 1" },
    "session-proto": { id: "__proto__" },
    "session-missing": {},
  })
  assert.equal(workspaceIdOfSession(ctx, "session-alpha"), "ws-1")
  assert.equal(workspaceIdOfSession(ctx, "session-bad-id"), null)
  assert.equal(workspaceIdOfSession(ctx, "session-proto"), null)
  assert.equal(workspaceIdOfSession(ctx, "session-missing"), null)
  assert.equal(workspaceIdOfSession(ctx, "session-unknown"), null)
  assert.equal(workspaceIdOfSession(ctx, ""), null)
  assert.equal(workspaceIdOfSession(ctx, undefined), null)
  assert.equal(workspaceIdOfSession({}, "session-alpha"), null)
  const throwing = makeContext("/work/demo/profile", new Error("registry unavailable"))
  assert.equal(workspaceIdOfSession(throwing, "session-alpha"), null)
  const noResolver = { get: (name) => (name === "workspaceRegistry" ? {} : undefined) }
  assert.equal(workspaceIdOfSession(noResolver, "session-alpha"), null)
})

test("exported validators and constants enforce the settings contract", () => {
  assert.equal(SETTINGS_VERSION, 1)
  assert.deepEqual(EXECUTION_MODES, ["auto", "dsh-remote", "ssh"])
  assert.equal(Object.isFrozen(DEFAULT_WORKTREE_SETTINGS), true)
  assert.deepEqual(DEFAULT_WORKTREE_SETTINGS, {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.equal(SSH_ALIAS_PATTERN instanceof RegExp, true)
  assert.equal(MAX_QUOTA_GIB, 1048576)
  for (const quota of [0, 1, 512, 1048576]) {
    assert.equal(isValidQuotaGiB(quota), true, String(quota))
  }
  for (const quota of [-1, 1.5, 1048577, "1", null, NaN, Infinity]) {
    assert.equal(isValidQuotaGiB(quota), false, String(quota))
  }
  for (const alias of ["demo-host", "_a", "A.b_c-1", "a".repeat(128)]) {
    assert.equal(isValidSshAlias(alias), true, alias)
  }
  for (const alias of ["", "-demo", "demo host", "user@host", "host/path", "host:22", "*", "a".repeat(129), "demo\n"]) {
    assert.equal(isValidSshAlias(alias), false, JSON.stringify(alias))
  }
  assert.deepEqual(
    parseSettingsPatch({
      executionMode: "ssh",
      sshAlias: ALIAS,
      submodules: true,
      baseBranch: "release/1.2",
      archiveCleanup: false,
      quotaGiB: 16,
      localMirrorQuotaGiB: 3,
      localMirrorCleanup: true,
    }),
    {
      executionMode: "ssh",
      sshAlias: ALIAS,
      submodules: true,
      baseBranch: "release/1.2",
      archiveCleanup: false,
      quotaGiB: 16,
      localMirrorQuotaGiB: 3,
      localMirrorCleanup: true,
    },
  )
  assert.deepEqual(parseSettingsPatch({}), {})
  assert.deepEqual(parseSettingsPatch({ sshAlias: "" }), { sshAlias: "" })
  assert.deepEqual(parseSettingsPatch({ baseBranch: "" }), { baseBranch: "" })
  assert.deepEqual(parseSettingsPatch({ archiveCleanup: true, quotaGiB: 0, localMirrorQuotaGiB: 0, localMirrorCleanup: false }), {
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.deepEqual(parseSettingsPatch({ quotaGiB: 1048576 }), { quotaGiB: 1048576 })
  assert.deepEqual(parseSettingsPatch({ localMirrorQuotaGiB: 0 }), { localMirrorQuotaGiB: 0 })
  assert.deepEqual(parseSettingsPatch({ localMirrorQuotaGiB: 1048576 }), { localMirrorQuotaGiB: 1048576 })
  assert.deepEqual(parseSettingsPatch({ localMirrorQuotaGiB: 512 }), { localMirrorQuotaGiB: 512 })
  for (const value of [
    null,
    [],
    "x",
    { host: "example.org" },
    { executionMode: "bad" },
    { archiveCleanup: "yes" },
    { archiveCleanup: 1 },
    { quotaGiB: -1 },
    { quotaGiB: 1.5 },
    { quotaGiB: 1048577 },
    { quotaGiB: "5" },
    { quotaGiB: NaN },
    { quotaGiB: Infinity },
    { localMirrorQuotaGiB: -1 },
    { localMirrorQuotaGiB: 0.5 },
    { localMirrorQuotaGiB: 1048577 },
    { localMirrorQuotaGiB: "5" },
    { localMirrorQuotaGiB: null },
    { localMirrorQuotaGiB: NaN },
    { localMirrorQuotaGiB: Infinity },
    { localMirrorCleanup: "no" },
    { localMirrorCleanup: 0 },
  ]) {
    assert.equal(parseSettingsPatch(value), null)
  }
  assert.equal(parseSettingsFile({ version: 1, global: {}, workspaces: {}, extra: true }), null)
  assert.equal(parseSettingsFile({ version: 2, global: {}, workspaces: {} }), null)
  assert.deepEqual(parseSettingsFile({ version: 1 }), {
    version: 1,
    revision: 0,
    global: {
      executionMode: "auto",
      sshAlias: "",
      submodules: false,
      baseBranch: "",
      archiveCleanup: true,
      quotaGiB: 0,
      localMirrorQuotaGiB: 0,
      localMirrorCleanup: false,
    },
    workspaces: {},
  })
  assert.deepEqual(
    parseSettingsFile({
      version: 1,
      revision: 7,
      global: { archiveCleanup: false, quotaGiB: 10, localMirrorCleanup: true },
      workspaces: { [WORKSPACE]: { quotaGiB: 4 } },
    }),
    {
      version: 1,
      revision: 7,
      global: {
        executionMode: "auto",
        sshAlias: "",
        submodules: false,
        baseBranch: "",
        archiveCleanup: false,
        quotaGiB: 10,
        localMirrorQuotaGiB: 0,
        localMirrorCleanup: true,
      },
      workspaces: { [WORKSPACE]: { quotaGiB: 4 } },
    },
  )
  for (const revision of [-1, 1.5, "0", null, true, NaN]) {
    assert.equal(parseSettingsFile({ version: 1, revision, global: {}, workspaces: {} }), null, String(revision))
  }
  assert.deepEqual(mergeWorktreeSettings(), {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.deepEqual(
    mergeWorktreeSettings(
      { executionMode: "ssh", sshAlias: "global-host", submodules: true, baseBranch: "main" },
      { sshAlias: "workspace-host", submodules: false },
    ),
    {
      executionMode: "ssh",
      sshAlias: "workspace-host",
      submodules: false,
      baseBranch: "main",
      archiveCleanup: true,
      quotaGiB: 0,
      localMirrorQuotaGiB: 0,
      localMirrorCleanup: false,
    },
  )
  assert.throws(() => mergeWorktreeSettings({ host: "example.org" }), (error) => error.code === "SETTINGS_INVALID")
  assert.throws(() => mergeWorktreeSettings({}, { sshAlias: "bad alias" }), (error) => error.code === "SETTINGS_INVALID")
  for (const branch of ["main", "release/1.2", "feature/x-y_z"]) {
    assert.deepEqual(parseSettingsPatch({ baseBranch: branch }), { baseBranch: branch })
  }
  for (const branch of ["-x", "/x", ".x", "x/", "x.", "x.lock", "a..b", "a//b", "a@{b", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a b", "@", "a/.x", "a/"]) {
    assert.equal(parseSettingsPatch({ baseBranch: branch }), null, branch)
  }
})

test("legacy settings file without revision migrates on read and bumps revision on first write", async (t) => {
  const profile = makeTemp(t)
  const file = writeJson(profile, {
    version: 1,
    global: { executionMode: "ssh", sshAlias: ALIAS, submodules: true, baseBranch: "main" },
    workspaces: { [WORKSPACE]: { sshAlias: "workspace-host" } },
  })
  const beforeRaw = fs.readFileSync(file, "utf8")
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const before = await store.read()
  assert.equal(before.revision, 0)
  assert.deepEqual(before.global, {
    executionMode: "ssh",
    sshAlias: ALIAS,
    submodules: true,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  assert.deepEqual(before.workspaces, { [WORKSPACE]: { sshAlias: "workspace-host" } })
  assert.equal(beforeRaw.includes('"revision"'), false)
  assert.equal(fs.readFileSync(file, "utf8"), beforeRaw)
  const resolved = await store.resolve(WORKSPACE)
  assert.equal(resolved.scope, "workspace")
  assert.deepEqual(resolved.settings, {
    executionMode: "ssh",
    sshAlias: "workspace-host",
    submodules: true,
    baseBranch: "main",
    archiveCleanup: true,
    quotaGiB: 0,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  const written = await store.updateGlobal({ quotaGiB: 8 }, { expectedRevision: 0 })
  assert.equal(written.revision, 1)
  assert.equal(written.global.quotaGiB, 8)
  assert.equal(written.global.archiveCleanup, true)
  assert.equal(written.global.localMirrorCleanup, false)
  assert.deepEqual(written.workspaces, { [WORKSPACE]: { sshAlias: "workspace-host" } })
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.deepEqual(parsed, written)
  assert.equal(parsed.revision, 1)
})

test("cleanup settings fields default, validate, and merge across layers", async (t) => {
  const profile = makeTemp(t)
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const initial = await store.resolve(WORKSPACE)
  assert.equal(initial.settings.archiveCleanup, true)
  assert.equal(initial.settings.quotaGiB, 0)
  assert.equal(initial.settings.localMirrorQuotaGiB, 0)
  assert.equal(initial.settings.localMirrorCleanup, false)
  const file = await store.updateGlobal({ archiveCleanup: false, quotaGiB: 1048576 })
  assert.equal(file.revision, 1)
  assert.deepEqual(file.global, {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
    archiveCleanup: false,
    quotaGiB: 1048576,
    localMirrorQuotaGiB: 0,
    localMirrorCleanup: false,
  })
  const overridden = await store.updateWorkspace(WORKSPACE, {
    archiveCleanup: true,
    quotaGiB: 5,
    localMirrorQuotaGiB: 3,
    localMirrorCleanup: true,
  })
  assert.equal(overridden.revision, 2)
  assert.deepEqual(overridden.workspaces[WORKSPACE], {
    archiveCleanup: true,
    quotaGiB: 5,
    localMirrorQuotaGiB: 3,
    localMirrorCleanup: true,
  })
  const resolved = await store.resolve(WORKSPACE)
  assert.equal(resolved.scope, "workspace")
  assert.deepEqual(resolved.settings, {
    executionMode: "auto",
    sshAlias: "",
    submodules: false,
    baseBranch: "",
    archiveCleanup: true,
    quotaGiB: 5,
    localMirrorQuotaGiB: 3,
    localMirrorCleanup: true,
  })
  const other = await store.resolve("ws-other")
  assert.equal(other.scope, "global")
  assert.equal(other.settings.archiveCleanup, false)
  assert.equal(other.settings.quotaGiB, 1048576)
  assert.equal(other.settings.localMirrorQuotaGiB, 0)
  assert.equal(other.settings.localMirrorCleanup, false)
  const invalid = [
    { archiveCleanup: "yes" },
    { archiveCleanup: 1 },
    { archiveCleanup: null },
    { quotaGiB: -1 },
    { quotaGiB: 1.5 },
    { quotaGiB: 1048577 },
    { quotaGiB: "5" },
    { quotaGiB: null },
    { quotaGiB: NaN },
    { quotaGiB: Infinity },
    { localMirrorQuotaGiB: -1 },
    { localMirrorQuotaGiB: 0.5 },
    { localMirrorQuotaGiB: 1048577 },
    { localMirrorQuotaGiB: "5" },
    { localMirrorQuotaGiB: null },
    { localMirrorQuotaGiB: NaN },
    { localMirrorQuotaGiB: Infinity },
    { localMirrorCleanup: "no" },
    { localMirrorCleanup: 0 },
    { localMirrorCleanup: null },
  ]
  for (const patch of invalid) {
    await rejectsWith(store.updateGlobal(patch), "SETTINGS_INVALID")
    await rejectsWith(store.updateWorkspace(WORKSPACE, patch), "SETTINGS_INVALID")
  }
  assert.deepEqual(await store.read(), overridden)
})

test("expectedRevision rejects stale writes and concurrent writers serialize", async (t) => {
  const profile = makeTemp(t)
  const file = writeJson(profile, {
    version: 1,
    revision: 3,
    global: { executionMode: "ssh", sshAlias: ALIAS },
    workspaces: {},
  })
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const beforeText = fs.readFileSync(file, "utf8")
  const before = await store.read()
  assert.equal(before.revision, 3)
  await rejectsWith(store.updateGlobal({ submodules: true }, { expectedRevision: 2 }), "SETTINGS_CONFLICT")
  await rejectsWith(
    store.updateWorkspace(WORKSPACE, { submodules: true }, { expectedRevision: 4 }),
    "SETTINGS_CONFLICT",
  )
  await rejectsWith(
    store.clearWorkspaceFields(WORKSPACE, ["sshAlias"], { expectedRevision: 2 }),
    "SETTINGS_CONFLICT",
  )
  assert.equal(fs.readFileSync(file, "utf8"), beforeText)
  assert.deepEqual(await store.read(), before)
  const badOptions = [
    null,
    "1",
    1,
    [],
    { expectedRevision: -1 },
    { expectedRevision: 1.5 },
    { expectedRevision: "3" },
    { expectedRevision: null },
    { expectedRevision: 3, extra: true },
  ]
  for (const options of badOptions) {
    await rejectsWith(store.updateGlobal({ submodules: true }, options), "SETTINGS_INVALID")
    await rejectsWith(store.updateWorkspace(WORKSPACE, { submodules: true }, options), "SETTINGS_INVALID")
    await rejectsWith(store.clearWorkspaceFields(WORKSPACE, ["sshAlias"], options), "SETTINGS_INVALID")
  }
  assert.equal(fs.readFileSync(file, "utf8"), beforeText)
  const stale = store.updateGlobal({ submodules: true }, { expectedRevision: 3 })
  const fresh = store.updateGlobal({ baseBranch: "main" }, { expectedRevision: 3 })
  const results = await Promise.allSettled([stale, fresh])
  assert.equal(results[0].status, "fulfilled")
  assert.equal(results[1].status, "rejected")
  assert.equal(results[1].reason.code, "SETTINGS_CONFLICT")
  const final = await store.read()
  assert.equal(final.revision, 4)
  assert.equal(final.global.submodules, true)
  assert.equal(final.global.baseBranch, "")
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), final)
  const next = await store.updateWorkspace(WORKSPACE, { localMirrorCleanup: true }, { expectedRevision: 4 })
  assert.equal(next.revision, 5)
  const afterNext = await store.updateWorkspace(WORKSPACE, { archiveCleanup: false }, { expectedRevision: 5 })
  assert.equal(afterNext.revision, 6)
})

test("clearWorkspaceFields removes overrides, deletes empty layers, and restores inheritance", async (t) => {
  const profile = makeTemp(t)
  const file = settingsPath(profile)
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  await store.updateGlobal({ executionMode: "ssh", sshAlias: ALIAS, archiveCleanup: false, quotaGiB: 12 })
  await store.updateWorkspace(WORKSPACE, { sshAlias: "workspace-host", submodules: true, quotaGiB: 3 })
  await store.updateWorkspace("ws-other", { localMirrorCleanup: true })
  const beforeClear = await store.resolve(WORKSPACE)
  assert.equal(beforeClear.scope, "workspace")
  assert.equal(beforeClear.settings.sshAlias, "workspace-host")
  assert.equal(beforeClear.settings.submodules, true)
  assert.equal(beforeClear.settings.quotaGiB, 3)
  assert.equal(beforeClear.settings.localMirrorCleanup, false)

  const cleared = await store.clearWorkspaceFields(WORKSPACE, ["sshAlias", "quotaGiB"], { expectedRevision: 3 })
  assert.equal(cleared.revision, 4)
  assert.deepEqual(cleared.workspaces[WORKSPACE], { submodules: true })
  assert.deepEqual(cleared.workspaces["ws-other"], { localMirrorCleanup: true })
  const afterClear = await store.resolve(WORKSPACE)
  assert.equal(afterClear.scope, "workspace")
  assert.equal(afterClear.settings.sshAlias, ALIAS)
  assert.equal(afterClear.settings.quotaGiB, 12)
  assert.equal(afterClear.settings.submodules, true)
  assert.equal(afterClear.settings.archiveCleanup, false)

  const clearedRest = await store.clearWorkspaceFields(WORKSPACE, ["submodules"], { expectedRevision: 4 })
  assert.equal(clearedRest.revision, 5)
  assert.equal(Object.prototype.hasOwnProperty.call(clearedRest.workspaces, WORKSPACE), false)
  assert.deepEqual(clearedRest.workspaces, { "ws-other": { localMirrorCleanup: true } })
  const inherited = await store.resolve(WORKSPACE)
  assert.equal(inherited.scope, "global")
  assert.deepEqual(inherited.settings, (await store.resolve()).settings)
  assert.equal(inherited.settings.sshAlias, ALIAS)
  assert.equal(inherited.settings.submodules, false)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), clearedRest)

  const missing = await store.clearWorkspaceFields("ws-missing", ["sshAlias"], { expectedRevision: 5 })
  assert.deepEqual(missing, clearedRest)
  const unchanged = await store.clearWorkspaceFields("ws-other", ["sshAlias"], { expectedRevision: 5 })
  assert.deepEqual(unchanged, clearedRest)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), clearedRest)

  for (const fields of [[], null, "sshAlias", ["host"], ["sshAlias", "host"], [1], undefined, {}]) {
    await rejectsWith(store.clearWorkspaceFields(WORKSPACE, fields), "SETTINGS_INVALID")
  }
  for (const id of ["", " ", "ws 1", "__proto__", "a/b", null, undefined]) {
    await rejectsWith(store.clearWorkspaceFields(id, ["sshAlias"]), "SETTINGS_INVALID")
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), clearedRest)

  const afterAll = await store.updateWorkspace("ws-other", { localMirrorCleanup: false, archiveCleanup: true })
  assert.equal(afterAll.revision, 6)
  assert.deepEqual(afterAll.workspaces["ws-other"], { localMirrorCleanup: false, archiveCleanup: true })
  const removed = await store.clearWorkspaceFields(
    "ws-other",
    ["localMirrorCleanup", "archiveCleanup", "localMirrorCleanup"],
    { expectedRevision: 6 },
  )
  assert.equal(removed.revision, 7)
  assert.deepEqual(removed.workspaces, {})
  assert.equal((await store.resolve("ws-other")).scope, "global")
})

test("applyWorkspaceChanges combines patch and clear in one persisted revision", async (t) => {
  const profile = makeTemp(t)
  const file = settingsPath(profile)
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  await store.updateGlobal({ executionMode: "ssh", sshAlias: ALIAS, submodules: true, baseBranch: "main" })
  const seeded = await store.updateWorkspace(WORKSPACE, { sshAlias: "workspace-host", submodules: false, quotaGiB: 4 })
  assert.equal(seeded.revision, 2)
  const combined = await store.applyWorkspaceChanges(
    WORKSPACE,
    { patch: { quotaGiB: 7, localMirrorCleanup: true }, clear: ["sshAlias", "submodules"] },
    { expectedRevision: 2 },
  )
  assert.equal(combined.revision, 3)
  assert.deepEqual(combined.workspaces, { [WORKSPACE]: { quotaGiB: 7, localMirrorCleanup: true } })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), combined)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])
  const resolved = await store.resolve(WORKSPACE)
  assert.equal(resolved.settings.sshAlias, ALIAS)
  assert.equal(resolved.settings.submodules, true)
  assert.equal(resolved.settings.quotaGiB, 7)
  assert.equal(resolved.settings.localMirrorCleanup, true)
  assert.equal(resolved.scope, "workspace")

  const beforeDuplicate = fs.readFileSync(file, "utf8")
  await rejectsWith(
    store.applyWorkspaceChanges(
      WORKSPACE,
      { patch: { quotaGiB: 9 }, clear: ["quotaGiB"] },
      { expectedRevision: 3 },
    ),
    "SETTINGS_INVALID",
  )
  await rejectsWith(
    store.applyWorkspaceChanges(WORKSPACE, { clear: [] }, { expectedRevision: 3 }),
    "SETTINGS_INVALID",
  )
  await rejectsWith(store.applyWorkspaceChanges(WORKSPACE, null, { expectedRevision: 3 }), "SETTINGS_INVALID")
  assert.equal(fs.readFileSync(file, "utf8"), beforeDuplicate)
  assert.deepEqual(await store.read(), combined)

  const unchangedClear = await store.applyWorkspaceChanges(
    WORKSPACE,
    { clear: ["archiveCleanup"] },
    { expectedRevision: 3 },
  )
  assert.deepEqual(unchangedClear, combined)
  const missingClear = await store.applyWorkspaceChanges(
    "ws-missing",
    { clear: ["sshAlias"] },
    { expectedRevision: 3 },
  )
  assert.deepEqual(missingClear, combined)
  assert.equal(fs.readFileSync(file, "utf8"), beforeDuplicate)

  const emptyPatch = await store.applyWorkspaceChanges(WORKSPACE, { patch: {} }, { expectedRevision: 3 })
  assert.equal(emptyPatch.revision, 4)
  assert.deepEqual(emptyPatch.workspaces, combined.workspaces)
  const beforeRace = fs.readFileSync(file, "utf8")
  const race = await Promise.allSettled([
    store.applyWorkspaceChanges(
      "ws-race",
      { patch: { baseBranch: "feature" }, clear: ["quotaGiB"] },
      { expectedRevision: 4 },
    ),
    store.applyWorkspaceChanges(
      "ws-race",
      { patch: { archiveCleanup: false }, clear: ["quotaGiB"] },
      { expectedRevision: 4 },
    ),
  ])
  assert.equal(race[0].status, "fulfilled")
  assert.equal(race[1].status, "rejected")
  assert.equal(race[1].reason.code, "SETTINGS_CONFLICT")
  assert.notEqual(beforeRace, fs.readFileSync(file, "utf8"))
  const afterRace = await store.read()
  assert.equal(afterRace.revision, 5)
  assert.deepEqual(afterRace.workspaces["ws-race"], { baseBranch: "feature" })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), afterRace)

  fs.rmSync(file)
  fs.mkdirSync(file)
  await rejectsWith(
    store.applyWorkspaceChanges(
      "ws-failed",
      { patch: { submodules: true }, clear: ["quotaGiB"] },
      { expectedRevision: 5 },
    ),
    "SETTINGS_WRITE_FAILED",
  )
  assert.equal(fs.statSync(file).isDirectory(), true)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [SETTINGS_FILE])
  assert.deepEqual(await store.read(), afterRace)
})

test("local mirror quota setting fills legacy files, layers by scope, and clears back to inheritance", async (t) => {
  const profile = makeTemp(t)
  const file = writeJson(profile, {
    version: SETTINGS_VERSION,
    revision: 2,
    global: { quotaGiB: 12 },
    workspaces: { [WORKSPACE]: { quotaGiB: 3 } },
  })
  const store = new SettingsStore({ ctx: makeContext(profile) })
  await store.ready
  const legacy = await store.resolve(WORKSPACE)
  assert.equal(legacy.scope, "workspace")
  assert.equal(legacy.settings.quotaGiB, 3)
  assert.equal(legacy.settings.localMirrorQuotaGiB, 0)
  assert.equal((await store.resolve()).settings.localMirrorQuotaGiB, 0)
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).global.localMirrorQuotaGiB, undefined)

  const global = await store.updateGlobal({ localMirrorQuotaGiB: 10 }, { expectedRevision: 2 })
  assert.equal(global.revision, 3)
  assert.equal(global.global.localMirrorQuotaGiB, 10)
  assert.equal(global.global.quotaGiB, 12)
  assert.equal((await store.resolve(WORKSPACE)).settings.localMirrorQuotaGiB, 10)
  assert.equal((await store.resolve("ws-other")).settings.localMirrorQuotaGiB, 10)

  const overridden = await store.updateWorkspace(WORKSPACE, { localMirrorQuotaGiB: 3 }, { expectedRevision: 3 })
  assert.equal(overridden.revision, 4)
  assert.deepEqual(overridden.workspaces[WORKSPACE], { quotaGiB: 3, localMirrorQuotaGiB: 3 })
  const resolved = await store.resolve(WORKSPACE)
  assert.equal(resolved.scope, "workspace")
  assert.equal(resolved.settings.localMirrorQuotaGiB, 3)
  assert.equal((await store.resolve("ws-other")).settings.localMirrorQuotaGiB, 10)

  const cleared = await store.clearWorkspaceFields(WORKSPACE, ["localMirrorQuotaGiB"], { expectedRevision: 4 })
  assert.equal(cleared.revision, 5)
  assert.deepEqual(cleared.workspaces[WORKSPACE], { quotaGiB: 3 })
  assert.equal((await store.resolve(WORKSPACE)).settings.localMirrorQuotaGiB, 10)

  const explicitOff = await store.updateWorkspace(WORKSPACE, { localMirrorQuotaGiB: 0 }, { expectedRevision: 5 })
  assert.equal(explicitOff.revision, 6)
  assert.deepEqual(explicitOff.workspaces[WORKSPACE], { quotaGiB: 3, localMirrorQuotaGiB: 0 })
  const off = await store.resolve(WORKSPACE)
  assert.equal(off.scope, "workspace")
  assert.equal(off.settings.localMirrorQuotaGiB, 0)
  assert.equal((await store.resolve("ws-other")).settings.localMirrorQuotaGiB, 10)

  const combined = await store.applyWorkspaceChanges(
    WORKSPACE,
    { patch: { localMirrorQuotaGiB: 7 }, clear: ["localMirrorQuotaGiB"] },
    { expectedRevision: 6 },
  ).then(
    () => null,
    (error) => error,
  )
  assert.equal(combined?.code, "SETTINGS_INVALID")
  const clearedAgain = await store.applyWorkspaceChanges(
    WORKSPACE,
    { clear: ["localMirrorQuotaGiB"] },
    { expectedRevision: 6 },
  )
  assert.equal(clearedAgain.revision, 7)
  assert.deepEqual(clearedAgain.workspaces[WORKSPACE], { quotaGiB: 3 })
  assert.equal((await store.resolve(WORKSPACE)).settings.localMirrorQuotaGiB, 10)

  const offGlobal = await store.updateGlobal({ localMirrorQuotaGiB: 0 }, { expectedRevision: 7 })
  assert.equal(offGlobal.revision, 8)
  assert.equal(offGlobal.global.localMirrorQuotaGiB, 0)
  assert.equal((await store.resolve(WORKSPACE)).settings.localMirrorQuotaGiB, 0)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), offGlobal)
})
