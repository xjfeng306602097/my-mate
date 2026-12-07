ARG MY_MATE_NODE_IMAGE=node:22-alpine
ARG MY_MATE_NPM_REGISTRY=https://registry.npmjs.org
ARG MY_MATE_NPM_LOGLEVEL=warn
FROM ${MY_MATE_NODE_IMAGE} AS build
ARG MY_MATE_NPM_REGISTRY
ARG MY_MATE_NPM_LOGLEVEL

WORKDIR /app
RUN apk add --no-cache build-base linux-headers
COPY packages/execution-runtime ./packages/execution-runtime
RUN --mount=type=cache,id=my-mate-runtime-worker-npm,target=/root/.npm \
    npm --prefix packages/execution-runtime ci --no-audit --no-fund --registry="${MY_MATE_NPM_REGISTRY}" \
    && npm --prefix packages/execution-runtime run build \
    && cc -static -O2 -Wall -Wextra -Werror packages/execution-runtime/native/landlock-run.c -o /my-mate-sandbox

COPY openapi/control-plane.openapi.yaml ./openapi/control-plane.openapi.yaml
COPY packages/shared-types ./packages/shared-types
RUN --mount=type=cache,id=my-mate-runtime-worker-npm,target=/root/.npm \
    npm --prefix packages/shared-types ci --no-audit --no-fund --loglevel="${MY_MATE_NPM_LOGLEVEL}" --registry="${MY_MATE_NPM_REGISTRY}" \
    && npm --prefix packages/shared-types run build

COPY services/runtime-worker/package.json services/runtime-worker/package-lock.json ./services/runtime-worker/
RUN --mount=type=cache,id=my-mate-runtime-worker-npm,target=/root/.npm \
    npm --prefix services/runtime-worker ci --no-audit --no-fund --loglevel="${MY_MATE_NPM_LOGLEVEL}" --registry="${MY_MATE_NPM_REGISTRY}"

COPY services/runtime-worker/tsconfig.json ./services/runtime-worker/tsconfig.json
COPY services/runtime-worker/src ./services/runtime-worker/src
RUN npm --prefix services/runtime-worker run build \
    && npm --prefix services/runtime-worker prune --omit=dev --no-audit --no-fund --registry="${MY_MATE_NPM_REGISTRY}" \
    && npm --prefix packages/shared-types prune --omit=dev --no-audit --no-fund --registry="${MY_MATE_NPM_REGISTRY}"

FROM ${MY_MATE_NODE_IMAGE} AS runtime

ARG MY_MATE_RUNTIME_WORKER_VERSION=0.1.0
ARG MY_MATE_RUNTIME_WORKER_IMAGE=my-mate-runtime-worker:0.1.0
ARG MY_MATE_BUILD_REVISION=unknown
ARG MY_MATE_BUILD_DATE=unknown
ARG MY_MATE_BUILD_SOURCE=unknown

LABEL io.my-mate.runtime-worker="true" \
      org.opencontainers.image.licenses="MIT" \
      io.my-mate.runtime-protocol="my_mate_runtime_v1" \
      io.my-mate.runtime-worker.version="${MY_MATE_RUNTIME_WORKER_VERSION}" \
      org.opencontainers.image.title="My Mate Runtime Worker" \
      org.opencontainers.image.version="${MY_MATE_RUNTIME_WORKER_VERSION}" \
      org.opencontainers.image.revision="${MY_MATE_BUILD_REVISION}" \
      org.opencontainers.image.created="${MY_MATE_BUILD_DATE}" \
      org.opencontainers.image.source="${MY_MATE_BUILD_SOURCE}"

ENV NODE_ENV=production
ENV PORT=4040
ENV MY_MATE_WORKSPACE=/workspace
ENV MY_MATE_RUNTIME_WORKER_VERSION=${MY_MATE_RUNTIME_WORKER_VERSION}
ENV MY_MATE_RUNTIME_WORKER_IMAGE=${MY_MATE_RUNTIME_WORKER_IMAGE}
ENV MY_MATE_BUILD_REVISION=${MY_MATE_BUILD_REVISION}
ENV MY_MATE_BUILD_DATE=${MY_MATE_BUILD_DATE}
ENV MY_MATE_BUILD_SOURCE=${MY_MATE_BUILD_SOURCE}
ENV MY_MATE_NATIVE_SANDBOX=landlock
ENV PATH="/app/services/runtime-worker/node_modules/.bin:${PATH}"

WORKDIR /app/services/runtime-worker

# Used only by the privileged, short-lived network-namespace enforcer. The
# Worker itself continues to run as `node` with all capabilities dropped.
USER root
RUN apk add --no-cache iptables python3 py3-pip bash
COPY services/runtime-worker/egress-enforcer.sh /usr/local/bin/runtime-worker-egress-enforcer
COPY services/runtime-worker/egress-enforcer-check.sh /usr/local/bin/runtime-worker-egress-enforcer-check
RUN chmod 0755 /usr/local/bin/runtime-worker-egress-enforcer /usr/local/bin/runtime-worker-egress-enforcer-check

COPY --from=build /app/services/runtime-worker/package.json ./package.json
COPY --from=build /app/services/runtime-worker/node_modules ./node_modules
COPY --from=build /app/services/runtime-worker/dist ./dist
COPY --from=build /app/packages/shared-types /app/packages/shared-types
COPY --from=build /app/packages/execution-runtime/package.json /app/packages/execution-runtime/package.json
COPY --from=build /app/packages/execution-runtime/dist /app/packages/execution-runtime/dist
COPY --from=build /my-mate-sandbox /usr/local/bin/my-mate-sandbox
COPY LICENSE THIRD_PARTY_NOTICES.md /app/

RUN mkdir -p /workspace && chown -R node:node /app /workspace

USER node
EXPOSE 4040

HEALTHCHECK --interval=5s --timeout=2s --start-period=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4040/health').then((response)=>process.exit(response.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/src/daemon.js"]

# Dedicated DSH image. Its Node 24 interpreter is private to the native CLI.
FROM node:24-alpine AS dsh-dependencies
RUN npm install --prefix /opt/deepseek --omit=dev --no-audit --no-fund \
    @deepseek-ai/dsh@0.2.2-rc.5 @deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.5

FROM runtime AS deepseek-harness
COPY --from=dsh-dependencies /usr/local/bin/node /app/deepseek/bin/node
COPY --from=dsh-dependencies /opt/deepseek/node_modules /app/deepseek/node_modules
ENV MY_MATE_DEEPSEEK_DSH_ROOT=/app/deepseek/node_modules/@deepseek-ai/dsh
ENV MY_MATE_DEEPSEEK_NODE=/app/deepseek/bin/node

FROM runtime AS default
