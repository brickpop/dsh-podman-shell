/**
 * Podman-backed bash executor.
 *
 * Registers as `ctx.shell` in place of the local/Seatbelt executor: every
 * command the agent executes through the `bash` tool (foreground and
 * background jobs) runs inside a fresh `podman run --rm -i` container with
 * the session workspace bind-mounted. The host never runs the command
 * itself; it only runs the `podman` client that carries it into the sandbox.
 *
 * Readiness is bootstrapped once per activation (client → machine → image),
 * then reused; it is reset when the API disappears so the next command
 * retries. A readiness failure hard-fails the command with
 * `SandboxUnavailableError`: nothing falls back to the host.
 *
 * @module @local/dsh-bash-podman
 */

import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { LocalBashExecutor, ENV_OVERRIDES } from '@deepseek-ai/dsh-bash-local'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'

const packageDir = path.dirname(fileURLToPath(import.meta.url))

/** Per-stream capture cap for the podman client's own diagnostics. */
const CLIENT_OUTPUT_BYTES = 256 * 1024

/** Environment the podman client needs on the host (the seam scrubs ambient). */
function clientEnv() {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: process.env.HOME ?? os.homedir(),
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LANG: 'C.UTF-8',
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
  }
}

/** Default export: a cordis Service subclass, auto-registered as `ctx.shell`. */
export default class PodmanBashExecutor extends LocalBashExecutor {
  static inject = ['subprocess', 'sandboxPolicy']

  static Config = z.object({
    // Budgets carried verbatim from dsh-bash-local so the tool layer is unchanged.
    cwd: z.string().volatile(),
    timeoutMs: z.number().default(120_000).volatile(),
    maxTimeoutMs: z.number().default(600_000).volatile(),
    maxOutputBytes: z.number().default(64_000).volatile(),
    maxSpillBytes: z.number().default(64 * 1024 * 1024).volatile(),
    graceMs: z.number().default(3_000).volatile(),
    // Podman knobs.
    /** Podman client executable (bare PATH name or absolute path). */
    podmanBinary: z.string().default('podman').volatile(),
    /** Sandbox image; auto-built from the bundled Dockerfile when missing. */
    image: z.string().default('localhost/dsh-sandbox:latest').volatile(),
    /** Auto-build the configured image when it does not exist. */
    autoBuild: z.boolean().default(true).volatile(),
    /** Podman machine name; empty selects the single/default machine (macOS/Windows). */
    machine: z.string().default('').volatile(),
    /** Init a machine when none exists (macOS/Windows). */
    autoInit: z.boolean().default(true).volatile(),
    /** Container network: `bridge` for outbound access, `none` to isolate. */
    network: z.string().default('bridge').volatile(),
    /** CPU cap passed to `podman run --cpus` (empty = host default). */
    cpus: z.string().default('').volatile(),
    /** Memory cap passed to `podman run --memory` (empty = machine default). */
    memory: z.string().default('2g').volatile(),
    /** Drop all capabilities inside the container (hardened default). */
    capDrop: z.boolean().default(true).volatile(),
    /** PID ceiling inside the sandbox (`--pids-limit`). */
    pidsLimit: z.number().default(512).volatile(),
    /** Read-only container rootfs; workspace mounts and /tmp stay writable. */
    readOnlyRootfs: z.boolean().default(true).volatile(),
    /** Run as this `uid:gid`; empty keeps the image user (root). */
    runAs: z.string().default('1000:1000').volatile(),
    /** HOME inside the sandbox when runAs is non-root (writable under readOnlyRootfs). */
    sandboxHome: z.string().default('/tmp').volatile(),
    /** Signal for `--stop-signal`; empty keeps podman's default SIGTERM. */
    stopSignal: z.string().default('').volatile(),
    /** Drop all Linux capabilities in the container (hardened default). */
    dropCapabilities: z.boolean().default(true).volatile(),
    /** PID cap for the sandbox (`podman run --pids-limit`). */
    pidsLimit: z.number().default(512).volatile(),
    /** Read-only container rootfs with tmpfs scratch (`--read-only`). Breaks in-sandbox installers. */
    readOnly: z.boolean().default(false).volatile(),
    /** Container user `uid:gid`; empty auto-matches the host uid:gid on Linux, unset elsewhere. */
    user: z.string().default('').volatile(),
    /** Extra raw `podman run` flags appended verbatim. */
    extraArgs: z.array(z.string()).default([]).volatile(),
    /** tmpfs `/tmp` size inside the sandbox, in MiB. */
    tmpfsSizeMb: z.number().default(256).volatile(),
    /** Deadline covering machine start + image build during readiness. */
    bootstrapTimeoutMs: z.number().default(1_800_000).volatile(),
  })

