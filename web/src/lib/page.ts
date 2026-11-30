import type { ActivityEvent, GatewayRequestLog, Job, Overview } from './types.ts';

export interface LiveState {
  activity: ActivityEvent[];
  requests: GatewayRequestLog[];
  jobs: Job[];
}

export interface PageProps {
  overview: Overview | null;
  refresh: () => Promise<void>;
  live: LiveState;
  navigate: (path: string) => void;
}

export const emptyLive: LiveState = { activity: [], requests: [], jobs: [] };
