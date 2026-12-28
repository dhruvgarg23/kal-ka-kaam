import type { AppConfig } from '../config.ts';
import type { ChatClient } from '../sarvam/client.ts';
import type { SpeechClient } from '../sarvam/speech.ts';
import type { VisionClient } from '../sarvam/vision.ts';
import type { TranslateClient } from '../sarvam/translate.ts';
import type { TtsClient } from '../sarvam/tts.ts';
import type { ReminderHub } from '../reminders/hub.ts';
import type { CreditsGuard, RateLimiter } from '../limits.ts';
import type { Store } from '../store.ts';
import type { PlanJobArgs } from '../agent/orchestrator.ts';

export interface AppDeps {
  store: Store;
  config: AppConfig;
  sarvam: ChatClient;
  speech: SpeechClient;
  vision: VisionClient;
  translate?: TranslateClient;
  tts?: TtsClient;
  reminderHub?: ReminderHub;
  rateLimiter?: RateLimiter;
  creditsGuard?: CreditsGuard;
}

export interface RouteDeps extends AppDeps {
  schedulePlanJob(args: PlanJobArgs): void;
  reminderHub: ReminderHub;
  rateLimiter: RateLimiter;
  creditsGuard: CreditsGuard;
}
