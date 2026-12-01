import { buildApp } from './app.js';

async function main() {
  const ctx = await buildApp();
  await ctx.app.listen({
    port: ctx.config.port,
    host: ctx.config.host,
  });

  const handleSignal = async () => {
    await ctx.shutdown();
    process.exit(0);
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
