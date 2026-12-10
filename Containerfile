# dsh-sandbox: the toolchain image the Podman bash executor runs commands in.
# Built automatically by the plugin when the tag is missing; rebuild with:
#   podman build -t localhost/dsh-sandbox:latest -f Containerfile .
FROM docker.io/library/debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    NO_COLOR=1

# libatomic1 is node's one library beyond Debian slim. python3-venv gives every
# venv its own pip; a global pip is refused anyway (PEP 668), so no python3-pip.
# catatonit is the session container's PID 1 (see index.js).
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash libatomic1 catatonit \
      ca-certificates curl wget git openssh-client gnupg \
      jq file less nano procps unzip zip tar gzip bzip2 xz-utils \
      ripgrep fd-find findutils sed gawk grep diffutils \
      fzf just \
      python3 python3-venv \
      nodejs npm make pkg-config \
  && rm -rf /var/lib/apt/lists/*

# agentic-wiki CLI (self-contained binary; asset names follow dpkg architectures).
ARG WIKI_VERSION=v0.17.0
RUN mkdir -p /tmp/wiki \
  && curl -fsSL "https://github.com/agentic-wiki/wiki/releases/download/${WIKI_VERSION}/wiki_linux_$(dpkg --print-architecture).tar.gz" \
     | tar -xz -C /tmp/wiki \
  && mv /tmp/wiki/wiki /usr/local/bin/wiki \
  && chmod +x /usr/local/bin/wiki \
  && rm -rf /tmp/wiki \
  && wiki --version

# The agent's identity. uid 1000 and /home/agent must match the executor's
# defaults (`runAs`, AGENT_HOME in index.js). At runtime /home/agent is an
# in-memory tmpfs seeded from this skeleton, so a passwd entry exists for
# tools that look the home up (ssh, git) instead of reading $HOME.
RUN useradd --create-home --uid 1000 --user-group --shell /bin/bash agent

# User-space installs land in the home and are on PATH for every later
# command: `npm install -g`, `pip install` inside venvs, `uv`/`pipx` tools.
ENV NPM_CONFIG_PREFIX=/home/agent/.local \
    PATH=/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

WORKDIR /
