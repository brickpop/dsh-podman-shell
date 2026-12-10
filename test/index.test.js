// The executor inside a real cordis context, on the real LocalBashExecutor and
// schemastery (`pnpm install` first). Only the subprocess service is fake: it
// plays podman. Real-container behaviour is the manual smoke test in README.md.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { SANDBOX_UNAVAILABLE } from '@deepseek-ai/dsh-sandbox'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import PodmanBashExecutor from '../index.js'

const WORKSPACE = '/Users/me/project'
const IMAGE = `localhost/dsh-sandbox:${createHash('sha256').update(readFileSync(new URL('../Containerfile', import.meta.url))).digest('hex').slice(0, 12)}`
const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
/** Teardowns of the current test's setups: finish stray commands (whose
 * deadline timers would keep the process alive), then unload the plugin. */
const cleanups = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
const reader = (text = '') => ({ readFrom: () => ({ text, nextOffset: Buffer.byteLength(text), lossy: false }) })

/**
 * The executor mounted as `ctx.shell` over a fake podman. `respond(args)`
 * answers each podman client call with `{ exitCode, stdout }` (default:
 * success). Agent commands (`podman exec -i`) stay running until finished.
 */
async function setup({ respond = () => ({}), config = {}, mode = 'workspace-write' } = {}) {
  const calls = []
  const commands = []
  const ctx = new Context()
  ctx.provide('subprocess')
  ctx.provide('sandboxPolicy')
  ctx.sandboxPolicy = { defaultMode: mode, resolve: () => ({ mode, workspaceRoot: WORKSPACE }) }
  ctx.subprocess = {
    resolveExecutable: async () => '/usr/bin/podman',
    spawn: ({ argv }) => {
      const args = argv.slice(1)
      if (args[0] === 'exec' && args[1] === '-i') {
        const { promise, resolve } = Promise.withResolvers()
        commands.push({ argv, finish: (exitCode) => resolve({ exitCode, signal: null }) })
        return { done: promise, terminate: () => resolve({ exitCode: null, signal: 'SIGTERM' }), collected: { stdout: reader(), stderr: reader() } }
      }
      calls.push(args)
      const { exitCode = 0, stdout = '' } = respond(args) ?? {}
      return { done: Promise.resolve({ exitCode, signal: null }), terminate() {}, collected: { stdout: reader(stdout), stderr: reader() } }
    },
  }
  const fiber = ctx.plugin(PodmanBashExecutor, config)
  await fiber
  const shell = ctx.get('shell')
  cleanups.push(async () => {
    for (const command of commands) command.finish(0)
    await fiber.dispose()
  })
  const run = (command = 'true', sandboxPolicy) =>
    shell.execute(shell.resolve({ command, workdir: WORKSPACE, env: { HOME: '/Users/me' }, sandboxPolicy }))
  const starts = () => calls.filter((args) => args[0] === 'run')
  const named = (verb) => calls.filter((args) => args[0] === verb || (args[0] === 'container' && args[1] === verb))
  return { shell, calls, commands, run, starts, named, unload: () => fiber.dispose() }
}

const answer = (verb, reply) => (args) => (args[0] === verb ? reply : {})
const jobOf = (argv) => argv.find((arg) => arg.startsWith('DSH_JOB=')).slice('DSH_JOB='.length)
/** The `[job, signal]` of every in-container signal call. */
const signals = (named) => named('exec').map((args) => args.slice(-2))

test('mounts as ctx.shell, advertising the policy default mode', async () => {
  const { shell } = await setup({ mode: 'read-only' })
  assert.ok(shell instanceof PodmanBashExecutor)
  assert.equal(shell.sandboxMode, 'read-only')
})

test('one session container serves every command, with an in-memory home', async () => {
  const { run, starts, commands } = await setup()
  await run('echo one')
  await run('echo two')
  assert.equal(starts().length, 1)
  const start = starts()[0]
  assert.ok(start.join(' ').includes('type=tmpfs,destination=/home/agent'))
  assert.ok(start.includes(`${WORKSPACE}:${WORKSPACE}:rw`))
  assert.deepEqual(start.slice(-3), [IMAGE, 'catatonit', '-P'])

  const name = start[start.indexOf('--name') + 1]
  const [first, second] = commands.map((command) => command.argv)
  assert.equal(first[first.indexOf('-w') + 1], WORKSPACE)
  assert.deepEqual(first.slice(first.indexOf(name) + 1), ['bash', '-c', 'echo one'])
  assert.notEqual(jobOf(first), jobOf(second))
})

