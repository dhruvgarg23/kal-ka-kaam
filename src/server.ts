import { loadConfig, loadDotEnv } from './config.ts';
import { Store } from './store.ts';
import { SarvamClient } from './sarvam/client.ts';
import { buildApp } from './app.ts';

loadDotEnv();
const config = loadConfig();
const store = new Store(config.dbPath);
const sarvam = new SarvamClient({
  apiKey: config.sarvamApiKey,
  baseUrl: config.sarvamBaseUrl,
});

const app = await buildApp({ store, config, sarvam }, { logger: true });

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, 'Shutting down');
  try {
    await app.close();
  } finally {
    store.close();
    process.exit(0);
  }
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port: config.port, host: config.host });
  const keyState = sarvam.configured
    ? `Sarvam key loaded · model ${config.chatModel}`
    : 'No SARVAM_API_KEY — plans will run in degraded mode';
  app.log.info(`Kal Ka Kaam → http://${config.host}:${config.port} (${keyState})`);
} catch (err) {
  app.log.error(err);
  store.close();
  process.exit(1);
}
