# @local/dsh-bash-podman

DSH bundle: run every agent bash command inside a Podman container.

Disables the shipped Seatbelt-backed `ctx.shell` executor (`dsh-bash-sandbox`)
and mounts this Podman-backed executor instead. Commands run as
`podman run --rm -i` with the session workspace bind-mounted read-write at
its host path; the Podman machine is started on demand and the toolchain
image (`Dockerfile`, Debian-based: git, curl, ripgrep, jq, python3, node/npm,
make) is built automatically when missing.

Failures to make Podman ready hard-fail commands — no host fallback.

See `docs/DETAIL.md` for the full contract and configuration knobs.
