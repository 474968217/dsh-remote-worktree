import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { after, test } from "node:test"
import vm from "node:vm"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const entry = path.join(here, "..", "dist", "client.js")

let registered = null
globalThis.__ModuleLoader__ = {
  load(module) {
    registered = module
  },
}
try {
  vm.runInThisContext(fs.readFileSync(entry, "utf8"), { filename: entry })
} finally {
  delete globalThis.__ModuleLoader__
}
const client = globalThis.__dshRemoteWorktreeClient

const ROUTE = "/dsh-remote-worktree/handoff"

// A toggle that fails before its cleanup leaves its poll running; the file clears every timer it
// started so one failed assertion cannot keep the process alive.
const timers = new Set()
const realSetInterval = globalThis.setInterval
globalThis.setInterval = (...args) => {
  const timer = realSetInterval(...args)
  timers.add(timer)
  return timer
}
after(() => {
  for (const timer of timers) clearInterval(timer)
  timers.clear()
})

async function settle(times = 10) {
  for (let index = 0; index < times; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function withGlobals(overrides, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(globalThis, key) ? globalThis[key] : undefined)
    globalThis[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
}

async function withClipboard(clipboard, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  Object.defineProperty(globalThis, "navigator", { value: { clipboard }, configurable: true })
  try {
    return await fn()
  } finally {
    if (saved) Object.defineProperty(globalThis, "navigator", saved)
    else delete globalThis.navigator
  }
}

function buttonLabels(tree) {
  return findAll(tree, "button").map((button) => button.children[0])
}

function buttonNamed(tree, text) {
  return findAll(tree, "button").find((button) => button.children[0] === text)
}

function fakeFetch(answer) {
  const calls = []
  return {
    calls,
    impl: async (url, options) => {
      calls.push({ url, options })
      return answer
    },
  }
}

function makeHost(handler, listHandler) {
  const calls = []
  const lists = []
  const host = {
    calls,
    lists,
    call: async (action, sessionId, name) => {
      calls.push({ action, sessionId, name })
      return handler(action, sessionId, name)
    },
  }
  if (listHandler) {
    host.listCleanup = async () => {
      lists.push(1)
      return listHandler()
    }
  }
  return host
}

function makeCleanup(status, reason = null, extra = {}) {
  return {
    version: 1,
    sessionId: "s1",
    repository: "/work/demo",
    worktreePath: "/work/.dsh-worktrees/demo/0123456789ab",
    branch: "dsh/0123456789ab",
    sourceSessionId: "s1",
    machineId: "m1",
    status,
    reason,
    attempts: 1,
    updatedAt: 1,
    ...extra,
  }
}

function makeReact() {
  const hooks = []
  const effects = []
  let index = 0
  const same = (left, right) =>
    Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => v === right[i])
  return {
    effects,
    begin() {
      index = 0
      effects.length = 0
    },
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat() }
    },
    useMemo(factory, deps) {
      const slot = index++
      const hook = hooks[slot]
      if (hook && same(hook.deps, deps)) return hook.value
      const value = factory()
      hooks[slot] = { deps, value }
      return value
    },
    useState(initial) {
      const slot = index++
      const hook = hooks[slot] ?? (hooks[slot] = { value: initial })
      return [
        hook.value,
        (next) => {
          hook.value = typeof next === "function" ? next(hook.value) : next
        },
      ]
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const slot = index++
      hooks[slot] = { subscribe, getSnapshot }
      return getSnapshot()
    },
    useEffect(fn) {
      effects.push(fn)
    },
  }
}

function render(React, component, props) {
  React.begin()
  const tree = component(props)
  return { tree, effects: [...React.effects] }
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function findAll(tree, type) {
  const found = []
  walk(tree, (node) => {
    if (node.type === type) found.push(node)
  })
  return found
}

function labelOf(tree) {
  const label = findAll(tree, "span").find((span) => span.props.key === "label")
  return label ? label.children[0] : undefined
}

function cleanupRows(tree) {
  return findAll(tree, "div").filter((node) => node.props["data-remote-worktree-cleanup-row"])
}

function treeText(node) {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (!node || typeof node !== "object") return ""
  return (node.children ?? []).map(treeText).join(" ")
}

test("the client entry registers its New Session option and its Session header entry", () => {
  assert.equal(registered.id, "dsh-remote-worktree")
  const React = makeReact()
  const module = registered.factory(() => React)
  assert.deepEqual(module.inject, ["slots", "conversation", "locale"])
  const owners = []
  const slots = []
  const ctx = {
    conversation: { blocks: makeBlocks() },
    slots: {
      inject(owner, register) {
        owners.push(owner)
        return register()
      },
      register(spec, component) {
        slots.push({ spec, component })
        return () => undefined
      },
    },
  }
  module.apply(ctx)
  assert.deepEqual(owners, [
    "conversation.hero.options",
    "conversation.session.header.actions",
    "shell.overlay",
  ])
  assert.deepEqual(
    slots.map((slot) => [slot.spec.name, slot.spec.id]),
    [
      ["conversation.hero.options", "remote-worktree.option"],
      ["conversation.session.header.actions", "remote-worktree.status"],
      ["shell.overlay", "remote-worktree.cleanup"],
    ],
  )
  for (const slot of slots) assert.equal(typeof slot.component, "function")
})

test("callHost reads state with GET and posts actions to the route the carrier serves", async () => {
  const answer = { ok: true, state: { phase: "idle" } }
  const desktop = fakeFetch({ status: 200, json: async () => answer })
  const fromDesktop = await withGlobals(
    { location: { protocol: "dsh-app:" }, fetch: desktop.impl },
    () => client.callHost("state", "s1"),
  )
  assert.equal(desktop.calls[0].url, "/api" + ROUTE + "?sessionId=s1")
  assert.equal(desktop.calls[0].options.method, "GET")
  assert.equal(desktop.calls[0].options.body, undefined)
  assert.deepEqual(fromDesktop, answer)
  await withGlobals({ location: { protocol: "dsh-app:" }, fetch: desktop.impl }, () =>
    client.callHost("arm", "s1", "x"),
  )
  assert.equal(desktop.calls[1].url, "/api" + ROUTE)
  assert.equal(desktop.calls[1].options.method, "POST")
  assert.deepEqual(JSON.parse(desktop.calls[1].options.body), { action: "arm", sessionId: "s1", name: "x" })

  const prefixed = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ document: { baseURI: "http://127.0.0.1:5106/harness/" }, fetch: prefixed.impl }, () =>
    client.callHost("arm", "s1", "x"),
  )
  assert.equal(prefixed.calls[0].url, "/harness/dsh-remote-worktree/handoff")
  assert.deepEqual(JSON.parse(prefixed.calls[0].options.body), { action: "arm", sessionId: "s1", name: "x" })

  const plain = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ fetch: plain.impl }, () => client.callHost("state", "s1"))
  assert.equal(plain.calls[0].url, ROUTE + "?sessionId=s1")
  assert.equal(plain.calls[0].options.method, "GET")

  const file = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ document: { baseURI: "file:///tmp/index.html" }, fetch: file.impl }, () =>
    client.callHost("state", "s1"),
  )
  assert.equal(file.calls[0].url, ROUTE + "?sessionId=s1")
  assert.equal(file.calls[0].options.method, "GET")

  const encoded = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ fetch: encoded.impl }, () => client.callHost("state", "s 1/2"))
  assert.equal(encoded.calls[0].url, ROUTE + "?sessionId=s%201%2F2")
})

test("callHost refuses an answer that is no handoff answer", async () => {
  const broken = fakeFetch({ status: 500, json: async () => ({}) })
  await assert.rejects(
    () => withGlobals({ fetch: broken.impl }, () => client.callHost("state", "s1")),
    /The Host answered HTTP 500 without a handoff answer\./,
  )
  const unreadable = fakeFetch({
    status: 502,
    json: async () => {
      throw new Error("not json")
    },
  })
  await assert.rejects(
    () => withGlobals({ fetch: unreadable.impl }, () => client.callHost("state", "s1")),
    /The Host answered HTTP 502 without a handoff answer\./,
  )
})