test('HOME is the sandbox home even when the host HOME is passed in', async () => {
  const { run, commands } = await setup()
  await run()
  const env = commands[0].argv.filter((_, i, argv) => argv[i - 1] === '-e')
  assert.ok(env.includes('HOME=/home/agent'))
  assert.ok(!env.includes('HOME=/Users/me'))
  assert.ok(env.includes('TERM=dumb'), 'the stock model-friendly environment still applies')
})

test('concurrent first commands start a single container', async () => {
  const { run, starts } = await setup()
  await Promise.all([run(), run(), run()])
  assert.equal(starts().length, 1)
})

test('a read-only policy gets its own container with a read-only workspace', async () => {
  const { run, starts } = await setup()
  await run()
  await run('ls', { mode: 'read-only', workspaceRoot: WORKSPACE })
  assert.equal(starts().length, 2)
  assert.ok(starts()[1].includes(`${WORKSPACE}:${WORKSPACE}:ro`))
})

test('a failed session start hard-fails with the Podman cause, cleans up, and retries', async () => {
  let failStart = true
  const { run, starts, named } = await setup({ respond: (args) => (args[0] === 'run' && failStart ? { exitCode: 125 } : {}) })
  await assert.rejects(run(), (error) => {
    assert.equal(error.code, SANDBOX_UNAVAILABLE)
    assert.match(error.message, /^Podman sandbox unavailable.*starting session container/)
    assert.doesNotMatch(error.message, /bubblewrap/)
    return true
  })
  await settle()
  assert.equal(named('rm').length, 1)
  failStart = false
  await run()
  assert.equal(starts().length, 2)
})

test('kill sends TERM to the job; completion always sends KILL', async () => {
  const { run, commands, named } = await setup()
  const execution = await run('sleep 100')
  assert.equal(execution.kill(), true)
  await settle()
  const job = jobOf(commands[0].argv)
  assert.deepEqual(signals(named), [[job, 'TERM'], [job, 'KILL']])
  assert.equal(execution.status, 'killed')
})

test('killing a finished command is a no-op', async () => {
  const { run, commands, named } = await setup()
  const execution = await run()
  commands[0].finish(0)
  await settle()
  assert.equal(execution.kill(), false)
  await settle()
  assert.deepEqual(signals(named).map(([, signal]) => signal), ['KILL'])
})

test('a dead session is forgotten after a podman failure; a live one is kept', async () => {
  let running = 'true'
  const { run, commands, starts, calls } = await setup({ respond: (args) => (args[0] === 'container' ? { stdout: `${running}\n` } : {}) })
  await run()
  commands[0].finish(125)
  await settle()
  await run()
  assert.equal(starts().length, 1, 'still running: the home must survive')

  running = 'false'
  commands[1].finish(125)
  await settle()
  const probes = () => calls.filter((args) => args[0] === 'info').length
  const before = probes()
  await run()
  assert.equal(starts().length, 2)
  assert.equal(probes(), before + 1, 'readiness is re-checked')
})

test('an ordinary command failure does not inspect the session', async () => {
  const { run, commands, named } = await setup({ respond: answer('container', { stdout: 'true' }) })
  await run('exit 3')
  commands[0].finish(3)
  await settle()
  assert.equal(named('inspect').length, 0)
})

test('unloading the plugin removes every session container', async () => {
  const { run, unload, named, starts } = await setup()
  await run()
  await run('ls', { mode: 'read-only', workspaceRoot: WORKSPACE })
  await unload()
  await settle()
  const names = starts().map((args) => args[args.indexOf('--name') + 1])
  assert.deepEqual(named('rm').at(-1).slice(-2), names)
})

