# =============================================================================
# Reaktor toolchain image (brief §5.5)
#
# One image serves dev / test / deploy / sweep via different commands.
# Built for rootless Podman; works unchanged with `docker build`.
# =============================================================================

# Digest-pinned, NOT :latest — a floating tag would silently change the compiler
# toolchain under a deployment. Tag shown for humans; the digest is what binds.
FROM node:22.14.0-bookworm-slim@sha256:1c18d9ab3af4585870b92e4dbc5cac5a0dc77dd13df1a5905cea89fc720eb05b

# git is needed by some solidity tooling for source resolution; tini gives us
# correct signal handling so the sweep loop stops cleanly on SIGTERM.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git tini ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Run as an unprivileged user. The base image ships uid/gid 1000 as `node`.
# Under rootless Podman this maps into the user namespace, so files written to
# mounted volumes stay owned by the invoking user.
WORKDIR /app
RUN chown node:node /app
USER node

# Dependencies first so the layer caches independently of source changes.
COPY --chown=node:node package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

# Source last — edits here do not invalidate the dependency layer.
COPY --chown=node:node . .

RUN npx hardhat compile

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["npx", "hardhat", "test"]