test("the controller keeps one snapshot object while nothing changes", async () => {
  const host = makeHost(() => ({ ok: true, state: { phase: "armed", name: "x" } }))
  const controller = client.createHandoffController(host, "s1")
  const first = controller.get()
  assert.equal(controller.get(), first)
  let notified = 0
  const unsubscribe = controller.subscribe(() => {
    notified += 1
  })
  await controller.run("state")
  const second = controller.get()
  assert.notEqual(second, first)
  assert.equal(second.state.phase, "armed")
  assert.equal(notified, 1)
  await controller.run("state")
  assert.equal(controller.get(), second)
  assert.equal(notified, 1)
  unsubscribe()
  await controller.run("state")
  assert.equal(notified, 1)
})

test("the controller runs one action at a time", async () => {
  let open
  const held = new Promise((resolve) => {
    open = resolve
  })
  const host = makeHost(() => held.then(() => ({ ok: true, state: { phase: "armed" } })))
  const controller = client.createHandoffController(host, "s1")
  const first = controller.run("arm", "x")
  const second = controller.run("arm", "y")
  assert.equal(first, second)
  assert.equal(host.calls.length, 1)
  const poll = controller.run("state")
  assert.equal(poll, first)
  open()
  await first
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].name, "x")
})

test("an action requested during a poll runs after it", async () => {
  const host = makeHost(async (action) => ({
    ok: true,
    state: { phase: action === "arm" ? "armed" : "idle" },
  }))
  const controller = client.createHandoffController(host, "s1")
  const poll = controller.run("state")
  const action = controller.run("arm", "x")
  assert.notEqual(action, poll)
  await Promise.all([poll, action])
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "arm"],
  )
  assert.equal(controller.get().state.phase, "armed")
})

test("a refusal and a transport failure both reach the snapshot", async () => {
  const refused = client.createHandoffController(makeHost(() => ({ ok: false, error: "nope" })), "s1")
  await refused.run("arm", "x")
  assert.equal(refused.get().error, "nope")
  assert.equal(refused.get().busy, false)

  const broken = client.createHandoffController(
    {
      call: async () => {
        throw new Error("network down")
      },
    },
    "s1",
  )
  const answer = await broken.run("state")
  assert.deepEqual(answer, { ok: false, error: "network down" })
  assert.equal(broken.get().error, "network down")
})

test("a transport failure is cleared by the next successful state poll", async () => {
  let mode = "ok"
  const state = { phase: "armed", name: "x" }
  const host = makeHost(() => {
    if (mode === "throw") throw new Error("network down")
    return { ok: true, state, cleanup: null }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  mode = "throw"
  await controller.run("state")
  const failed = controller.get()
  assert.equal(failed.error, "network down")
  assert.equal(failed.state.phase, "armed")
  mode = "ok"
  await controller.run("state")
  const recovered = controller.get()
  assert.equal(recovered.error, null)
  assert.equal(recovered.state.phase, "armed")
  assert.notEqual(recovered, failed)
  // The recovered snapshot is stable again while the poll returns the same state.
  await controller.run("state")
  assert.equal(controller.get(), recovered)
})

test("a transport failure of an action is cleared by the next successful state poll", async () => {
  let mode = "ok"
  const state = { phase: "armed", name: "x" }
  const host = makeHost(() => {
    if (mode === "throw") throw new Error("network down")
    return { ok: true, state, cleanup: null }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  mode = "throw"
  await controller.run("arm", "x")
  assert.equal(controller.get().error, "network down")
  assert.equal(controller.get().busy, false)
  mode = "ok"
  await controller.run("state")
  assert.equal(controller.get().error, null)
  assert.equal(controller.get().state.phase, "armed")
})

test("an explicit refusal stays readable across repeated identical state polls", async () => {
  let mode = "ok"
  const state = { phase: "failed", error: { code: "X", message: "m" } }
  const cleanup = makeCleanup("retained", { code: "K", message: "kept" })
  const host = makeHost(() => (mode === "refuse" ? { ok: false, error: "refused" } : { ok: true, state, cleanup }))
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  mode = "refuse"
  await controller.run("state")
  assert.equal(controller.get().error, "refused")
  mode = "ok"
  const refused = controller.get()
  await controller.run("state")
  await controller.run("state")
  assert.equal(controller.get(), refused)
  assert.equal(controller.get().error, "refused")
  assert.equal(controller.get().state.phase, "failed")
})

test("a failed action keeps its refusal through later state polls", async () => {
  let cleanup = makeCleanup("pending")
  const host = makeHost((action) => {
    if (action === "cleanup") {
      cleanup = makeCleanup("retained", { code: "WORKTREE_DIRTY", message: "dirty worktree" })
      return { ok: false, error: "dirty worktree", state: { phase: "idle" }, cleanup }
    }
    return { ok: true, state: { phase: "idle" }, cleanup }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  await controller.run("cleanup")
  assert.equal(controller.get().error, "dirty worktree")
  const refused = controller.get()
  await controller.run("state")
  await controller.run("state")
  assert.equal(controller.get(), refused)
  assert.equal(controller.get().error, "dirty worktree")
  assert.equal(controller.get().cleanup.status, "retained")
})

test("the New Session option arms the handoff when it is checked", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => ({
    ok: true,
    remoteBound: true,
    state: { phase: action === "arm" ? "armed" : "idle", name: null },
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  assert.equal(first.tree, null)
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-option"], "idle")
  const box = findAll(second.tree, "input")[0]
  assert.equal(box.props.type, "checkbox")
  assert.equal(box.props.checked, false)
  assert.equal(box.props.disabled, false)
  assert.equal(labelOf(second.tree), "New worktree")
  box.props.onChange({ target: { checked: true } })
  await settle()
  // The option sends no name: the tree is named by the Session identity.
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId, call.name]),
    [
      ["state", "s1", undefined],
      ["arm", "s1", undefined],
    ],
  )
  const third = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(third.tree, "input")[0].props.checked, true)
  assert.deepEqual(findAll(third.tree, "button"), [])
  for (const cleanup of cleanups) cleanup?.()
})

test("the New Session option disarms the handoff when it is unchecked", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => ({
    ok: true,
    remoteBound: true,
    state: { phase: action === "arm" ? "armed" : "idle" },
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  assert.equal(first.tree, null)
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  await settle()
  const armed = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(armed.tree, "input")[0].props.checked, true)
  findAll(armed.tree, "input")[0].props.onChange({ target: { checked: false } })
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "arm", "disarm"],
  )
  const disarmed = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(disarmed.tree, "input")[0].props.checked, false)
  for (const cleanup of cleanups) cleanup?.()
})

test("the option offers the way out of a held message", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "failed", error: { code: "X", message: "m" } },
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-option"], "failed")
  // A handoff that already started can only be settled, never disarmed.
  assert.equal(findAll(second.tree, "input")[0].props.disabled, true)
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Retry", "Discard"],
  )
  const reason = findAll(second.tree, "span").find((span) => span.props.title === "m")
  assert.ok(reason, "the reason of the hold is shown")
  buttons[1].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "cancel"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the option shows no action while a transfer runs", async () => {
  const React = makeReact()
  const Option = client.createOption(
    React,
    makeHost(async () => ({ ok: true, state: { phase: "holding" } })),
    makeBlocks(),
  )
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-option"], "holding")
  assert.equal(findAll(second.tree, "input")[0].props.disabled, true)
  assert.deepEqual(findAll(second.tree, "button"), [])
  const phase = findAll(second.tree, "span").find((span) => span.props.key === "phase")
  assert.equal(phase.children[0], "Transferring")
  for (const cleanup of cleanups) cleanup?.()
})

test("the option reports a refusal", async () => {
  const React = makeReact()
  const host = makeHost(async (action) =>
    action === "state"
      ? { ok: true, state: { phase: "idle" }, remoteBound: true }
      : { ok: false, error: "refused" },
  )
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const ready = render(React, Option, { sessionId: "s1" })
  findAll(ready.tree, "input")[0].props.onChange({ target: { checked: true } })
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  const error = findAll(second.tree, "span").find((span) => span.props.title === "refused")
  assert.ok(error, "the refusal is shown")
  assert.equal(error.children[0], "refused")
  assert.equal(findAll(second.tree, "input")[0].props.checked, false)
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "arm"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the option renders nothing without a Session", () => {
  const React = makeReact()
  const Option = client.createOption(React, makeHost(async () => ({ ok: true, state: {} })))
  const first = render(React, Option, {})
  assert.equal(first.tree, null)
  assert.deepEqual(
    first.effects.map((effect) => effect()),
    [undefined],
  )
})

