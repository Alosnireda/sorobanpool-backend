export interface KeeperJobRunState {
  job: string;
  lastStartedAt: Date;
  lastFinishedAt: Date | null;
  lastResult: 'ok' | 'refused' | 'errored' | 'running';
}

export class KeeperJobStateStore {
  private readonly state = new Map<string, KeeperJobRunState>();

  recordStart(job: string, at: Date): void {
    this.state.set(job, {
      job,
      lastStartedAt: at,
      lastFinishedAt: null,
      lastResult: 'running',
    });
  }

  recordFinish(job: string, at: Date, result: 'ok' | 'refused' | 'errored'): void {
    const prev = this.state.get(job);
    this.state.set(job, {
      job,
      lastStartedAt: prev?.lastStartedAt ?? at,
      lastFinishedAt: at,
      lastResult: result,
    });
  }

  get(job: string): KeeperJobRunState | undefined {
    return this.state.get(job);
  }

  list(): KeeperJobRunState[] {
    return Array.from(this.state.values());
  }

  isStale(job: string, now: Date, maxAgeMs: number): boolean {
    const entry = this.state.get(job);
    if (!entry || !entry.lastFinishedAt) return true;
    return now.getTime() - entry.lastFinishedAt.getTime() > maxAgeMs;
  }
}