  /** Readiness memo; reset on failure so the next command retries. */
  ready = undefined
  /** Resolved podman client path, cached after the first lookup. */
  bin = undefined
  /** Live container names owned by this executor, for kill and teardown. */
  live = new Set()
  seq = 0

  constructor(ctx, config) {
    super(ctx, config)
    this.mode = ctx.sandboxPolicy.defaultMode
  }

  /** The default sandbox mode — the capability fact the tool layer advertises. */
  get sandboxMode() {
    return this.mode
  }

  /** Stamp the resolved per-call sandbox policy like the Seatbelt executor does. */
  resolve(request) {
    const spec = super.resolve(request)
    return { ...spec, sandboxPolicy: request.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve() }
  }

  async execute(spec) {
    const policy = spec.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
    spec = { ...spec, sandboxPolicy: policy }
    const mode = policy.mode
    // Readiness is NOT bounded by the command's own timeout: the one-time
    // machine start / image build runs under its own bootstrapTimeoutMs.
    await this.ensureReady(spec.signal)
    const name = `dsh-cmd-${process.pid}-${++this.seq}`
    const { argv, mounts } = this.runArgv(spec, policy, name)
    const ex = await this.executeArgv(spec, argv, (process) => {
      this.live.add(name)
      const kill = process.kill.bind(process)
      process.kill = () => {
        const killed = kill()
        if (killed) this.disposeContainer(name)
        return killed
      }
      process.done.then(() => this.disposeContainer(name))
    })
    // Enforcement derived from the mounts actually established: `full` only
    // while every bind source stays inside the policy's declared roots; an
    // escaping mount (typically via extraArgs) weakens the claim to `partial`.
    const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
    const escaped = mounts.some(({ source }) => !roots.some((root) => root && (source === root || source.startsWith(`${root}/`))))
    return PodmanBashExecutor.decorateResult(ex, (result) => ({
      ...result,
      // Podman is the enforcement boundary: the command cannot see the host
      // outside its mounts, so denial never occurs — an attempted host path
      // reads as "no such file".
      sandbox: { mode, denied: false, enforcement: escaped ? 'partial' : 'full' },
    }))
  }

