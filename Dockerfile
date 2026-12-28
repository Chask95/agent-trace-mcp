FROM node:22-slim AS builder

WORKDIR /build

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime

RUN groupadd --system appuser && useradd --system --gid appuser --create-home appuser

WORKDIR /app

COPY --from=builder /build/package.json ./
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/dist ./dist
COPY fixtures ./fixtures

RUN mkdir -p /app/traces && chown -R appuser:appuser /app

USER appuser

ENTRYPOINT ["node", "dist/index.js"]
CMD ["serve", "--root", "fixtures/sample-workspace"]