test("the Session header shows nothing without a handoff", async () => {
  const React = makeReact()
  const Status = client.createStatus(React, makeHost(async () => ({ ok: true, state: { phase: "idle" } })))
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree, null)
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header shows the state and the way out of a held message", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "failed", error: { code: "X", message: "m" } },
  }))
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "failed")
  assert.equal(labelOf(second.tree), "Held")
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Retry", "Discard"],
  )
  buttons[0].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "retry"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header reports a refusal", async () => {
  const React = makeReact()
  const Status = client.createStatus(React, makeHost(async () => ({ ok: false, error: "refused" })))
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "idle")
  assert.equal(labelOf(second.tree), "Remote worktree")
  assert.deepEqual(findAll(second.tree, "button"), [])
  const error = findAll(second.tree, "span").find((span) => span.props.title === "refused")
  assert.ok(error, "the refusal is shown")
  assert.equal(error.children[0], "refused")
  for (const cleanup of cleanups) cleanup?.()
})

function makeBlocks() {
  const calls = []
  return {
    calls,
    set(sessionId, block) {
      calls.push([sessionId, block])
    },
  }
}

test("the option blocks the composer while the arm travels and releases it when it settles", async () => {
  const React = makeReact()
  let open
  const travelling = new Promise((resolve) => {
    open = resolve
  })
  const host = makeHost(async (action) => {
    if (action === "arm") await travelling
    return { ok: true, remoteBound: true, state: { phase: action === "arm" ? "armed" : "idle" } }
  })
  const blocks = makeBlocks()
  const Option = client.createOption(React, host, blocks)
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  // The composer is blocked before the arm reaches the Host, so the first message cannot overtake it.
  assert.deepEqual(blocks.calls, [["s1", { reason: "Preparing the remote worktree for this Session." }]])
  assert.equal(findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.checked, true)
  open()
  await settle()
  assert.deepEqual(blocks.calls[1], ["s1", undefined])
  for (const cleanup of cleanups) cleanup?.()
})

test("the option releases the composer when the arm fails", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "state") return { ok: true, state: { phase: "idle" }, remoteBound: true }
    throw new Error("network down")
  })
  const blocks = makeBlocks()
  const Option = client.createOption(React, host, blocks)
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  await settle()
  assert.deepEqual(blocks.calls[1], ["s1", undefined])
  const after = render(React, Option, { sessionId: "s1" })
  const box = findAll(after.tree, "input")[0]
  assert.equal(box.props.disabled, false)
  assert.equal(box.props.checked, false)
  const error = findAll(after.tree, "span").find((span) => span.props.title === "network down")
  assert.ok(error, "the failure is shown")
  for (const cleanup of cleanups) cleanup?.()
})

test("the option cannot request a worktree when the composer cannot be blocked", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({ ok: true, state: { phase: "armed" }, remoteBound: true }))
  const Option = client.createOption(React, host, undefined)
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Option, { sessionId: "s1" })
  const box = findAll(second.tree, "input")[0]
  assert.equal(box.props.disabled, true)
  const note = findAll(second.tree, "span").find((span) => span.props.key === "note")
  assert.ok(note, "the missing block registry is reported")
  box.props.onChange({ target: { checked: true } })
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("a refusal stays readable while the state keeps polling", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "arm") return { ok: false, error: "refused" }
    return { ok: true, state: { phase: "idle" }, remoteBound: true }
  })
  const blocks = makeBlocks()
  const Option = client.createOption(React, host, blocks)
  let poll = null
  let cleanups = []
  await withGlobals(
    {
      setInterval: (fn) => {
        poll = fn
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const rendered = render(React, Option, { sessionId: "s1" })
      cleanups = rendered.effects.map((effect) => effect())
    },
  )
  await settle()
  findAll(render(React, Option, { sessionId: "s1" }).tree, "input")[0].props.onChange({
    target: { checked: true },
  })
  await settle()
  const refused = render(React, Option, { sessionId: "s1" })
  assert.ok(findAll(refused.tree, "span").find((span) => span.props.title === "refused"))
  // A poll that reports the same phase must not wipe the refusal the user still has to read.
  poll()
  await settle()
  const polled = render(React, Option, { sessionId: "s1" })
  assert.ok(findAll(polled.tree, "span").find((span) => span.props.title === "refused"))
  // A new action clears it.
  findAll(polled.tree, "input")[0].props.onChange({ target: { checked: false } })
  await settle()
  const cleared = render(React, Option, { sessionId: "s1" })
  assert.equal(findAll(cleared.tree, "span").find((span) => span.props.title === "refused"), undefined)
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header shows an archive warning without offering a retry", async () => {
  const React = makeReact()
  const Status = client.createStatus(
    React,
    makeHost(async () => ({
      ok: true,
      state: {
        phase: "delivered",
        archiveError: { code: "ARCHIVE_FAILED", message: "the workspace refused the archive" },
      },
    })),
  )
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "delivered")
  assert.deepEqual(findAll(second.tree, "button"), [])
  const warning = findAll(second.tree, "span").find((span) => span.props.key === "archive")
  assert.ok(warning, "the archive warning is shown")
  assert.equal(warning.children[0], "the workspace refused the archive")
  for (const cleanup of cleanups) cleanup?.()
})

test("callHost posts cleanup and dismiss with only the Session identity", async () => {
  const answer = { ok: true, state: { phase: "idle" }, cleanup: null }
  const fake = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ fetch: fake.impl }, async () => {
    await client.callHost("cleanup", "s1")
    await client.callHost("dismiss", "s1")
  })
  assert.deepEqual(
    fake.calls.map((call) => call.url),
    [ROUTE, ROUTE],
  )
  assert.deepEqual(
    fake.calls.map((call) => JSON.parse(call.options.body)),
    [
      { action: "cleanup", sessionId: "s1" },
      { action: "dismiss", sessionId: "s1" },
    ],
  )
})

test("the controller carries the cleanup record and keeps the snapshot while it is unchanged", async () => {
  const record = makeCleanup("pending", { code: "CLEANUP_PENDING", message: "The remote host is unreachable." })
  const host = makeHost(async () => ({ ok: true, state: { phase: "idle" }, cleanup: record }))
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  const first = controller.get()
  assert.deepEqual(first.cleanup, record)
  await controller.run("state")
  assert.equal(controller.get(), first)
})

