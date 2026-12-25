FROM node:20-alpine AS build-base
WORKDIR /app
RUN --mount=type=cache,target=/var/cache/apk \
    apk add --no-cache python3 make g++ libc6-compat

FROM build-base AS engine-deps
COPY package*.json ./
COPY scripts/apply-node-pty-patch.mjs ./scripts/
COPY scripts/patches/ ./scripts/patches/

FROM engine-deps AS base
ARG NPM_REGISTRY=
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi
RUN --mount=type=cache,target=/root/.npm \
    npm install --omit=dev --legacy-peer-deps && \
    ARCH=$(uname -m) && \
    if [ "$ARCH" = "x86_64" ]; then \
      npm install @libsql/linux-x64-musl --legacy-peer-deps; \
    elif [ "$ARCH" = "aarch64" ]; then \
      npm install @libsql/linux-arm64-musl --legacy-peer-deps; \
    fi

FROM engine-deps AS builder
ARG NPM_REGISTRY=
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi
RUN --mount=type=cache,target=/root/.npm \
    npm install --legacy-peer-deps
COPY . .
RUN npm run build

FROM build-base AS frontend-builder
WORKDIR /app
COPY multi-agent-console/package*.json ./
ARG NPM_REGISTRY=
RUN if [ -n "$NPM_REGISTRY" ]; then npm config set registry "$NPM_REGISTRY"; fi
# Vite 构建需要 esbuild，在某些环境下需要显式安装以确保路径正确
RUN --mount=type=cache,target=/root/.npm \
    npm install esbuild --legacy-peer-deps && \
    npm install --legacy-peer-deps
COPY multi-agent-console/ .
# The legacy client and the API share the container's origin, just like /admin/.
RUN NODE_OPTIONS="--max-old-space-size=4096" VITE_API_URL="" npm run build

FROM node:20-alpine AS production
WORKDIR /app
RUN --mount=type=cache,target=/var/cache/apk \
    apk add --no-cache python3 make g++ libc6-compat
COPY --from=base /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/package.json .
COPY --from=builder /app/scripts/provision-default-admin.mjs ./scripts/
COPY --from=builder /app/src ./src
COPY --from=frontend-builder /app/dist ./public
RUN npm install -g tsx
COPY docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
RUN mkdir -p /app/workspace /app/data
VOLUME ["/app/workspace", "/app/data"]
EXPOSE 12323
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