  /** Assemble the exact `podman run` argv and the bind mounts it establishes. */
  runArgv(spec, policy, name) {
    const root = policy.workspaceRoot
    if (!root) {
      throw new SandboxUnavailableError('command execution in Podman', 'the resolved sandbox policy carries no workspaceRoot')
    }
    const argv = [
      this.podmanBin(), 'run', '--rm', '-i', '--pull=never',
      '--name', name,
      '--label', 'dsh-sandbox=1',
      '--network', this.config.network.get(),
      '--security-opt', 'no-new-privileges',
    ]
    if (this.config.capDrop.get()) argv.push('--cap-drop', 'ALL')
    if (this.config.pidsLimit.get() > 0) argv.push('--pids-limit', String(this.config.pidsLimit.get()))
    if (this.config.readOnlyRootfs.get()) argv.push('--read-only')
    argv.push('--tmpfs', `/tmp:size=${this.config.tmpfsSizeMb.get()}m`)
    const runAs = this.config.runAs.get()
    if (runAs) argv.push('--user', runAs)
    if (this.config.stopSignal.get()) argv.push('--stop-signal', this.config.stopSignal.get())
    if (this.config.cpus.get()) argv.push('--cpus', this.config.cpus.get())
    if (this.config.memory.get()) argv.push('--memory', this.config.memory.get())
    // Model-friendly environment merged in the same order bash-local uses. A
    // non-root uid needs a HOME it can actually write under readOnlyRootfs.
    const env = { ...ENV_OVERRIDES, ...spec.env ?? {}, ...spec.dshEnv ?? {} }
    if (runAs && runAs !== '0:0' && runAs !== '0' && !('HOME' in env)) env.HOME = this.config.sandboxHome.get()
    for (const [key, value] of Object.entries(env)) argv.push('-e', `${key}=${value}`)
    // Mount the session workspace at its identical host path; confinement by
    // mount visibility. Additional writable roots join the same transport.
    const mounts = [{ source: root, target: root, mode: policy.mode === 'read-only' ? 'ro' : 'rw' }]
    for (const extra of policy.additionalWritableRoots ?? []) {
      if (extra && extra !== root) mounts.push({ source: extra, target: extra, mode: 'rw' })
    }
    for (const mount of mounts) argv.push('-v', `${mount.source}:${mount.target}:${mount.mode}`)
    // extraArgs may append further flags, including escaping mounts; they
    // reach the sandbox verbatim and are reported as such via enforcement.
    argv.push(...this.config.extraArgs.get())
    argv.push('-w', spec.workdir, this.config.image.get(), 'bash', '-c', spec.command)
    return { argv, mounts }
  }

  /** Override the local spawn plumbing: the host process is only the client. */
  spawnSpec(spec, argv, stdoutMaxBytes, signal) {
    const base = super.spawnSpec(spec, argv, stdoutMaxBytes, signal)
    return { ...base, cwd: packageDir, env: clientEnv() }
  }

  podmanBin() {
    const configured = this.config.podmanBinary.get()
    if (path.isAbsolute(configured)) return configured
    if (this.bin) return this.bin
    throw new SandboxUnavailableError('command execution in Podman', `podman client '${configured}' is not on the PATH`)
  }

  /** Bootstrap once (client, machine, image); every failure clears the memo. */
  async ensureReady(signal) {
    if (!this.ready) {
      this.ready = this.bootstrap(signal).catch((error) => {
        this.ready = undefined
        throw error
      })
    }
    await this.ready
  }

  async bootstrap(signal) {
    if (!this.bin) {
      this.bin = await this.ctx.subprocess.resolveExecutable(this.config.podmanBinary.get())
    }
    const bootstrapTimeoutMs = this.config.bootstrapTimeoutMs.get()
    if (!(await this.ping(signal))) {
      if (process.platform === 'darwin' || process.platform === 'win32') {
        await this.startMachine(signal)
        if (!(await this.ping(signal))) {
          throw new SandboxUnavailableError('command execution in Podman', `podman machine '${this.config.machine.get() || 'default'}' did not come up; the Podman API is still unreachable`)
        }
      } else {
        throw new SandboxUnavailableError('command execution in Podman', `the podman API is not reachable (${this.bin}); start podman or its socket-activated service`)
      }
    }
    if (!(await this.imageExists(signal))) {
      if (!this.config.autoBuild.get()) {
        throw new SandboxUnavailableError('command execution in Podman', `image '${this.config.image.get()}' does not exist and autoBuild is disabled`)
      }
      const build = await this.runPodman(
        ['build', '--tag', this.config.image.get(), '--file', path.join(packageDir, 'Dockerfile'), packageDir],
        { timeoutMs: bootstrapTimeoutMs, signal },
      )
      if (build.exitCode !== 0) {
        const detail = (build.stderr || build.stdout || `exit ${build.exitCode}`).slice(-4000)
        throw new SandboxUnavailableError('command execution in Podman', `building sandbox image '${this.config.image.get()}' failed: ${detail}`)
      }
    }
  }

