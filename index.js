/**
 * Podman-backed bash executor.
 *
 * Registers as `ctx.shell` in place of the local/Seatbelt executor: every
 * command the agent executes through the `bash` tool (foreground and
 * background jobs) runs inside a long-lived per-session Podman container via
 * `podman exec`. The host never runs the command itself; it only runs the
 * `podman` client that carries it into the sandbox.
 *
 * The session container is started on the first command and removed when
 * DSH closes. Its home (/home/agent) and /tmp are in-memory tmpfs mounts, so
 * user-space installs (npm -g, venvs, pipx) persist across commands for
 * exactly the lifetime of the DSH process.
 *
 * Readiness is bootstrapped once per activation (client → machine → image →
 * orphan cleanup), then reused; it is reset when a session container is found
 * dead so the next command retries. A readiness failure hard-fails the
 * command with `SandboxUnavailableError`: nothing falls back to the host.
 *
 * @module @local/dsh-bash-podman
 */

import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { LocalBashExecutor, ENV_OVERRIDES } from '@deepseek-ai/dsh-bash-local'
import { SandboxUnavailableError } from '@deepseek-ai/dsh-sandbox'

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const containerfile = path.join(packageDir, 'Containerfile')

/**
 * The image built from the bundled Containerfile is tagged by its content, so
 * editing the Containerfile (or updating the plugin) yields a new tag that
 * does not exist yet, and the first command after the next load rebuilds
 * instead of silently reusing a stale image. Hashed once per module load,
 * matching the once-per-activation bootstrap that builds it.
 */
const MANAGED_REPO = 'localhost/dsh-sandbox'
const MANAGED_IMAGE = `${MANAGED_REPO}:${createHash('sha256').update(readFileSync(containerfile)).digest('hex').slice(0, 12)}`

/** Per-stream capture cap for the podman client's own diagnostics. */
const CLIENT_OUTPUT_BYTES = 256 * 1024

/** The agent's home inside the sandbox; the Containerfile creates the matching user. */
const AGENT_HOME = '/home/agent'

/**
 * `podman exec` does not forward signals: killing the client leaves the
 * command running inside the container. So each command carries a
 * `DSH_JOB=<id>` environment tag, inherited by every descendant (including
 * ones that start their own session), and kill/cleanup signal every process
 * whose /proc environ holds the tag. Only a process that drops its whole
 * environment (`env -i`) escapes.
 *
 * Invoked as `bash -c JOB_SIGNAL <jobId> <TERM|KILL>`. KILL repeats briefly to
 * catch processes forked while the first round was being delivered.
 */
const JOB_TAG = 'DSH_JOB'
const JOB_SIGNAL = `for _ in 1 2 3 4 5; do pids=$(grep -lzx "${JOB_TAG}=$0" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); [ -n "$pids" ] || exit 0; kill -"$1" $pids 2>/dev/null; [ "$1" = KILL ] || exit 0; sleep 0.1; done; exit 0`

/** Podman's own failure exit code (as opposed to the command's). */
const PODMAN_ERROR_EXIT = 125

/**
 * SandboxUnavailableError keeps DSH's SANDBOX_UNAVAILABLE routing, but its
 * stock message is about host sandboxes (bubblewrap, sandbox-exec); replace
 * it with the Podman cause. The mode argument only feeds that stock message.
 */
class PodmanUnavailableError extends SandboxUnavailableError {
  constructor(detail) {
    super('workspace-write', detail)
    this.message = `Podman sandbox unavailable; refusing to run the command on the host: ${detail}`
  }
}
const unavailable = (detail) => new PodmanUnavailableError(detail)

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