test("cleanup pending, retained, and blocked each offer retry cleanup, dismiss, and permanent keep", async () => {
  const cases = [
    ["pending", "Cleanup pending"],
    ["retained", "Worktree kept"],
    ["blocked", "Cleanup blocked"],
  ]
  for (const [status, label] of cases) {
    const React = makeReact()
    const host = makeHost(async () => ({
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup(status, { code: "STILL_THERE", message: "worktree still present" }),
    }))
    const Status = client.createStatus(React, host)
    const first = render(React, Status, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    const second = render(React, Status, { sessionId: "s1" })
    assert.equal(second.tree.props["data-remote-worktree"], "idle")
    assert.equal(second.tree.props["data-remote-worktree-cleanup"], status)
    const statusSpan = findAll(second.tree, "span").find((span) => span.props.key === "cleanup-status")
    assert.equal(statusSpan.children[0], label)
    assert.deepEqual(
      findAll(second.tree, "button").map((button) => button.children[0]),
      ["Retry cleanup", "Dismiss", "Keep permanently"],
    )
    for (const cleanup of cleanups) cleanup?.()
  }
})

test("the Session header shows a cleanup reason without a handoff", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "idle" },
    cleanup: makeCleanup("retained", {
      code: "WORKTREE_DIRTY",
      message: "The worktree has uncommitted changes; it was left in place.",
    }),
  }))
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "idle")
  assert.equal(second.tree.props["data-remote-worktree-cleanup"], "retained")
  const reason = findAll(second.tree, "span").find((span) => span.props.key === "cleanup-reason")
  assert.equal(reason.children[0], "The worktree has uncommitted changes; it was left in place.")
  assert.ok(reason.props.title, "the cleanup reason keeps its full text")
  assert.deepEqual(
    findAll(second.tree, "button").map((button) => button.children[0]),
    ["Retry cleanup", "Dismiss", "Keep permanently"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("Retry cleanup sends the cleanup action and a cleared result leaves only the restore action", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "cleanup") return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
    return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("pending") }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  findAll(second.tree, "button")[0].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId, call.name]),
    [
      ["state", "s1", undefined],
      ["cleanup", "s1", undefined],
    ],
  )
  const third = render(React, Status, { sessionId: "s1" })
  assert.equal(third.tree.props["data-remote-worktree-cleanup"], "removed")
  const statusSpan = findAll(third.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(statusSpan.children[0], "Worktree cleared")
  assert.deepEqual(
    findAll(third.tree, "button").map((button) => button.children[0]),
    ["Restore worktree"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("a removed cleanup offers only the explicit restore action", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({ ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }))
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree-cleanup"], "removed")
  assert.deepEqual(
    findAll(second.tree, "button").map((button) => button.children[0]),
    ["Restore worktree"],
  )
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("Restore worktree sends the restore action and a retained result offers cleanup again", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "restore") {
      return {
        ok: true,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", {
          code: "WORKTREE_RESTORED",
          message: "The remote worktree was restored from its recorded ownership records and is retained; run cleanup again to remove it later.",
        }),
      }
    }
    return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Restore worktree"],
  )
  buttons[0].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId, call.name]),
    [
      ["state", "s1", undefined],
      ["restore", "s1", undefined],
    ],
  )
  const third = render(React, Status, { sessionId: "s1" })
  assert.equal(third.tree.props["data-remote-worktree-cleanup"], "retained")
  assert.deepEqual(
    findAll(third.tree, "button").map((button) => button.children[0]),
    ["Retry cleanup", "Dismiss", "Keep permanently"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("Dismiss clears the cleanup notice without requesting a cleanup", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "dismiss") return { ok: true, state: { phase: "idle" }, cleanup: null }
    if (action === "cleanup") return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
    return {
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup("retained", { code: "KEPT", message: "kept" }),
    }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Retry cleanup", "Dismiss", "Keep permanently"],
  )
  buttons[1].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "dismiss"],
  )
  assert.equal(host.calls.some((call) => call.action === "cleanup"), false)
  assert.equal(render(React, Status, { sessionId: "s1" }).tree, null)
  for (const cleanup of cleanups) cleanup?.()
})

test("cleanup status coexists with a held handoff without mixing actions", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "cleanup") {
      return {
        ok: true,
        state: { phase: "failed", error: { code: "X", message: "hold failed" } },
        cleanup: makeCleanup("removed"),
      }
    }
    return {
      ok: true,
      state: { phase: "failed", error: { code: "X", message: "hold failed" } },
      cleanup: makeCleanup("retained", { code: "WORKTREE_DIRTY", message: "dirty worktree" }),
    }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.equal(second.tree.props["data-remote-worktree"], "failed")
  assert.equal(second.tree.props["data-remote-worktree-cleanup"], "retained")
  assert.equal(labelOf(second.tree), "Held")
  const buttons = findAll(second.tree, "button")
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ["Retry", "Discard", "Retry cleanup", "Dismiss", "Keep permanently"],
  )
  buttons[2].props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "cleanup"],
  )
  const third = render(React, Status, { sessionId: "s1" })
  assert.equal(third.tree.props["data-remote-worktree"], "failed")
  assert.equal(third.tree.props["data-remote-worktree-cleanup"], "removed")
  assert.deepEqual(
    findAll(third.tree, "button").map((button) => button.children[0]),
    ["Retry", "Discard", "Restore worktree"],
  )
  for (const cleanup of cleanups) cleanup?.()
})

test("cleanup actions run one at a time", async () => {
  let open
  const held = new Promise((resolve) => {
    open = resolve
  })
  const host = makeHost(async (action) => {
    if (action === "cleanup") {
      await held
      return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("removed") }
    }
    if (action === "dismiss") return { ok: true, state: { phase: "idle" }, cleanup: null }
    return { ok: true, state: { phase: "idle" }, cleanup: makeCleanup("pending") }
  })
  const controller = client.createHandoffController(host, "s1")
  await controller.run("state")
  const cleanup = controller.run("cleanup")
  const again = controller.run("cleanup")
  const dismiss = controller.run("dismiss")
  const poll = controller.run("state")
  assert.equal(again, cleanup)
  assert.equal(dismiss, cleanup)
  assert.equal(poll, cleanup)
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "cleanup"],
  )
  open()
  await cleanup
  assert.equal(controller.get().cleanup.status, "removed")
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "cleanup"],
  )
})

test("a cleanup refusal stays readable while the state keeps polling", async () => {
  const React = makeReact()
  const refused = "The worktree has uncommitted changes; it was left in place."
  const host = makeHost(async (action) => {
    if (action === "cleanup") {
      return {
        ok: false,
        error: refused,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", { code: "WORKTREE_DIRTY", message: refused }),
      }
    }
    return {
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup("retained", { code: "WORKTREE_DIRTY", message: refused }),
    }
  })
  const Status = client.createStatus(React, host)
  let poll = null
  let cleanups = []
  await withGlobals(
    {
      setInterval: (fn) => {
        poll = fn
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const rendered = render(React, Status, { sessionId: "s1" })
      cleanups = rendered.effects.map((effect) => effect())
    },
  )
  await settle()
  const offered = render(React, Status, { sessionId: "s1" })
  findAll(offered.tree, "button")[0].props.onClick()
  await settle()
  const failed = render(React, Status, { sessionId: "s1" })
  assert.ok(findAll(failed.tree, "span").find((span) => span.props.title === refused))
  poll()
  await settle()
  const polled = render(React, Status, { sessionId: "s1" })
  assert.ok(findAll(polled.tree, "span").find((span) => span.props.title === refused))
  assert.equal(polled.tree.props["data-remote-worktree-cleanup"], "retained")
  for (const cleanup of cleanups) cleanup?.()
})

test("a worktree can be kept permanently and released for cleanup again", async () => {
  const React = makeReact()
  const host = makeHost(async (action) => {
    if (action === "keep") {
      return {
        ok: true,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", { code: "USER_KEEP", message: "kept by the user" }, { keep: true }),
      }
    }
    if (action === "unkeep") {
      return {
        ok: true,
        state: { phase: "idle" },
        cleanup: makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" }, { keep: false }),
      }
    }
    return {
      ok: true,
      state: { phase: "idle" },
      cleanup: makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" }),
    }
  })
  const Status = client.createStatus(React, host)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.deepEqual(buttonLabels(second.tree), ["Retry cleanup", "Dismiss", "Keep permanently"])
  buttonNamed(second.tree, "Keep permanently").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "keep"],
  )
  const kept = render(React, Status, { sessionId: "s1" })
  assert.equal(kept.tree.props["data-remote-worktree-cleanup"], "retained")
  const keptStatus = findAll(kept.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(keptStatus.children[0], "Worktree kept permanently")
  assert.equal(keptStatus.props["data-cleanup-keep"], "true")
  const reason = findAll(kept.tree, "span").find((span) => span.props.key === "cleanup-reason")
  assert.equal(reason.children[0], "kept by the user")
  // A kept worktree offers no cleanup retry or keep prompt, only the release and the dismissal.
  assert.deepEqual(buttonLabels(kept.tree), ["Allow cleanup", "Dismiss"])
  buttonNamed(kept.tree, "Allow cleanup").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state", "keep", "unkeep"],
  )
  const released = render(React, Status, { sessionId: "s1" })
  const releasedStatus = findAll(released.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(releasedStatus.children[0], "Worktree kept")
  assert.equal(releasedStatus.props["data-cleanup-keep"], undefined)
  assert.deepEqual(buttonLabels(released.tree), ["Retry cleanup", "Dismiss", "Keep permanently"])
  for (const cleanup of cleanups) cleanup?.()
})