  async ping(signal) {
    const result = await this.runPodman(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000, signal })
    return result.exitCode === 0
  }

  async imageExists(signal) {
    const result = await this.runPodman(['image', 'exists', this.config.image.get()], { timeoutMs: 15_000, signal })
    return result.exitCode === 0
  }

  /** Start (or init + start) the podman machine. Idempotent against 'already running'. */
  async startMachine(signal) {
    const machine = this.config.machine.get()
    let name = machine
    if (!name) {
      const listed = await this.runPodman(['machine', 'list', '--format', '{{.Running}} {{.Name}}'], { timeoutMs: 30_000, signal })
      const lines = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
      if (lines.some((line) => line.startsWith('true'))) return
      name = (lines[0] ?? '').split(' ')[1] ?? ''
      if (!name) {
        if (!this.config.autoInit.get()) {
          throw new SandboxUnavailableError('command execution in Podman', 'no podman machine exists and autoInit is disabled; run `podman machine init`')
        }
        const init = await this.runPodman(['machine', 'init'], { timeoutMs: this.config.bootstrapTimeoutMs.get(), signal })
        if (init.exitCode !== 0 && !/already exists/i.test(init.stderr + init.stdout)) {
          throw new SandboxUnavailableError('command execution in Podman', `podman machine init failed: ${(init.stderr || init.stdout).slice(-2000)}`)
        }
        name = 'podman-machine-default'
      }
    }
    const start = await this.runPodman(['machine', 'start', name], { timeoutMs: this.config.bootstrapTimeoutMs.get(), signal })
    if (start.exitCode !== 0 && !/already running/i.test(start.stderr + start.stdout)) {
      throw new SandboxUnavailableError('command execution in Podman', `podman machine start '${name}' failed: ${(start.stderr || start.stdout).slice(-2000)}`)
    }
  }

  /** One bounded podman client call; never throws, reports exit facts instead. */
  async runPodman(args, { timeoutMs, signal } = {}) {
    const ac = new AbortController()
    const arm = timeoutMs !== undefined ? setTimeout(() => ac.abort(new Error('podman call timed out')), timeoutMs) : undefined
    const relay = () => ac.abort(signal?.reason)
    if (signal) signal.addEventListener('abort', relay, { once: true })
    try {
      const handle = this.ctx.subprocess.spawn({
        argv: [this.podmanBin(), ...args],
        cwd: packageDir,
        stdio: { stdin: 'ignore', stdout: { maxBytes: CLIENT_OUTPUT_BYTES }, stderr: { maxBytes: CLIENT_OUTPUT_BYTES } },
        graceMs: 5_000,
        signal: ac.signal,
        env: clientEnv(),
      })
      let exitCode = null
      try {
        exitCode = (await handle.done).exitCode
      } catch {
        exitCode = null
      }
      return {
        exitCode,
        stdout: handle.collected.stdout?.readFrom(0).text ?? '',
        stderr: handle.collected.stderr?.readFrom(0).text ?? '',
      }
    } catch (error) {
      return { exitCode: null, stdout: '', stderr: String(error) }
    } finally {
      if (arm !== undefined) clearTimeout(arm)
      if (signal) signal.removeEventListener('abort', relay)
    }
  }

  /** Best-effort container removal so no sandbox leaks behind a dead client. */
  disposeContainer(name) {
    if (!this.live.delete(name)) return
    void this.runPodman(['rm', '-f', name], { timeoutMs: 20_000 })
  }

  /** Decorate the foreground projection in place, memoized once (bash-sandbox pattern). */
  static decorateResult(execution, map) {
    const base = execution.result.bind(execution)
    let decorated
    execution.result = () => {
      decorated ??= base().then(map)
      return decorated
    }
    return execution
  }
}