/** Whether a host process still exists (EPERM means it exists but is not ours). */
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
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
    // Podman knobs. Those shaping the session container apply to the next
    // container started; a running session keeps the settings it started with.
    /** Podman client executable (bare PATH name or absolute path). */
    podmanBinary: z.string().default('podman').volatile(),
    /** Sandbox image; empty uses the bundled Containerfile, tagged by its content hash. */
    image: z.string().default('').volatile(),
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
    /** Memory cap (`--memory`). The in-memory home and /tmp count against it. */
    memory: z.string().default('8g').volatile(),
    /** Drop all capabilities inside the container (hardened default). */
    capDrop: z.boolean().default(true).volatile(),
    /** PID ceiling inside the sandbox (`--pids-limit`). */
    pidsLimit: z.number().default(512).volatile(),
    /** Read-only container rootfs; workspace, home and /tmp stay writable. */
    readOnlyRootfs: z.boolean().default(true).volatile(),
    /** Run as this `uid:gid`; empty keeps the image user (root). */
    runAs: z.string().default('1000:1000').volatile(),
    /** Size cap of the in-memory home (/home/agent), in MiB. */
    homeSizeMb: z.number().default(4096).volatile(),
    /** Size cap of the in-memory /tmp, in MiB. */
    tmpfsSizeMb: z.number().default(1024).volatile(),
    /** Extra raw `podman run` flags for the session container, appended verbatim. */
    extraArgs: z.array(z.string()).default([]).volatile(),
    /** Deadline covering machine start + image build during readiness. */
    bootstrapTimeoutMs: z.number().default(1_800_000).volatile(),
  })

  /** Readiness memo; reset on failure so the next command retries. */
  ready = undefined
  /** Resolved podman client path, cached after the first lookup. */
  bin = undefined
  /** Whether the Podman API runs rootless, learned during bootstrap. */
  rootless = false
  /** Session containers by creation argv: key → { name, started }. */
  sessions = new Map()
  seq = 0

  constructor(ctx, config) {
    super(ctx, config)
    this.mode = ctx.sandboxPolicy.defaultMode
    // Cordis runs the returned disposer when this plugin unloads (DSH closes,
    // the plugin is disabled or reloaded).
    ctx.effect(() => () => this.removeSessions(), 'podman session containers')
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
    const session = await this.ensureSession(this.sessionArgs(policy), spec.signal)
    const job = String(++this.seq)
    const ex = await this.executeArgv(spec, this.execArgv(spec, session, job), (process) => {
      const kill = process.kill.bind(process)
      process.kill = () => {
        const killed = kill()
        if (killed) void this.signalJob(session, job, 'TERM')
        return killed
      }
      // done never rejects and resolves to nothing; exit facts are on the handle.
      process.done.then(() => this.settleJob(session, job, process.exitCode))
    })
    // The executor only mounts the policy's own roots. extraArgs are opaque
    // raw flags (they may add mounts or privileges), so any weakens the claim.
    const enforcement = this.config.extraArgs.get().length ? 'partial' : 'full'
    return PodmanBashExecutor.decorateResult(ex, (result) => ({
      ...result,
      // Podman is the enforcement boundary: the command cannot see the host
      // outside its mounts, so denial never occurs — an attempted host path
      // reads as "no such file".
      sandbox: { mode, denied: false, enforcement },
    }))
  }

  /**
   * The `podman run -d` arguments (after `--name`) of a session container
   * for this policy. Policies with the same mounts and config share one
   * container, and so one home.
   */
  sessionArgs(policy) {
    const root = policy.workspaceRoot
    if (!root) throw unavailable('the resolved sandbox policy carries no workspaceRoot')
    const args = [
      '--pull=never',
      '--label', 'dsh-sandbox=1',
      '--label', `dsh-owner=${process.pid}`,
      '--network', this.config.network.get(),
      '--security-opt', 'no-new-privileges',
    ]
    if (this.config.capDrop.get()) args.push('--cap-drop', 'ALL')
    if (this.config.pidsLimit.get() > 0) args.push('--pids-limit', String(this.config.pidsLimit.get()))
    if (this.config.readOnlyRootfs.get()) args.push('--read-only')
    args.push('--tmpfs', `/tmp:size=${this.config.tmpfsSizeMb.get()}m`)
    // tmpcopyup (the default) seeds the tmpfs from the image's /home/agent;
    // chown hands it to the container user.
    args.push('--mount', `type=tmpfs,destination=${AGENT_HOME},tmpfs-size=${this.config.homeSizeMb.get()}m,tmpfs-mode=0700,chown=true`)
    const runAs = this.config.runAs.get()
    if (runAs) args.push('--user', runAs)
    // Rootless podman maps container uids to subordinate host uids, so the
    // container user would not own the workspace. keep-id maps the host user
    // (on macOS/Windows, the machine's user that owns the shared folders)
    // onto the container user instead. Rootful podman rejects keep-id.
    if (runAs && this.rootless) {
      const [uid, gid = uid] = runAs.split(':')
      args.push('--userns', `keep-id:uid=${uid},gid=${gid}`)
    }
    if (this.config.cpus.get()) args.push('--cpus', this.config.cpus.get())
    if (this.config.memory.get()) args.push('--memory', this.config.memory.get())
    // Mount the session workspace at its identical host path; confinement by
    // mount visibility. Additional writable roots join the same transport.
    args.push('-v', `${root}:${root}:${policy.mode === 'read-only' ? 'ro' : 'rw'}`)
    for (const extra of policy.additionalWritableRoots ?? []) {
      if (extra && extra !== root) args.push('-v', `${extra}:${extra}:rw`)
    }
    // extraArgs reach the sandbox verbatim; enforcement reports them as partial.
    args.push(...this.config.extraArgs.get())
    // catatonit in pause mode as PID 1: it reaps orphans and, being PID 1,
    // ignores signals sent from inside, so `kill -9 -1` cannot end the session.
    args.push(this.image(), 'catatonit', '-P')
    return args
  }

  /** The `podman exec` argv running one command, tagged with its job id. */
  execArgv(spec, session, job) {
    const argv = [this.podmanBin(), 'exec', '-i', '-w', spec.workdir]
    // Model-friendly environment merged in the same order bash-local uses.
    // HOME always points at the sandbox home: host home paths do not exist here.
    const env = { ...ENV_OVERRIDES, ...spec.env ?? {}, ...spec.dshEnv ?? {}, HOME: AGENT_HOME, [JOB_TAG]: job }
    for (const [key, value] of Object.entries(env)) argv.push('-e', `${key}=${value}`)
    argv.push(session, 'bash', '-c', spec.command)
    return argv
  }

  /** Start (once per creation argv) the session container; resolves to its name. */
  ensureSession(args, signal) {
    const key = args.join('\0')
    let session = this.sessions.get(key)
    if (!session) {
      const name = `dsh-session-${process.pid}-${++this.seq}`
      const started = this.runPodman(['run', '-d', '--name', name, ...args], { timeoutMs: 120_000, signal }).then((run) => {
        if (run.exitCode === 0) return name
        void this.runPodman(['rm', '-f', '--time', '0', name], { timeoutMs: 20_000 })
        throw unavailable(`starting session container '${name}' failed: ${(run.stderr || run.stdout || `exit ${run.exitCode}`).slice(-2000)}`)
      })
      session = { name, started }
      this.sessions.set(key, session)
      started.catch(() => {
        if (this.sessions.get(key) === session) this.sessions.delete(key)
      })
    }
    return session.started
  }

  /** Signal every process of a command inside the session container. */
  signalJob(session, job, signal) {
    return this.runPodman(['exec', session, 'bash', '-c', JOB_SIGNAL, job, signal], { timeoutMs: 20_000 })
  }

  /**
   * After the client exits (normally, killed, or timed out), kill whatever is
   * left of the command's processes, matching the old one-container-per-
   * command semantics. A podman-level failure may mean the session itself is
   * gone (OOM, machine restart): then forget it so the next command starts a
   * fresh one instead of failing forever.
   */
  async settleJob(session, job, exitCode) {
    await this.signalJob(session, job, 'KILL')
    if (exitCode !== PODMAN_ERROR_EXIT) return
    const state = await this.runPodman(['container', 'inspect', '--format', '{{.State.Running}}', session], { timeoutMs: 15_000 })
    if (state.stdout.trim() !== 'true') this.forgetSession(session)
  }

  forgetSession(name) {
    for (const [key, session] of this.sessions) {
      if (session.name === name) this.sessions.delete(key)
    }
    this.ready = undefined
    void this.runPodman(['rm', '-f', '--time', '0', name], { timeoutMs: 20_000 })
  }

  /** Teardown: the in-memory homes go with their containers. */
  async removeSessions() {
    const names = [...this.sessions.values()].map((session) => session.name)
    this.sessions.clear()
    if (names.length) await this.runPodman(['rm', '-f', '--time', '0', ...names], { timeoutMs: 30_000 })
  }

  /**
   * Best effort: drop managed images of earlier Containerfiles, so each edit
   * does not leave a full toolchain image behind. One still used by a running
   * container is refused by podman and stays until a later build.
   */
  async removeStaleImages(signal) {
    const listed = await this.runPodman(['images', '--filter', `reference=${MANAGED_REPO}:*`, '--format', '{{.Repository}}:{{.Tag}}'], { timeoutMs: 15_000, signal })
    if (listed.exitCode !== 0) return
    const current = this.image()
    const stale = listed.stdout.split('\n').map((line) => line.trim()).filter((ref) => ref && ref !== current)
    if (stale.length) await this.runPodman(['image', 'rm', ...stale], { timeoutMs: 60_000, signal })
  }

  /** Remove session containers left by DSH processes that died without teardown. */
  async removeOrphans(signal) {
    const listed = await this.runPodman(
      ['ps', '-a', '--filter', 'label=dsh-sandbox=1', '--format', '{{.Names}} {{index .Labels "dsh-owner"}}'],
      { timeoutMs: 15_000, signal },
    )
    if (listed.exitCode !== 0) return
    const orphans = listed.stdout.split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter(([name, owner]) => name && !isAlive(Number(owner)))
      .map(([name]) => name)
    if (orphans.length) await this.runPodman(['rm', '-f', '--time', '0', ...orphans], { timeoutMs: 30_000, signal })
  }

  /** Override the local spawn plumbing: the host process is only the client. */
  spawnSpec(spec, argv, stdoutMaxBytes, signal) {
    const base = super.spawnSpec(spec, argv, stdoutMaxBytes, signal)
    return { ...base, cwd: packageDir, env: clientEnv() }
  }

  /** The configured image, else the managed one built from the bundled Containerfile. */
  image() {
    return this.config.image.get() || MANAGED_IMAGE
  }

  podmanBin() {
    const configured = this.config.podmanBinary.get()
    if (path.isAbsolute(configured)) return configured
    if (this.bin) return this.bin
    throw unavailable(`podman client '${configured}' is not on the PATH`)
  }

  /** Bootstrap once (client, machine, image, orphans); every failure clears the memo. */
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
    let rootless = await this.probe(signal)
    if (rootless === undefined) {
      if (process.platform === 'darwin' || process.platform === 'win32') {
        await this.startMachine(signal)
        rootless = await this.probe(signal)
        if (rootless === undefined) {
          throw unavailable(`podman machine '${this.config.machine.get() || 'default'}' did not come up; the Podman API is still unreachable`)
        }
      } else {
        throw unavailable(`the podman API is not reachable (${this.bin}); start podman or its socket-activated service`)
      }
    }
    this.rootless = rootless
    if (!(await this.imageExists(signal))) {
      if (!this.config.autoBuild.get()) {
        throw unavailable(`image '${this.image()}' does not exist and autoBuild is disabled`)
      }
      const build = await this.runPodman(
        ['build', '--tag', this.image(), '--file', containerfile, packageDir],
        { timeoutMs: bootstrapTimeoutMs, signal },
      )
      if (build.exitCode !== 0) {
        const detail = (build.stderr || build.stdout || `exit ${build.exitCode}`).slice(-4000)
        throw unavailable(`building sandbox image '${this.image()}' failed: ${detail}`)
      }
      if (!this.config.image.get()) await this.removeStaleImages(signal)
    }
    await this.removeOrphans(signal)
  }

  /** Whether the Podman API runs rootless; undefined while it is unreachable. */
  async probe(signal) {
    const result = await this.runPodman(['info', '--format', '{{.Host.Security.Rootless}}'], { timeoutMs: 15_000, signal })
    return result.exitCode === 0 ? result.stdout.trim() === 'true' : undefined
  }

  async imageExists(signal) {
    const result = await this.runPodman(['image', 'exists', this.image()], { timeoutMs: 15_000, signal })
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
          throw unavailable('no podman machine exists and autoInit is disabled; run `podman machine init`')
        }
        const init = await this.runPodman(['machine', 'init'], { timeoutMs: this.config.bootstrapTimeoutMs.get(), signal })
        if (init.exitCode !== 0 && !/already exists/i.test(init.stderr + init.stdout)) {
          throw unavailable(`podman machine init failed: ${(init.stderr || init.stdout).slice(-2000)}`)
        }
        name = 'podman-machine-default'
      }
    }
    const start = await this.runPodman(['machine', 'start', name], { timeoutMs: this.config.bootstrapTimeoutMs.get(), signal })
    if (start.exitCode !== 0 && !/already running/i.test(start.stderr + start.stdout)) {
      throw unavailable(`podman machine start '${name}' failed: ${(start.stderr || start.stdout).slice(-2000)}`)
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
