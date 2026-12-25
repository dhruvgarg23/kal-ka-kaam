import type { AppConfig } from '../config.ts';
import type { ChatClient } from '../sarvam/client.ts';
import type { Store } from '../store.ts';
import type { PlanJobArgs } from '../agent/orchestrator.ts';

export interface AppDeps {
  store: Store;
  config: AppConfig;
  sarvam: ChatClient;
}

export interface RouteDeps extends AppDeps {
  schedulePlanJob(args: PlanJobArgs): void;
}
