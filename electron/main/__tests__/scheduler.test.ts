import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: class {},
  Notification: {
    isSupported: () => false,
  },
}));

vi.mock('../db', () => ({
  getDb: vi.fn(),
  createSession: vi.fn(),
}));

vi.mock('../orchestrator', () => ({
  executeBackgroundQuery: vi.fn(),
}));

vi.mock('../telegram-bridge', () => ({
  sendTelegramNotification: vi.fn(),
  isTelegramConfigured: vi.fn(() => false),
}));

import {
  calculateNextRun,
  claimScheduledTaskForRun,
  reconcileActiveCronNextRuns,
  SCHEDULER_CRON_TIMEZONE,
} from '../scheduler';

describe('scheduler cron timezone', () => {
  it('interprets cron expressions as UTC explicitly', () => {
    const next = calculateNextRun('cron', '0 11 * * *', new Date('2026-05-26T00:00:00.000Z'));

    expect(SCHEDULER_CRON_TIMEZONE).toBe('UTC');
    expect(next?.toISOString()).toBe('2026-05-26T11:00:00.000Z');
  });

  it('keeps interval schedules relative to the provided clock', () => {
    const next = calculateNextRun('interval', String(60_000), new Date('2026-05-26T10:00:00.000Z'));

    expect(next?.toISOString()).toBe('2026-05-26T10:01:00.000Z');
  });
});

describe('scheduler task claim', () => {
  it('claims a task only when the atomic update affects one row', () => {
    const db = {
      sql: '',
      params: [] as unknown[],
      prepare(sql: string) {
        this.sql = sql;
        return {
          run: (...params: unknown[]) => {
            this.params = params;
            return { changes: 1 };
          },
        };
      },
    };

    expect(claimScheduledTaskForRun(db, 'task-1', '2026-05-26T11:00:00.000Z')).toBe(true);
    expect(db.sql).toContain("status = 'active'");
    expect(db.sql).toContain('next_run = ?');
    expect(db.params).toEqual(['task-1', '2026-05-26T11:00:00.000Z']);
  });

  it('skips a task when another scheduler already claimed it', () => {
    const db = {
      prepare: () => ({
        run: () => ({ changes: 0 }),
      }),
    };

    expect(claimScheduledTaskForRun(db, 'task-1', '2026-05-26T11:00:00.000Z')).toBe(false);
  });
});

describe('scheduler cron reconciliation', () => {
  it('updates stale active cron next_run values using UTC semantics', () => {
    const updates: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        if (sql.includes('SELECT id, schedule_value, next_run')) {
          return {
            all: () => [
              {
                id: 'task-1',
                schedule_value: '0 11 * * *',
                next_run: '2026-05-26T14:00:00.000Z',
              },
            ],
          };
        }
        return {
          run: (...params: unknown[]) => {
            updates.push(params);
          },
        };
      },
    };

    const count = reconcileActiveCronNextRuns(db, new Date('2026-05-26T00:00:00.000Z'));

    expect(count).toBe(1);
    expect(updates).toEqual([
      ['2026-05-26T11:00:00.000Z', 'task-1'],
    ]);
  });

  it('does not update cron rows whose next_run is already consistent', () => {
    const updates: unknown[][] = [];
    const db = {
      prepare(sql: string) {
        if (sql.includes('SELECT id, schedule_value, next_run')) {
          return {
            all: () => [
              {
                id: 'task-1',
                schedule_value: '0 11 * * *',
                next_run: '2026-05-26T11:00:00.000Z',
              },
            ],
          };
        }
        return {
          run: (...params: unknown[]) => {
            updates.push(params);
          },
        };
      },
    };

    const count = reconcileActiveCronNextRuns(db, new Date('2026-05-26T00:00:00.000Z'));

    expect(count).toBe(0);
    expect(updates).toEqual([]);
  });
});