test("the Session header opens the target Session only through the public uiWorkspace service", async () => {
  const state = {
    phase: "delivered",
    targetSessionId: "s2",
    remotePath: "/work/demo-tree",
    worktreePath: "/work/demo-old",
    localMirror: "/mirror/demo",
  }
  const opened = []
  const workspace = {
    openSession(sessionId) {
      opened.push(sessionId)
    },
  }
  const React = makeReact()
  const host = makeHost(async () => ({ ok: true, state }))
  const Status = client.createStatus(React, host, () => workspace)
  const first = render(React, Status, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(React, Status, { sessionId: "s1" })
  assert.deepEqual(buttonLabels(second.tree), ["Open", "Copy path", "Copy local mirror"])
  buttonNamed(second.tree, "Open").props.onClick()
  assert.deepEqual(opened, ["s2"])
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of cleanups) cleanup?.()

  const unavailable = [
    { state, resolve: undefined },
    { state, resolve: () => ({}) },
    {
      state,
      resolve: () => {
        throw new Error("uiWorkspace is absent")
      },
    },
    { state: { phase: "delivered", remotePath: "/work/demo-tree", localMirror: "/mirror/demo" }, resolve: () => workspace },
  ]
  for (const entry of unavailable) {
    const ReactCase = makeReact()
    const hostCase = makeHost(async () => ({ ok: true, state: entry.state }))
    const StatusCase = client.createStatus(ReactCase, hostCase, entry.resolve)
    const firstCase = render(ReactCase, StatusCase, { sessionId: "s1" })
    const caseCleanups = firstCase.effects.map((effect) => effect())
    await settle()
    const treeCase = render(ReactCase, StatusCase, { sessionId: "s1" }).tree
    assert.equal(buttonNamed(treeCase, "Open"), undefined)
    assert.deepEqual(buttonLabels(treeCase), ["Copy path", "Copy local mirror"])
    for (const cleanup of caseCleanups) cleanup?.()
  }
  assert.deepEqual(opened, ["s2"])

  const failing = makeReact()
  const throwing = {
    openSession() {
      throw new Error("the Session is gone")
    },
  }
  const failingHost = makeHost(async () => ({ ok: true, state }))
  const FailingStatus = client.createStatus(failing, failingHost, () => throwing)
  const firstFailing = render(failing, FailingStatus, { sessionId: "s1" })
  const failingCleanups = firstFailing.effects.map((effect) => effect())
  await settle()
  const offered = render(failing, FailingStatus, { sessionId: "s1" }).tree
  buttonNamed(offered, "Open").props.onClick()
  const failed = render(failing, FailingStatus, { sessionId: "s1" }).tree
  const note = findAll(failed, "span").find((span) => span.props["data-remote-worktree-note"] === "open.failed")
  assert.ok(note, "the open failure is shown as a local note")
  assert.equal(note.children[0], "Could not open the target Session.")
  assert.equal(failed.props["data-remote-worktree"], "delivered")
  assert.deepEqual(
    failingHost.calls.map((call) => call.action),
    ["state"],
  )
  for (const cleanup of failingCleanups) cleanup?.()
})

test("the header copies the remote path and the local mirror", async () => {
  const writes = []
  const clipboard = {
    writeText: async (value) => {
      writes.push(value)
    },
  }
  await withClipboard(clipboard, async () => {
    const React = makeReact()
    const state = {
      phase: "delivered",
      remotePath: "/work/demo-tree",
      worktreePath: "/work/demo-old",
      localMirror: "/mirror/demo",
    }
    const host = makeHost(async () => ({ ok: true, state }))
    const Status = client.createStatus(React, host)
    const first = render(React, Status, { sessionId: "s1" })
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    const second = render(React, Status, { sessionId: "s1" })
    assert.deepEqual(buttonLabels(second.tree), ["Copy path", "Copy local mirror"])
    buttonNamed(second.tree, "Copy path").props.onClick()
    await settle()
    assert.deepEqual(writes, ["/work/demo-tree"])
    const copied = render(React, Status, { sessionId: "s1" }).tree
    const note = findAll(copied, "span").find((span) => span.props["data-remote-worktree-note"] === "copy.copied")
    assert.equal(note.children[0], "Copied")
    buttonNamed(copied, "Copy local mirror").props.onClick()
    await settle()
    assert.deepEqual(writes, ["/work/demo-tree", "/mirror/demo"])
    for (const cleanup of cleanups) cleanup?.()
  })

  await withClipboard(
    {
      writeText: async (value) => {
        writes.push(value)
      },
    },
    async () => {
      const React = makeReact()
      const host = makeHost(async () => ({
        ok: true,
        state: { phase: "delivered", remotePath: null, worktreePath: "/work/demo-old", localMirror: null },
      }))
      const Status = client.createStatus(React, host)
      const first = render(React, Status, { sessionId: "s1" })
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      const tree = render(React, Status, { sessionId: "s1" }).tree
      assert.deepEqual(buttonLabels(tree), ["Copy path"])
      buttonNamed(tree, "Copy path").props.onClick()
      await settle()
      assert.equal(writes.at(-1), "/work/demo-old")
      for (const cleanup of cleanups) cleanup?.()
    },
  )
})

test("a clipboard failure shows a temporary note and leaves the state snapshot alone", async () => {
  let poll = null
  const rejecting = {
    writeText: async () => {
      throw new Error("clipboard denied")
    },
  }
  await withClipboard(rejecting, async () => {
    await withGlobals(
      {
        setInterval: (fn) => {
          poll = fn
          return 0
        },
        clearInterval: () => undefined,
      },
      async () => {
        const React = makeReact()
        const host = makeHost(async () => ({
          ok: true,
          state: { phase: "delivered", remotePath: "/work/demo-tree" },
        }))
        const Status = client.createStatus(React, host)
        const first = render(React, Status, { sessionId: "s1" })
        const cleanups = first.effects.map((effect) => effect())
        await settle()
        const offered = render(React, Status, { sessionId: "s1" }).tree
        buttonNamed(offered, "Copy path").props.onClick()
        await settle()
        assert.deepEqual(
          host.calls.map((call) => call.action),
          ["state"],
        )
        const failed = render(React, Status, { sessionId: "s1" }).tree
        const note = findAll(failed, "span").find((span) => span.props["data-remote-worktree-note"] === "copy.failed")
        assert.ok(note, "the copy failure is shown")
        assert.equal(note.children[0], "Could not copy to the clipboard.")
        assert.equal(failed.props["data-remote-worktree"], "delivered")
        assert.equal(labelOf(failed), "Delivered")
        // The poll of the snapshot keeps working and still reads the same delivered state.
        poll()
        await settle()
        assert.deepEqual(
          host.calls.map((call) => call.action),
          ["state", "state"],
        )
        const afterPoll = render(React, Status, { sessionId: "s1" }).tree
        assert.equal(afterPoll.props["data-remote-worktree"], "delivered")
        assert.equal(labelOf(afterPoll), "Delivered")

        // The note is local and temporary: its effect clears it after a few seconds.
        const offeredAgain = render(React, Status, { sessionId: "s1" })
        assert.equal(typeof offeredAgain.effects[1], "function")
        let timerFn = null
        let timerDelay = null
        const cleared = []
        await withGlobals(
          {
            setTimeout: (fn, ms) => {
              timerFn = fn
              timerDelay = ms
              return 77
            },
            clearTimeout: (id) => {
              cleared.push(id)
            },
          },
          () => {
            const timerCleanup = offeredAgain.effects[1]()
            assert.equal(typeof timerCleanup, "function")
            timerCleanup()
          },
        )
        assert.equal(timerDelay, 3000)
        assert.equal(typeof timerFn, "function")
        assert.deepEqual(cleared, [77])
        timerFn()
        const expired = render(React, Status, { sessionId: "s1" }).tree
        assert.equal(
          findAll(expired, "span").find((span) => span.props["data-remote-worktree-note"]),
          undefined,
        )
        for (const cleanup of cleanups) cleanup?.()
      },
    )
  })

  for (const clipboard of [undefined, {}]) {
    await withClipboard(clipboard, async () => {
      const React = makeReact()
      const host = makeHost(async () => ({
        ok: true,
        state: { phase: "delivered", remotePath: "/work/demo-tree" },
      }))
      const Status = client.createStatus(React, host)
      const first = render(React, Status, { sessionId: "s1" })
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      const tree = render(React, Status, { sessionId: "s1" }).tree
      buttonNamed(tree, "Copy path").props.onClick()
      await settle()
      const failed = render(React, Status, { sessionId: "s1" }).tree
      const note = findAll(failed, "span").find((span) => span.props["data-remote-worktree-note"] === "copy.failed")
      assert.ok(note, "a missing clipboard degrades to the same note")
      assert.equal(failed.props["data-remote-worktree"], "delivered")
      for (const cleanup of cleanups) cleanup?.()
    })
  }
})

