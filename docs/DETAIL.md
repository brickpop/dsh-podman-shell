# Podman command sandbox

Replaces DSH's local bash executor: every command the agent runs through the
`bash` tool (foreground and backgrounded jobs) executes inside a Podman
container instead of on the host. The host only ever runs the `podman`
client that carries the command across the VM boundary.

## How it works

- **Readiness bootstrap** (once per activation, reused afterwards): verify the
  `podman` client on the PATH, start the Podman machine when the API is
  unreachable (`machine start`, or `machine init` first if none exists),
  ensure the sandbox image exists (building it from the bundled
  `Containerfile` when missing; the managed image is tagged by the
  Containerfile's content hash, so an edited Containerfile always rebuilds,
  and older managed tags are removed afterwards), then remove session containers left behind
  by DSH processes that no longer exist.
- **Session container**: the first command starts one long-lived container
  (`podman run -d`, PID 1 `catatonit -P`) with the session workspace
  bind-mounted at its identical host path. Its home `/home/agent` and `/tmp`
  are tmpfs mounts, so they live in RAM and persist across commands until DSH
  closes, when the container is removed. Policies that need different mounts
  (for example `read-only` vs `workspace-write`) get separate containers, each
  with its own home.
- **Per command**: `podman exec` into the session container with the working
  directory mapped 1:1, the model-friendly environment (`NO_COLOR`,
  `TERM=dumb`, …) forwarded, `HOME=/home/agent`, a `DSH_JOB=<id>` tag, and
  the command run as `bash -c`. `podman exec` does not forward signals, so
  the executor signals every process carrying the tag (found via
  `/proc/*/environ` inside the container): `TERM` when the command is
  killed, `KILL` once the client has exited. Timeouts,
  cancellation, output budgets, spill files, and background-job `kill`
  behave exactly as with the stock executor.
- **Hardened by default**: all Linux capabilities dropped (`--cap-drop ALL`),
  read-only rootfs, PID ceiling of 512, 8 GiB memory cap (which the in-memory
  home and `/tmp` count against), no-new-privileges, and the container runs
  as `uid:gid 1000:1000`, the image's `agent` user. On rootless Podman
  (detected at bootstrap) `--userns=keep-id:uid=1000,gid=1000` maps the host
  user onto it, so the workspace stays writable.
- **Paths**: only the workspace (and additional writable roots) appear at
  their host paths, so DSH's file tools and bash agree. Everything else is
  container-only: the home is `/home/agent` on every host OS.
- **Sandbox modes**: `workspace-write` mounts the workspace read-write,
  `read-only` mounts it read-only, `danger-full-access` still confines the
  command to the container filesystem with the workspace writable. The
  reported `enforcement` is `full` unless `extraArgs` is set: those raw flags
  may add mounts or privileges, so they report `partial`. Host paths outside
  the mounts are not visible (ENOENT), so `denied` never fires.
- **Hard-fail policy**: if Podman cannot be made ready or the session
  container cannot start, commands fail with a `SandboxUnavailableError`
  naming the cause. Nothing ever falls back to host execution.
- **Recovery**: if a command fails at the podman level (exit 125) and the
  session container is no longer running (OOM, machine restart), it is
  forgotten. The next command re-checks readiness and starts a fresh
  container with an empty home.

## Configuration

Edit on the Plugins page (all live, no reload). Settings that shape the
session container take effect in a fresh container; a running session keeps
the one it started with until DSH closes.

`image` (empty by default: the managed `localhost/dsh-sandbox:<hash>` built
from the bundled Containerfile; set it to use your own image, for example a
pinned digest paired with `autoBuild: false`), `autoBuild`, `machine` (empty selects the default
machine), `autoInit`, `network` (`bridge`, or `none` for full isolation),
`capDrop`, `readOnlyRootfs`, `runAs`, `pidsLimit`, `memory`, `cpus`,
`homeSizeMb`, `tmpfsSizeMb`, `extraArgs`, plus the standard bash budgets
(`timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`, `graceMs`, …).

## What stays native, and why

- The **`podman` client** itself runs on the host: it is the transport.
- DSH's **file tools** (`read`, `write`, `edit`, `glob`, `grep`) operate on
  the workspace through the Host's filesystem service, not through bash.
  The sandbox confines command execution; it does not relocate the file tools.
- **GUI terminal panel** sessions and Host plumbing (LSP host, MCP stdio
  servers) are untouched in this version.

## Limitations

- System installs (`apt-get install`) cannot write the read-only rootfs and
  the agent is not root: add tools to the bundled `Containerfile`. User-space
  installs into the home work and persist until DSH closes.
- Processes a command leaves behind are killed when it ends, like before,
  daemons included. Only a process started with an emptied environment
  (`env -i`) escapes and runs until DSH closes.
- If DSH is killed without teardown, its container lingers (holding RAM)
  until the next DSH start removes it.
- macOS/Windows: relies on `podman machine`; if the machine is stopped between
  commands, the next call restarts it and the session's home is lost.
- Interactive full-screen programs (`vim`, `top`) have no TTY here: the bash
  tool runs non-interactive `bash -c` both before and after this change.
- The agent's working directory must stay inside the mounted workspace; paths
  outside it fail fast by design.
