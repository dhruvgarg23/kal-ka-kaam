import { loadConfig, loadDotEnv } from './config.ts';
import { Store } from './store.ts';
import { SarvamClient } from './sarvam/client.ts';
import { SarvamSpeechClient } from './sarvam/speech.ts';
import { SarvamVisionClient } from './sarvam/vision.ts';
import { SarvamTranslateClient } from './sarvam/translate.ts';
import { SarvamTtsClient } from './sarvam/tts.ts';
import { createReminderHub } from './reminders/hub.ts';
import { ReminderScheduler } from './reminders/scheduler.ts';
import { buildApp } from './app.ts';

loadDotEnv();
const config = loadConfig();
const store = new Store(config.dbPath);
const sarvam = new SarvamClient({
  apiKey: config.sarvamApiKey,
  baseUrl: config.sarvamBaseUrl,
});
const speech = new SarvamSpeechClient({
  apiKey: config.sarvamApiKey,
  baseUrl: config.sarvamBaseUrl,
  model: config.sttModel,
});
const vision = new SarvamVisionClient({
  apiKey: config.sarvamApiKey,
  baseUrl: config.sarvamBaseUrl,
  model: config.visionModel,
});
const translate = new SarvamTranslateClient({
  apiKey: config.sarvamApiKey,
  baseUrl: config.sarvamBaseUrl,
  model: config.translateModel,
});
const tts = new SarvamTtsClient({
  apiKey: config.sarvamApiKey,
  baseUrl: config.sarvamBaseUrl,
  model: config.ttsModel,
  speaker: config.ttsSpeaker,
  voices: config.ttsVoices,
});
const reminderHub = createReminderHub();
const scheduler = new ReminderScheduler({
  store,
  publish: (event) => reminderHub.publish(event.workspaceId, event),
});

const app = await buildApp(
  { store, config, sarvam, speech, vision, translate, tts, reminderHub },
  { logger: true },
);

const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, 'Shutting down');
  scheduler.stop();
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
  scheduler.start();
  const keyState = sarvam.configured
    ? `Sarvam key loaded · model ${config.chatModel}`
    : 'No SARVAM_API_KEY — plans will run in degraded mode';
  app.log.info(`Kal Ka Kaam → http://${config.host}:${config.port} (${keyState})`);
} catch (err) {
  app.log.error(err);
  store.close();
  process.exit(1);
}
