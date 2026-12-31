/** Only counters and fixed categories cross the maintenance/UI boundary. */
export interface MaintenanceProgress {
  phase: 'discovering' | 'indexing' | 'consolidating' | 'paused' | 'failed' | 'complete' | 'recovering' | 'idle';
  done: number;
  total?: number;
  remote?: boolean;
  reason?: 'deadline' | 'provider' | 'storage' | 'cancelled' | 'invalid' | 'unknown' | 'no-progress';
}

export type ReportProgress = (progress: MaintenanceProgress) => void;
