# dsh-sandbox: the toolchain image the Podman bash executor runs commands in.
# Built automatically by the plugin when the tag is missing; rebuild with:
#   podman build -t localhost/dsh-sandbox:latest -f Dockerfile .
FROM docker.io/library/debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    NO_COLOR=1

# libatomic1 is node's one library beyond Debian slim. python3-venv gives every
# venv its own pip; a global pip is refused anyway (PEP 668), so no python3-pip.
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash libatomic1 \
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

WORKDIR /
