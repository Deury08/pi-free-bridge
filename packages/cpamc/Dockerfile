# CPAMC with the shared relay and WARP inside (multi-host-bridge T5, S13, S14).
#
# The native install keeps the relay and WARP in `~/.free-bridge/` and points
# CPAMC at them. This image does the same thing in a `/data` volume, so a CPAMC
# that runs here is self-contained: its own relay, its own WARP pool, its own IP
# ledger, and no shared ports with the host install (S3).
#
# There is no `--cap-add NET_ADMIN` and there is no `/dev/net/tun`, because the
# T5 spike measured that neither is needed: `warp-minimal` is a userspace masque
# client that listens on loopback. What it *does* need is a trust store —
# `node:24-slim` ships none, and without one Go refuses Cloudflare's certificate
# and the pool never fills. Both facts are why this Dockerfile copies a CA bundle
# and nothing else privileged.
#
#   docker build -f packages/cpamc/Dockerfile -t pi-free-bridge-cpamc .
#   docker run -d --name cpamc-free -p 18317:8317 -v cpamc-data:/data pi-free-bridge-cpamc
#
# `-p 18788:8788` is deliberately absent from the example above: the relay is the
# container's own, and publishing it invites a second host to bind a relay that
# the first one already owns.

# Stage 1: fetch `warp-minimal` through the core's own installer, so the download
# path and the checksum verification are the extension's, not a copy of them.
FROM node:24-slim AS warp

WORKDIR /src
COPY package.json ./package.json
COPY core ./core
COPY relay.mjs ./relay.mjs
COPY packages ./packages

# A private HOME keeps the bridge config the installer writes out of the final
# image; only the binary is carried forward.
ARG WARP_MINIMAL_URL=
RUN HOME=/tmp/build-home WARP_MINIMAL_URL=${WARP_MINIMAL_URL} node packages/cpamc/scripts/fetch-warp.mjs /opt/free-bridge

# Stage 2: CPAMC itself, taken from the upstream image so this one never pins a
# CPAMC version of its own.
FROM eceasy/cli-proxy-api:latest AS cpamc

# Stage 3: the image a user runs.
FROM node:24-slim

# The relay needs to reach Cloudflare to register WARP devices. Go reads this
# before the system store, and the bundle below is the one it reads.
ENV NODE_ENV=production \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    FREE_BRIDGE_RELAY_PORT=8788 \
    FREE_BRIDGE_WARP_PORT=8789 \
    FREE_BRIDGE_STATE_DIR=/data/free-bridge \
    CPAMC_CONFIG=/data/config.yaml

COPY --from=cpamc /CLIProxyAPI/CLIProxyAPI /CLIProxyAPI/CLIProxyAPI
COPY --from=cpamc /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=warp /opt/free-bridge/warp-minimal /opt/free-bridge/warp-minimal

WORKDIR /app
COPY package.json ./package.json
COPY relay.mjs ./relay.mjs
COPY core ./core
COPY packages ./packages

# The state directory lives on a volume: an image upgrade must not redownload the
# binaries or forget the quota ledger.
VOLUME ["/data"]
EXPOSE 8317

ENTRYPOINT ["node", "/app/packages/cpamc/docker-entrypoint.mjs"]
