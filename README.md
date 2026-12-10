# DSH Podman Shell

A DeepSeek Harness (DSH) bundle that runs every agent `bash` command inside a
Podman container instead of on your machine. The agent gets a real Linux
toolbox and a home directory that lasts until DSH closes. The host only ever
sees your project folder.

```
host (DSH)                          Podman (VM on macOS/Windows)
┌──────────────┐  podman exec   ┌─────────────────────────────────────┐
│  bash tool   │ ─────────────▶ │  session container (one per DSH)    │
└──────────────┘                │   /Users/you/project  ← bind mount  │
                                │   /home/agent         ← RAM, per DSH│
                                │   /tmp                ← RAM, per DSH│
                                │   everything else     ← read-only   │
                                └─────────────────────────────────────┘
```

## What survives, and for how long

| Location                     | Backed by   | Lives until                    |
| ---------------------------- | ----------- | ------------------------------ |
| Workspace (your project)     | host disk   | forever: it is your folder     |
| `/home/agent` (`$HOME`)      | RAM (tmpfs) | DSH closes                     |
| `/tmp`                       | RAM (tmpfs) | DSH closes                     |
| Processes started by a command | (none)    | that command ends              |
| Rest of the filesystem       | image       | read-only, never changes       |

So within one DSH session the agent can install user-space tools once and
reuse them: `npm install -g`, `pipx`/`uv tool install`, venvs. `~/.local/bin`
is already on `PATH`, and npm's global prefix points at `~/.local`. When you
close DSH the container and its home are deleted. Nothing outside your
workspace leaks to the host.

What the agent **cannot** do: `apt-get install` (non-root, read-only rootfs).
Tools needed in every session belong in the `Containerfile`.

### Host paths vs container paths

Only the workspace appears at its host path (for example
`/Users/you/project`), because DSH's file tools and the bash tool must agree
on paths. Everything else is container-only, whatever the host OS: the home
is `/home/agent`, and host locations such as your real home do not exist in
the container.

## Requirements

- `podman` on the host's `PATH`.
- macOS/Windows: a Podman machine. One is created and started on demand, but
  the defaults give it only 2 GiB of RAM. The home and `/tmp` live in RAM and
  the container may use up to 8 GiB, so give the machine room:

  ```sh
  podman machine stop
  podman machine set --memory 8192 --disk-size 100
  podman machine start
  ```

- Linux: a reachable Podman API (rootful, or rootless with the socket active).
- Podman 4.3 or newer when rootless: the executor detects rootless Podman and
  adds `--userns=keep-id:uid=1000,gid=1000`, so the container user owns the
  workspace like your host user does.

## Install

From DSH's Plugins page, or with the `dsh` CLI, either way:

```sh
# From GitHub. Pin a full commit: DSH can then update it, and a later push
# cannot change what runs.
dsh plugin --profile <name> add github:<owner>/<repo>#<commit-sha>

# From a local folder (installed as a link; code changes need a DSH restart).
dsh plugin --profile <name> add /path/to/dsh-podman-shell
```

No `pnpm install` and no build step are needed: the plugin is plain
JavaScript, and its `@deepseek-ai/*` imports are `peerDependencies`, which
DSH resolves to its own installed copies in both cases. That sharing is
required: the executor subclasses DSH's shell classes and must run on the
same cordis instance. Do not move them to `dependencies`. They are repeated
under `devDependencies` only for the tests.

The package pins the DSH version it was tested against (0.2.2-rc.5, in
`engines.dsh`); on other versions DSH disables it with a warning. Its
`cordis.patch.yml` disables the stock Seatbelt executor
(`@deepseek-ai/dsh-bash-sandbox`) and mounts this one as `ctx.shell`. Nothing
falls back to the host: if Podman cannot be made ready, commands fail with a
`SANDBOX_UNAVAILABLE` error naming the cause.

The first command pays for building the image (a few minutes). Later DSH
sessions pay one container start (about a second), and each command one
`podman exec`.

## Configuration

Set on DSH's Plugins page. Changes apply live: settings that shape the
container take effect in a fresh container, while a running session keeps
the container (and home) it started with.

