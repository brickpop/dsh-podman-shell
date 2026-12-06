# Podman command sandbox

Replaces DSH's local bash executor: every command the agent runs through the
`bash` tool — foreground, backgrounded jobs included — executes inside a
Podman container instead of on the host. The host only ever runs the `podman`
client that carries the command across the VM boundary.

## How it works

- **Readiness bootstrap** (once per activation, reused afterwards): verify the
  `podman` client on the PATH, start the Podman machine when the API is
  unreachable (`machine start`, or `machine init` first if none exists), then
  ensure the sandbox image exists — building it from the bundled Dockerfile
  when missing. The first command after installation pays for the image build;
  later commands pay only a normal container start.
- **Per command**: `podman run --rm -i` with the session workspace
  bind-mounted read-write at its identical host path, working directory mapped
  1:1, model-friendly environment (`NO_COLOR`, `TERM=dumb`, …) forwarded, and
  the command executed as `bash -c`. Timeouts, cancellation, output budgets,
  spill files, and background-job `kill` behave exactly as the stock executor.
- **Hardened by default**: all Linux capabilities dropped (`--cap-drop ALL`),
  read-only container rootfs with a 256 MiB tmpfs `/tmp`, PID ceiling of 512,
  2 GiB memory cap, no-new-privileges, and the container runs as
  `uid:gid 1000:1000` with `HOME=/tmp` so tool caches (npm, pip) keep
  working. A runtime package install inside the sandbox targets the workspace
  or `/tmp`; permanent tools belong in the image.
- **Sandbox modes**: `workspace-write` mounts the workspace read-write,
  `read-only` mounts it read-only, `danger-full-access` still confines the
  command to the container filesystem with the workspace writable. The
  reported `enforcement` is derived from the mounts actually established:
  `full` while every bind source stays inside the policy's declared roots; an
  escaping mount (typically via `extraArgs`) reports `partial`. Host paths
  outside the mounts are not visible (ENOENT), so `denied` never fires.
- **Hard-fail policy**: if Podman cannot be made ready, commands fail with a
  `SandboxUnavailableError` naming the cause (missing client, machine failure,
  build failure). Nothing ever falls back to host execution.
- **Cleanup**: containers are named per call, removed via `--rm` plus a
  best-effort `rm -f` when a process is killed, so no sandboxes leak.

## Configuration

Edit on the Plugins page (all live, no reload): `image` (default
`localhost/dsh-sandbox:latest`; a digest reference such as
`localhost/dsh-sandbox@sha256:…` pins the build — pair it with
`autoBuild: false`), `autoBuild`, `machine` (empty selects the default
machine), `autoInit`, `network` (`bridge`, or `none` for full isolation),
`capDrop`, `readOnlyRootfs`, `runAs`, `sandboxHome`, `pidsLimit`, `memory`,
`cpus`, `tmpfsSizeMb`, `stopSignal`, `extraArgs`, plus the standard bash
budgets (`timeoutMs`, `maxTimeoutMs`, `maxOutputBytes`, `graceMs`, …).

## What stays native, and why

- The **`podman` client** itself runs on the host — it is the transport.
- DSH's **file tools** (`read`, `write`, `edit`, `glob`, `grep`) operate on
  the workspace through the Host's filesystem service, not through bash.
  The sandbox confines command execution; it does not relocate the file tools.
- **GUI terminal panel** sessions and Host plumbing (LSP host, MCP stdio
  servers) are untouched in this version.

## Limitations

- Runtime system installs (`apt-get install`, `npm install -g`) cannot write
  the read-only rootfs by design: install into the workspace/venv, add tools
  to the bundled Dockerfile, or relax `readOnlyRootfs` / `runAs` in config.
- macOS/Windows: relies on `podman machine`; if the machine is stopped between
  commands the next call restarts it (a visible pause of a few seconds).
- Interactive full-screen programs (`vim`, `top`) have no TTY here — the bash
  tool runs non-interactive `bash -c` both before and after this change.
- The agent's working directory must stay inside the mounted workspace; paths
  outside it fail fast by design.
