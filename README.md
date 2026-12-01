# DockerOps Control Plane (`docker-logging-infra`)

Production-ready Docker Desktop web clone with RBAC + 2FA access, separate & unified FTS5 log monitoring, image builds, volume management, HMAC-authenticated HTTPS & TLS-TCP CI/CD triggers with SSE status streaming, and zero-downtime Blue/Green Preprod-to-Prod promotion with 1-click rollback.

## Quick Start (Production Compose)

```bash
cp .env.example .env
# Edit JWT_SECRET, ENCRYPTION_KEY, and BOOTSTRAP_ADMIN_PASSWORD
docker compose up -d --build
```

- Dashboard & API (via Caddy): `http://localhost` (or API directly on `:3001`)
- TLS/TCP Signed CI Trigger Port: `:9443`

## Local Development

```bash
npm install --workspaces
npm run dev
```

- Vite Web UI: `http://localhost:5173`
- Fastify API: `http://localhost:3001`

## Security Architecture

- **Dashboard RBAC**: `admin`, `approver`, `operator`, `viewer` with Argon2id passwords, `HttpOnly; SameSite=Strict` JWT cookies, and optional TOTP 2FA (required on approval when enabled).
- **CI/CD Auth**: Scoped API keys + `HMAC-SHA256` request signing (`X-Api-Key-Id`, `X-Timestamp` ±300s, `X-Nonce` SQLite replay guard, `X-Signature`).
- **Least-Privilege Docker Socket**: Production Compose routes Docker API calls through `tecnativa/docker-socket-proxy` with `EXEC=0`, `SWARM=0`, `SECRETS=0`.

## Testing

```bash
npm run typecheck
npm test
npm run build
```