test("the Client registers its dictionaries through Locale and renders its translator", async () => {
  const React = makeReact()
  const module = registered.factory(() => React)
  const registrations = []
  const effectLabels = []
  let dictionary = null
  const locale = {
    register(namespace, dict) {
      registrations.push([namespace, dict])
      dictionary = dict
      return () => undefined
    },
    bind() {
      return (key) => dictionary.zh[key] ?? key
    },
  }
  const workspace = { openSession() {} }
  const slots = []
  const ctx = {
    conversation: { blocks: makeBlocks() },
    locale,
    get(name) {
      if (name === "locale") return locale
      if (name === "uiWorkspace") return workspace
      return undefined
    },
    effect(fn, label) {
      effectLabels.push(label)
      return fn()
    },
    slots: {
      inject(owner, register) {
        return register()
      },
      register(spec, component) {
        slots.push({ spec, component })
        return () => undefined
      },
    },
  }
  module.apply(ctx)
  assert.equal(registrations.length, 1)
  const [namespace, registeredDict] = registrations[0]
  assert.equal(namespace, "remote-worktree")
  assert.deepEqual(Object.keys(registeredDict.en).sort(), Object.keys(registeredDict.zh).sort())
  for (const key of [
    "action.keep",
    "action.unkeep",
    "action.open",
    "action.copyPath",
    "action.copyMirror",
    "cleanup.panelTitle",
    "cleanup.listFailed",
    "cleanup.actionFailed",
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(registeredDict.en, key), "the dictionary has " + key)
    assert.ok(Object.prototype.hasOwnProperty.call(registeredDict.zh, key), "the dictionary has zh " + key)
  }
  assert.deepEqual(effectLabels, ["remote-worktree:locale"])
  assert.deepEqual(
    slots.map((slot) => [slot.spec.name, slot.spec.locale]),
    [
      ["conversation.hero.options", "remote-worktree"],
      ["conversation.session.header.actions", "remote-worktree"],
      ["shell.overlay", "remote-worktree"],
    ],
  )

  const Option = slots[0].component
  const translateZh = (key) => registeredDict.zh[key] ?? key
  const translateMissing = (key) => key
  const optionAnswer = {
    status: 200,
    json: async () => ({ ok: true, state: { phase: "idle" }, remoteBound: true }),
  }
  await withGlobals(
    {
      fetch: async () => optionAnswer,
      setInterval: () => 0,
      clearInterval: () => undefined,
    },
    async () => {
      const optionFirst = render(React, Option, { sessionId: "s1", t: translateZh })
      assert.equal(optionFirst.tree, null)
      const optionCleanups = optionFirst.effects.map((effect) => effect())
      await settle()
      assert.equal(labelOf(render(React, Option, { sessionId: "s1", t: translateZh }).tree), "新建工作树")
      assert.equal(labelOf(render(React, Option, { sessionId: "s1", t: translateMissing }).tree), "New worktree")
      for (const cleanup of optionCleanups) cleanup?.()
    },
  )

  const host = makeHost(async () => ({
    ok: true,
    state: {
      phase: "failed",
      targetSessionId: "s2",
      remotePath: "/work/demo-tree",
      worktreePath: "/work/demo-old",
      localMirror: "/mirror/demo",
    },
    cleanup: makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" }, { keep: true }),
  }))
  const statusReact = makeReact()
  const Status = client.createStatus(statusReact, host, () => workspace)
  const first = render(statusReact, Status, { sessionId: "s1", t: translateZh })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const second = render(statusReact, Status, { sessionId: "s1", t: translateZh })
  assert.equal(labelOf(second.tree), "已暂留")
  const status = findAll(second.tree, "span").find((span) => span.props.key === "cleanup-status")
  assert.equal(status.children[0], "工作树已永久保留")
  assert.equal(status.props["data-cleanup-keep"], "true")
  assert.deepEqual(buttonLabels(second.tree), [
    "重试",
    "丢弃",
    "允许清理",
    "忽略",
    "打开",
    "复制路径",
    "复制本地镜像",
  ])
  for (const cleanup of cleanups) cleanup?.()
})

test("the applied Client omits Open when its context exposes no uiWorkspace service", async () => {
  const React = makeReact()
  const module = registered.factory(() => React)
  const slots = []
  const ctx = {
    conversation: { blocks: makeBlocks() },
    get(name) {
      if (name === "uiWorkspace") throw new Error("the service is not available")
      return undefined
    },
    slots: {
      inject(owner, register) {
        return register()
      },
      register(spec, component) {
        slots.push({ spec, component })
        return () => undefined
      },
    },
  }
  module.apply(ctx)
  assert.equal(slots[1].spec.locale, undefined)
  const iterations = []
  const answer = {
    status: 200,
    json: async () => ({
      ok: true,
      state: { phase: "delivered", targetSessionId: "s2", remotePath: "/work/demo-tree" },
    }),
  }
  const fetchImpl = async () => {
    iterations.push(1)
    return answer
  }
  let tree
  let cleanups = []
  await withGlobals(
    {
      fetch: fetchImpl,
      setInterval: () => 0,
      clearInterval: () => undefined,
    },
    async () => {
      const first = render(React, slots[1].component, { sessionId: "s1" })
      cleanups = first.effects.map((effect) => effect())
      await settle()
      tree = render(React, slots[1].component, { sessionId: "s1" }).tree
    },
  )
  assert.equal(tree.props["data-remote-worktree"], "delivered")
  assert.deepEqual(buttonLabels(tree), ["Copy path"])
  assert.equal(iterations.length, 1)
  for (const cleanup of cleanups) cleanup?.()
})

test("callCleanupList reads the cleanup route and refuses a malformed answer", async () => {
  const records = [makeCleanup("retained", { code: "STILL_THERE", message: "worktree still present" })]
  const answer = { ok: true, records }
  const desktop = fakeFetch({ status: 200, json: async () => answer })
  const fromDesktop = await withGlobals(
    { location: { protocol: "dsh-app:" }, fetch: desktop.impl },
    () => client.callCleanupList(),
  )
  assert.equal(desktop.calls[0].url, "/api/dsh-remote-worktree/cleanup")
  assert.equal(desktop.calls[0].options.method, "GET")
  assert.deepEqual(fromDesktop, answer)

  const prefixed = fakeFetch({ status: 200, json: async () => answer })
  await withGlobals({ document: { baseURI: "http://127.0.0.1:5106/harness/" }, fetch: prefixed.impl }, () =>
    client.callCleanupList(),
  )
  assert.equal(prefixed.calls[0].url, "/harness/dsh-remote-worktree/cleanup")

  const malformed = fakeFetch({ status: 500, json: async () => ({}) })
  await assert.rejects(
    () => withGlobals({ fetch: malformed.impl }, () => client.callCleanupList()),
    /The Host answered HTTP 500 without a cleanup list\./,
  )
})

test("the New Session option stays hidden while the Session is not bound to a remote mirror", async () => {
  for (const remoteBound of [false, undefined]) {
    const React = makeReact()
    const host = makeHost(async () => ({
      ok: true,
      state: { phase: "idle" },
      ...(remoteBound === undefined ? {} : { remoteBound }),
    }))
    const Option = client.createOption(React, host, makeBlocks())
    const first = render(React, Option, { sessionId: "s1" })
    assert.equal(first.tree, null)
    const cleanups = first.effects.map((effect) => effect())
    await settle()
    assert.equal(render(React, Option, { sessionId: "s1" }).tree, null)
    assert.equal(host.calls.length, 1)
    for (const cleanup of cleanups) cleanup?.()
  }
})

