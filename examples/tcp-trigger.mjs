import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const host = process.env.DLI_TCP_HOST || '127.0.0.1';
const port = Number(process.env.DLI_TCP_PORT || 9443);
const apiKeyId = process.env.DLI_API_KEY_ID;
const apiSecret = process.env.DLI_API_SECRET;
const projectSlug = process.env.PROJECT_SLUG;
const imageRef = process.env.IMAGE_REF;
const gitSha = process.env.GIT_SHA || null;
const useTls = process.env.DLI_TCP_TLS === 'true';

if (!apiKeyId || !apiSecret || !projectSlug || !imageRef) {
  console.error('Set DLI_API_KEY_ID, DLI_API_SECRET, PROJECT_SLUG, and IMAGE_REF');
  process.exit(1);
}

const timestamp = String(Math.floor(Date.now() / 1000));
const nonce = crypto.randomBytes(16).toString('hex');
const canonicalBody = JSON.stringify({
  action: 'deploy',
  projectSlug,
  imageRef,
  gitSha,
  smokeCmd: null,
});
const bodyHash = crypto.createHash('sha256').update(canonicalBody).digest('hex');
const canonical = `TCP\n/tcp/v1/deployments\n${timestamp}\n${nonce}\n${bodyHash}`;
const signature = crypto.createHmac('sha256', apiSecret).update(canonical).digest('hex');

const payload = JSON.stringify({
  apiKeyId,
  timestamp,
  nonce,
  signature,
  action: 'deploy',
  projectSlug,
  imageRef,
  gitSha,
});

const socket = useTls
  ? tls.connect({ host, port, rejectUnauthorized: process.env.DLI_TLS_INSECURE !== 'true' })
  : net.connect({ host, port });

socket.on('connect', () => {
  socket.write(payload + '\n');
});

socket.on('data', (chunk) => {
  process.stdout.write(chunk.toString('utf8'));
});

socket.on('error', (err) => {
  console.error('TCP Trigger error:', err.message);
  process.exit(1);
});