| Key              | Default                        | Notes                                                    |
| ---------------- | ------------------------------ | -------------------------------------------------------- |
| `image`          | (managed)                      | Empty: built from `Containerfile`, tagged by its hash. Set to use your own image |
| `autoBuild`      | `true`                         | Build `image` from the bundled `Containerfile` if missing |
| `homeSizeMb`     | `4096`                         | Cap of the in-memory home                                |
| `tmpfsSizeMb`    | `1024`                         | Cap of the in-memory `/tmp`                              |
| `memory`         | `8g`                           | Container memory cap; home and `/tmp` count against it  |
| `cpus`           | (host)                         | `--cpus`                                                 |
| `network`        | `bridge`                       | `none` cuts all network access                           |
| `runAs`          | `1000:1000`                    | Container user; empty runs as root                       |
| `readOnlyRootfs` | `true`                         | `false` lets the agent write the container filesystem (lost when DSH closes) |
| `capDrop`        | `true`                         | Drop all Linux capabilities                              |
| `pidsLimit`      | `512`                          |                                                          |
| `extraArgs`      | `[]`                           | Raw `podman run` flags; reported as `partial` enforcement |
| `machine`, `autoInit` | `''`, `true`              | Which Podman machine to start, and whether to create one |

Standard bash budgets (`timeoutMs`, `maxOutputBytes`, `graceMs`, …) behave
exactly as in the stock executor. Full contract: [`docs/DETAIL.md`](docs/DETAIL.md).

## Customizing the image

Edit `Containerfile`. With `image` left empty, the plugin tags its image
`localhost/dsh-sandbox:<hash of Containerfile>`, so after the edit the first
command following a DSH restart (or plugin reload) builds the new image, and
older `localhost/dsh-sandbox` tags are removed. No manual rebuild or cleanup.

Keep the `agent` user at uid 1000 with home `/home/agent`: the executor's
defaults rely on it.

## Testing

```sh
pnpm install && pnpm test
```

The tests mount the executor in a real cordis context, on the real DSH
packages, with only `podman` simulated. They do not exercise a real
container. After changing the container flags or the `Containerfile`, smoke
test by hand:

```sh
podman build -t dsh-smoke -f Containerfile .
# Drop the --userns line on rootful podman.
podman run -d --name dsh-smoke --read-only --user 1000:1000 --cap-drop ALL \
  --userns keep-id:uid=1000,gid=1000 \
  --tmpfs /tmp:size=1024m \
  --mount type=tmpfs,destination=/home/agent,tmpfs-size=4096m,tmpfs-mode=0700,chown=true \
  -v "$PWD:$PWD:rw" dsh-smoke catatonit -P
podman exec dsh-smoke bash -c 'id; echo $HOME; touch ~/ok && ls -la ~'
podman exec dsh-smoke bash -c 'ls ~/ok'   # survives across exec calls
podman exec -w "$PWD" dsh-smoke bash -c 'touch smoke-ok && rm smoke-ok'   # workspace writable
# Kill by job tag: the setsid daemon must die too.
podman exec -e DSH_JOB=1 dsh-smoke bash -c 'setsid sleep 300 & sleep 300 &'
podman exec dsh-smoke bash -c 'grep -lzx DSH_JOB=1 /proc/[0-9]*/environ | cut -d/ -f3 | xargs kill -KILL'
podman exec dsh-smoke pgrep sleep || echo 'all gone'
podman rm -f --time 0 dsh-smoke && podman image rm dsh-smoke
```

## Known issues

- **Escaping processes:** every process a command starts inherits a
  `DSH_JOB` tag and is killed when the command ends, daemons included. Only a
  process that wipes its environment (`env -i ...`) escapes, and it keeps
  running until DSH closes.
- **RAM pressure:** a home that outgrows `memory` gets processes OOM-killed.
  If the container itself dies (OOM, machine restart), the next command
  starts a fresh one with an empty home.
- **No TTY:** full-screen programs (`vim`, `top`) do not work, as with the
  stock executor.
