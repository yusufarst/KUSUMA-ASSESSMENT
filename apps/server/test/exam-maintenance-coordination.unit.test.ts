import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedContext } from '../src/auth/service.js';
import type { AuthDbPool } from '../src/auth/types.js';

const transaction = vi.hoisted(() => vi.fn());
vi.mock('../src/auth/internalAuthDb.js', () => ({ withVerifiedSessionDbContext: transaction }));

import { withDurableMediaMaintenanceFence } from '../src/gateway/acxGuard.js';

const pool = {} as AuthDbPool;
const identity = { claimContext: {} } as AuthenticatedContext;
const fenceId = '00000000-0000-4000-8000-000000000043';

function simulateTransactions(events: string[], finishing: boolean = true): void {
  transaction.mockImplementation(async (_pool, _claims, run) => {
    const result = await run({
      query: async (sql: string, args?: unknown[]) => {
        if (sql.includes('rpc_begin_media_maintenance_fence')) {
          events.push('insert');
          return { rows: [{ fence: fenceId }] };
        }
        expect(sql).toContain('rpc_finish_media_maintenance_fence');
        expect(args).toEqual([fenceId]);
        events.push('clear');
        return { rows: [{ finished: finishing }] };
      },
    });
    events.push('commit');
    return result;
  });
}

describe('Orkestrasi aplikasi untuk lindung persisten rekonsiliasi media', () => {
  beforeEach(() => {
    transaction.mockReset();
  });

  it('menunggu commit lindung, menyelesaikan efek, lalu melepaskan lindung dalam transaksi kedua', async () => {
    const events: string[] = [];
    simulateTransactions(events);
    await expect(withDurableMediaMaintenanceFence(pool, identity, async (fence, verifyBudget) => {
      expect(fence).toBe(fenceId);
      expect(events).toEqual(['insert', 'commit']);
      verifyBudget();
      events.push('work-complete');
      return { complete: true };
    })).resolves.toEqual({ complete: true });
    expect(events).toEqual(['insert', 'commit', 'work-complete', 'clear', 'commit']);
  });

  it('mempertahankan lindung ketika pekerja terputus atau hasil kerja gagal diketahui', async () => {
    const events: string[] = [];
    simulateTransactions(events);
    await expect(withDurableMediaMaintenanceFence(pool, identity, async () => {
      events.push('work-interrupted');
      throw new Error('interrupted');
    })).rejects.toThrow('interrupted');
    expect(events).toEqual(['insert', 'commit', 'work-interrupted']);
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('menolak efek berkas bila pembukaan transaksi tidak terkonfirmasi', async () => {
    transaction.mockRejectedValueOnce(new Error('commit tidak terkonfirmasi'));
    const effects = vi.fn();
    await expect(withDurableMediaMaintenanceFence(pool, identity, effects)).rejects.toThrow('commit tidak terkonfirmasi');
    expect(effects).not.toHaveBeenCalled();
  });

  it('membatalkan keberhasilan respons jika penyelesaian lindung ditolak', async () => {
    simulateTransactions([], false);
    await expect(withDurableMediaMaintenanceFence(pool, identity, async () => ({ complete: true })))
      .rejects.toMatchObject({ code: 'EXAM_CONTINUITY_BLOCKED' });
  });
});