test("the New Session option appears once remoteBound turns true and keeps polling every 2s", async () => {
  let bound = false
  let poll = null
  let delay = null
  const host = makeHost(async () => ({ ok: true, state: { phase: "idle" }, remoteBound: bound }))
  const React = makeReact()
  const Option = client.createOption(React, host, makeBlocks())
  await withGlobals(
    {
      setInterval: (fn, ms) => {
        poll = fn
        delay = ms
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const first = render(React, Option, { sessionId: "s1" })
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      assert.equal(delay, 2000)
      assert.equal(typeof poll, "function")
      assert.equal(render(React, Option, { sessionId: "s1" }).tree, null)
      bound = true
      poll()
      await settle()
      const shown = render(React, Option, { sessionId: "s1" })
      assert.ok(shown.tree, "the option appears once the Session is remote-bound")
      assert.equal(shown.tree.props["data-remote-worktree-option"], "idle")
      assert.equal(labelOf(shown.tree), "New worktree")
      bound = false
      poll()
      await settle()
      assert.equal(render(React, Option, { sessionId: "s1" }).tree, null)
      for (const cleanup of cleanups) cleanup?.()
    },
  )
})

test("an armed handoff keeps its option even when the Session is not reported remote-bound", async () => {
  const React = makeReact()
  const host = makeHost(async () => ({
    ok: true,
    state: { phase: "armed" },
    remoteBound: false,
  }))
  const Option = client.createOption(React, host, makeBlocks())
  const first = render(React, Option, { sessionId: "s1" })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const shown = render(React, Option, { sessionId: "s1" })
  assert.equal(shown.tree.props["data-remote-worktree-option"], "armed")
  assert.equal(findAll(shown.tree, "input")[0].props.checked, true)
  for (const cleanup of cleanups) cleanup?.()
})

test("the global cleanup panel renders nothing while no record still owns a worktree", async () => {
  const records = []
  const host = makeHost(
    () => ({ ok: true }),
    () => ({ ok: true, records }),
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  let poll = null
  let delay = null
  let cleared = null
  await withGlobals(
    {
      setInterval: (fn, ms) => {
        poll = fn
        delay = ms
        return 7
      },
      clearInterval: (id) => {
        cleared = id
      },
    },
    async () => {
      const first = render(React, Panel, {})
      assert.equal(first.tree, null)
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      assert.equal(delay, 2000)
      assert.equal(render(React, Panel, {}).tree, null)
      records.push(makeCleanup("removed"))
      poll()
      await settle()
      assert.equal(render(React, Panel, {}).tree, null, "the removed record stays out of the panel")
      assert.equal(host.lists.length, 2)
      for (const cleanup of cleanups) cleanup?.()
      assert.equal(cleared, 7)
    },
  )
})

test("the global cleanup panel shows short ids, statuses, reasons and actions of active records", async () => {
  const uuid = "01234567-89ab-cdef-0123-456789abcdef"
  const records = [
    makeCleanup(
      "pending",
      { code: "UNREACHABLE", message: "The remote host is unreachable." },
      { sessionId: "s1", branch: "dsh/0123456789ab" },
    ),
    makeCleanup(
      "retained",
      { code: "USER_KEEP", message: "kept by the user" },
      { sessionId: "s2", branch: "", keep: true },
    ),
    makeCleanup("blocked", null, { sessionId: uuid, branch: "" }),
    makeCleanup("removed", { code: "GONE", message: "gone" }, { sessionId: "s4", branch: "dsh/gone" }),
  ]
  const host = makeHost(
    () => ({ ok: true }),
    () => ({ ok: true, records }),
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  const first = render(React, Panel, {})
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const tree = render(React, Panel, {}).tree
  assert.equal(tree.type, "section")
  assert.equal(tree.props["data-remote-worktree-cleanup-panel"], "true")
  assert.equal(tree.props.style.position, "fixed")
  assert.equal(tree.props.style.right, 12)
  assert.equal(tree.props.style.bottom, 12)
  assert.equal(tree.props.style.overflowY, "auto")
  const title = findAll(tree, "span").find((span) => span.props.key === "panel-title")
  assert.equal(title.children[0], "Worktree cleanup")
  const rows = cleanupRows(tree)
  assert.deepEqual(
    rows.map((row) => row.props["data-remote-worktree-cleanup-row"]),
    ["pending", "retained", "blocked"],
  )
  assert.deepEqual(
    rows.map((row) => row.props["data-remote-worktree-cleanup-id"]),
    ["dsh/0123456789ab", "s2", "01234567…"],
  )
  const statusLabels = rows.map(
    (row) => findAll(row, "span").find((span) => span.props.key === "status").children[0],
  )
  assert.deepEqual(statusLabels, ["Cleanup pending", "Worktree kept permanently", "Cleanup blocked"])
  assert.deepEqual(buttonLabels(rows[0]), ["Retry cleanup", "Keep permanently", "Dismiss"])
  assert.deepEqual(buttonLabels(rows[1]), ["Allow cleanup", "Dismiss"])
  assert.deepEqual(buttonLabels(rows[2]), ["Retry cleanup", "Keep permanently", "Dismiss"])
  const reasons = rows.map(
    (row) => findAll(row, "span").find((span) => span.props.key === "reason")?.children[0],
  )
  assert.deepEqual(reasons, ["The remote host is unreachable.", "kept by the user", undefined])
  const text = treeText(tree)
  assert.equal(text.includes(uuid), false, "a full Session UUID is never shown")
  assert.equal(text.includes("dsh/gone"), false, "a removed record is not shown")
  for (const cleanup of cleanups) cleanup?.()
})

test("the global cleanup panel sends cleanup, keep, and unkeep for the record it shows", async () => {
  let record = makeCleanup(
    "retained",
    { code: "STILL_THERE", message: "worktree still present" },
    { sessionId: "s7" },
  )
  const host = makeHost(
    async (action) => {
      if (action === "keep") {
        record = makeCleanup(
          "retained",
          { code: "USER_KEEP", message: "kept by the user" },
          { sessionId: "s7", keep: true },
        )
        return { ok: true, state: { phase: "idle" }, cleanup: record }
      }
      if (action === "unkeep") {
        record = makeCleanup(
          "retained",
          { code: "STILL_THERE", message: "worktree still present" },
          { sessionId: "s7", keep: false },
        )
        return { ok: true, state: { phase: "idle" }, cleanup: record }
      }
      if (action === "cleanup") {
        record = makeCleanup("removed", null, { sessionId: "s7" })
        return { ok: true, state: { phase: "idle" }, cleanup: record }
      }
      return { ok: true, state: { phase: "idle" } }
    },
    () => ({ ok: true, records: [record] }),
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  const first = render(React, Panel, {})
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  let tree = render(React, Panel, {}).tree
  assert.deepEqual(buttonLabels(cleanupRows(tree)[0]), ["Retry cleanup", "Keep permanently", "Dismiss"])
  buttonNamed(tree, "Keep permanently").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId]),
    [["keep", "s7"]],
  )
  assert.equal(host.lists.length, 2)
  tree = render(React, Panel, {}).tree
  const kept = findAll(tree, "span").find((span) => span.props.key === "status")
  assert.equal(kept.children[0], "Worktree kept permanently")
  assert.deepEqual(buttonLabels(tree), ["Allow cleanup", "Dismiss"])
  buttonNamed(tree, "Allow cleanup").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId]),
    [
      ["keep", "s7"],
      ["unkeep", "s7"],
    ],
  )
  tree = render(React, Panel, {}).tree
  assert.deepEqual(buttonLabels(tree), ["Retry cleanup", "Keep permanently", "Dismiss"])
  buttonNamed(tree, "Retry cleanup").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId]),
    [
      ["keep", "s7"],
      ["unkeep", "s7"],
      ["cleanup", "s7"],
    ],
  )
  assert.equal(render(React, Panel, {}).tree, null)
  for (const cleanup of cleanups) cleanup?.()
})

test("the global cleanup panel sends dismiss for its record and hides once the list clears", async () => {
  let records = [makeCleanup("pending", { code: "PENDING", message: "waiting" }, { sessionId: "s9" })]
  const host = makeHost(
    async (action) => {
      if (action === "dismiss") {
        records = []
        return { ok: true, state: { phase: "idle" }, cleanup: null }
      }
      return { ok: true, state: { phase: "idle" } }
    },
    () => ({ ok: true, records }),
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  const first = render(React, Panel, {})
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const tree = render(React, Panel, {}).tree
  assert.deepEqual(buttonLabels(tree), ["Retry cleanup", "Keep permanently", "Dismiss"])
  buttonNamed(tree, "Dismiss").props.onClick()
  await settle()
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId]),
    [["dismiss", "s9"]],
  )
  assert.equal(host.lists.length, 2)
  assert.equal(render(React, Panel, {}).tree, null)
  for (const cleanup of cleanups) cleanup?.()
})