test('bootstrap removes containers whose owning DSH process is gone', async () => {
  const listing = [`dsh-session-mine ${process.pid}`, 'dsh-session-dead 2147483646', 'dsh-cmd-legacy <no value>'].join('\n')
  const { run, named } = await setup({ respond: answer('ps', { stdout: listing }) })
  await run()
  assert.deepEqual(named('rm').map((args) => args.slice(4)), [['dsh-session-dead', 'dsh-cmd-legacy']])
})

test('enforcement is full by default and partial with raw extraArgs', async () => {
  for (const [config, expected] of [[{}, 'full'], [{ extraArgs: ['-v', '/:/host'] }, 'partial']]) {
    const { run, commands } = await setup({ config })
    const execution = await run()
    commands[0].finish(0)
    const result = await execution.result()
    assert.equal(result.sandbox.enforcement, expected)
    assert.equal(result.exitCode, 0)
  }
})

test('rootless podman maps the host user onto the container user', async () => {
  const rootless = await setup({ respond: answer('info', { stdout: 'true\n' }) })
  await rootless.run()
  const start = rootless.starts()[0]
  assert.equal(start[start.indexOf('--userns') + 1], 'keep-id:uid=1000,gid=1000')

  const rootful = await setup({ respond: answer('info', { stdout: 'false' }) })
  await rootful.run()
  assert.ok(!rootful.starts()[0].includes('--userns'), 'rootful podman rejects keep-id')

  const root = await setup({ config: { runAs: '' }, respond: answer('info', { stdout: 'true' }) })
  await root.run()
  assert.ok(!root.starts()[0].includes('--userns'))
})

test('keep-id follows a custom runAs, defaulting gid to uid', async () => {
  const { run, starts } = await setup({ config: { runAs: '1500' }, respond: answer('info', { stdout: 'true' }) })
  await run()
  assert.ok(starts()[0].includes('keep-id:uid=1500,gid=1500'))
})

test('an unreachable Podman API on Linux hard-fails', { skip: process.platform !== 'linux' }, async () => {
  const { run, starts } = await setup({ respond: answer('info', { exitCode: 125 }) })
  await assert.rejects(run(), /not reachable/)
  assert.equal(starts().length, 0)
})

test('missing image with autoBuild off hard-fails without starting anything', async () => {
  const { run, starts } = await setup({ config: { autoBuild: false }, respond: answer('image', { exitCode: 1 }) })
  await assert.rejects(run(), /autoBuild is disabled/)
  assert.equal(starts().length, 0)
})

test('a missing managed image is built from the Containerfile, then older tags are dropped', async () => {
  const listing = ['localhost/dsh-sandbox:latest', IMAGE, 'localhost/dsh-sandbox:0123456789ab'].join('\n')
  const { run, calls, named } = await setup({
    respond: (args) => (args[0] === 'image' && args[1] === 'exists' ? { exitCode: 1 } : args[0] === 'images' ? { stdout: listing } : {}),
  })
  await run()
  const build = calls.find((args) => args[0] === 'build')
  assert.equal(build[build.indexOf('--tag') + 1], IMAGE)
  assert.match(build[build.indexOf('--file') + 1], /\/Containerfile$/)
  const removed = calls.find((args) => args[0] === 'image' && args[1] === 'rm')
  assert.deepEqual(removed.slice(2), ['localhost/dsh-sandbox:latest', 'localhost/dsh-sandbox:0123456789ab'])
  assert.equal(named('run').length, 1)
})

test('an existing managed image is reused without building or cleanup', async () => {
  const { run, calls } = await setup()
  await run()
  assert.ok(!calls.some((args) => args[0] === 'build' || args[0] === 'images'))
})

test('a configured image is used verbatim and other images are left alone', async () => {
  const { run, calls, starts } = await setup({
    config: { image: 'registry.example/sandbox@sha256:abc' },
    respond: (args) => (args[0] === 'image' && args[1] === 'exists' ? { exitCode: 1 } : {}),
  })
  await run()
  assert.ok(calls.some((args) => args[0] === 'build' && args.includes('registry.example/sandbox@sha256:abc')))
  assert.ok(!calls.some((args) => args[0] === 'images'), 'no cleanup of images the plugin does not manage')
  assert.ok(starts()[0].includes('registry.example/sandbox@sha256:abc'))
})
