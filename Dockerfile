# Stage 1: Build Frontend & Backend
FROM node:22-alpine AS builder
WORKDIR /app

RUN apk add --no-cache python3 make g++

COPY package.json ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/

RUN npm install --workspaces

COPY backend ./backend
COPY frontend ./frontend

RUN npm --workspace=frontend run build
RUN npm --workspace=backend run build

# Stage 2: Production Runtime
FROM node:22-alpine AS runner
WORKDIR /app

RUN apk add --no-cache libstdc++ tini

ENV NODE_ENV=production
ENV PORT=3001
ENV HOST=0.0.0.0
ENV DB_PATH=/data/control-plane.db

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/backend/package.json ./backend/
COPY --from=builder /app/backend/dist ./backend/dist
COPY --from=builder /app/frontend/dist ./frontend/dist

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 3001 9443

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "backend/dist/index.js"]