test("a failed cleanup action keeps the panel and shows only a generic hint", async () => {
  const secret = "secret-token-abc at /home/alice/private"
  let mode = "throw"
  const records = [
    makeCleanup(
      "retained",
      { code: "STILL_THERE", message: "worktree still present" },
      { sessionId: "s5" },
    ),
  ]
  const host = makeHost(
    async () => {
      if (mode === "throw") throw new Error(secret)
      return { ok: false, error: secret }
    },
    () => ({ ok: true, records }),
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  const first = render(React, Panel, {})
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  for (const nextMode of ["throw", "refuse"]) {
    mode = nextMode
    const tree = render(React, Panel, {}).tree
    buttonNamed(tree, "Retry cleanup").props.onClick()
    await settle()
    const failed = render(React, Panel, {}).tree
    assert.ok(failed, "the panel stays while the record still owns the worktree")
    const note = findAll(failed, "span").find(
      (span) => span.props["data-remote-worktree-cleanup-error"] === "cleanup.actionFailed",
    )
    assert.ok(note, "a generic failure hint is shown")
    assert.equal(note.children[0], "The cleanup request failed.")
    assert.equal(treeText(failed).includes(secret), false, "the raw failure never reaches the UI")
    assert.equal(findAll(failed, "button").every((button) => button.props.disabled === false), true)
    assert.equal(cleanupRows(failed).length, 1)
  }
  assert.deepEqual(
    host.calls.map((call) => call.action),
    ["cleanup", "cleanup"],
  )
  assert.equal(host.lists.length, 3)
  for (const cleanup of cleanups) cleanup?.()
})

test("a failed cleanup list poll keeps the last records and shows a generic hint", async () => {
  const secret = "secret-token-abc at /home/alice/private"
  let fail = false
  const records = [
    makeCleanup(
      "retained",
      { code: "STILL_THERE", message: "worktree still present" },
      { sessionId: "s6" },
    ),
  ]
  const host = makeHost(
    () => ({ ok: true, state: { phase: "idle" } }),
    () => {
      if (fail) throw new Error(secret)
      return { ok: true, records }
    },
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  let poll = null
  await withGlobals(
    {
      setInterval: (fn) => {
        poll = fn
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const first = render(React, Panel, {})
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      assert.ok(render(React, Panel, {}).tree)
      fail = true
      poll()
      await settle()
      const tree = render(React, Panel, {}).tree
      assert.ok(tree, "the panel keeps its last known records")
      const note = findAll(tree, "span").find(
        (span) => span.props["data-remote-worktree-cleanup-error"] === "cleanup.listFailed",
      )
      assert.ok(note)
      assert.equal(note.children[0], "Could not refresh the cleanup list.")
      assert.equal(treeText(tree).includes(secret), false)
      assert.equal(cleanupRows(tree).length, 1)
      fail = false
      poll()
      await settle()
      const recovered = render(React, Panel, {}).tree
      assert.equal(
        findAll(recovered, "span").find((span) => span.props["data-remote-worktree-cleanup-error"]),
        undefined,
      )
      for (const cleanup of cleanups) cleanup?.()
    },
  )
})

test("the global cleanup actions run one at a time and polls wait for the action", async () => {
  let open
  const held = new Promise((resolve) => {
    open = resolve
  })
  let record = makeCleanup(
    "retained",
    { code: "STILL_THERE", message: "worktree still present" },
    { sessionId: "s8" },
  )
  const host = makeHost(
    async (action) => {
      if (action === "cleanup") {
        await held
        record = makeCleanup("removed", null, { sessionId: "s8" })
        return { ok: true, state: { phase: "idle" }, cleanup: record }
      }
      return { ok: true, state: { phase: "idle" }, cleanup: record }
    },
    () => ({ ok: true, records: [record] }),
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  let poll = null
  await withGlobals(
    {
      setInterval: (fn) => {
        poll = fn
        return 0
      },
      clearInterval: () => undefined,
    },
    async () => {
      const first = render(React, Panel, {})
      const cleanups = first.effects.map((effect) => effect())
      await settle()
      const ready = render(React, Panel, {}).tree
      buttonNamed(ready, "Retry cleanup").props.onClick()
      const busyTree = render(React, Panel, {}).tree
      assert.equal(findAll(busyTree, "button").every((button) => button.props.disabled === true), true)
      buttonNamed(busyTree, "Dismiss").props.onClick()
      poll()
      await settle()
      assert.deepEqual(
        host.calls.map((call) => call.action),
        ["cleanup"],
      )
      assert.equal(host.lists.length, 1)
      open()
      await settle()
      assert.deepEqual(
        host.calls.map((call) => call.action),
        ["cleanup"],
      )
      assert.equal(host.lists.length, 2)
      assert.equal(render(React, Panel, {}).tree, null)
      for (const cleanup of cleanups) cleanup?.()
    },
  )
})

test("an action claimed while a poll is in flight publishes busy once and refuses a queued second action", async () => {
  let releasePoll
  const pollGate = new Promise((resolve) => {
    releasePoll = resolve
  })
  let pollCalls = 0
  const records = [
    makeCleanup(
      "retained",
      { code: "STILL_THERE", message: "worktree still present" },
      { sessionId: "s1" },
    ),
  ]
  const host = makeHost(
    async () => ({ ok: true, state: { phase: "idle" } }),
    async () => {
      pollCalls += 1
      if (pollCalls === 1) await pollGate
      return { ok: true, records }
    },
  )
  const controller = client.createCleanupController(host)
  const observed = []
  const unsubscribe = controller.subscribe(() => observed.push(controller.get()))
  const heldPoll = controller.poll()
  assert.equal(host.lists.length, 1, "the poll is held open")
  const first = controller.act("cleanup", "s1")
  assert.equal(controller.get().busy, true, "busy is published synchronously when the action is accepted")
  assert.equal(observed[observed.length - 1].busy, true)
  const second = controller.act("keep", "s1")
  const third = controller.act("dismiss", "s1")
  const fourth = controller.act("unkeep", "s1")
  assert.equal(controller.get().busy, true)
  assert.equal((await second).ok, false, "a second click while busy is refused")
  assert.equal((await third).ok, false, "a third click while busy is refused")
  assert.equal((await fourth).ok, false, "an unkeep click while busy is refused")
  assert.equal(host.calls.length, 0, "no queued action has reached the Host while the poll is held")
  assert.equal(host.lists.length, 1, "busy blocks additional polls until the action settles")
  releasePoll()
  await heldPoll
  const answer = await first
  assert.deepEqual(answer, { ok: true, state: { phase: "idle" } })
  assert.deepEqual(
    host.calls.map((call) => [call.action, call.sessionId]),
    [["cleanup", "s1"]],
    "exactly one accepted action reaches the Host",
  )
  assert.equal(host.lists.length, 2, "the accepted action refreshes the list after it settles")
  assert.equal(controller.get().busy, false)
  assert.equal(controller.get().error, null)
  assert.equal(observed[observed.length - 1].busy, false)
  unsubscribe()
})

test("the global cleanup panel renders its labels through the Locale translator", async () => {
  const dictionary = {
    "cleanup.panelTitle": "工作树清理",
    "cleanup.keptPermanently": "工作树已永久保留",
    "action.unkeep": "允许清理",
    "action.dismiss": "忽略",
  }
  const translateZh = (key) => dictionary[key] ?? key
  const records = [
    makeCleanup(
      "retained",
      { code: "USER_KEEP", message: "kept by the user" },
      { sessionId: "s3", keep: true },
    ),
  ]
  const host = makeHost(
    () => ({ ok: true }),
    () => ({ ok: true, records }),
  )
  const React = makeReact()
  const Panel = client.createCleanupOverlay(React, host)
  const first = render(React, Panel, { t: translateZh })
  const cleanups = first.effects.map((effect) => effect())
  await settle()
  const tree = render(React, Panel, { t: translateZh }).tree
  const title = findAll(tree, "span").find((span) => span.props.key === "panel-title")
  assert.equal(title.children[0], "工作树清理")
  const status = findAll(tree, "span").find((span) => span.props.key === "status")
  assert.equal(status.children[0], "工作树已永久保留")
  assert.deepEqual(buttonLabels(tree), ["允许清理", "忽略"])
  for (const cleanup of cleanups) cleanup?.()
})
