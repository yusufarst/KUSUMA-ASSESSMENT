import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedContext } from '../src/auth/service.js';
import type { AuthDbPool } from '../src/auth/types.js';
import { APPROVED_MIGRATION_MANIFEST } from '../src/db/migrationManifest.js';

const transaction = vi.hoisted(() => vi.fn());
vi.mock('../src/auth/internalAuthDb.js', () => ({ withVerifiedSessionDbContext: transaction }));

import {
  withDurableMediaMaintenanceFence,
  withRecoveredMediaMaintenanceFence,
} from '../src/gateway/acxGuard.js';

const pool = {} as AuthDbPool;
const identity = { claimContext: {} } as AuthenticatedContext;
const fenceId = '00000000-0000-4000-8000-000000000043';
const rotatedFenceId = '00000000-0000-4000-8000-000000000044';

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

  it('mempertahankan prefix42, langkah 43 imutabel, dan mendaftarkan langkah 44 pemulihan penanda', () => {
    expect(APPROVED_MIGRATION_MANIFEST.length).toBeGreaterThanOrEqual(44);
    const prefix42 = APPROVED_MIGRATION_MANIFEST.slice(0, 42)
      .map((item) => [item.seqNo, item.migrationName, item.sourceCategory, item.sha256, item.byteSize].join('|'))
      .join('\n') + '\n';
    expect(crypto.createHash('sha256').update(prefix42).digest('hex')).toBe(
      'ecfc1f800f065379f94892ce2a58bc50b74d08a1ce69fc69880ca73e606e7795'
    );
    const step43 = APPROVED_MIGRATION_MANIFEST[42]!;
    const step44 = APPROVED_MIGRATION_MANIFEST[43]!;
    expect(step43.migrationName).toBe('0023_sl9_exam_maintenance_coordination.sql');
    expect(step43.sha256).toBe('7325538da66a6939fd6e358f7baba81dfc32823d64702ca426184a38377263f0');
    expect(step44.migrationName).toBe('0024_sl9_media_maintenance_fence_recovery.sql');
    const repoRoot = path.resolve(import.meta.dirname, '../../..');
    const bytes44 = fs.readFileSync(path.join(repoRoot, step44.relativePath));
    expect(bytes44.length).toBe(step44.byteSize);
    expect(crypto.createHash('sha256').update(bytes44).digest('hex')).toBe(step44.sha256);
  });

  it('memutar ID penanda saat pemulihan lalu melepaskan penanda baru setelah efek selesai', async () => {
    const events: string[] = [];
    transaction.mockImplementation(async (_pool, _claims, run) => {
      const res = await run({
        query: async (sql: string, args?: unknown[]) => {
          if (sql.includes('rpc_recover_media_maintenance_fence')) {
            events.push('recover');
            expect(args).toEqual([fenceId, 'Operator sah memulihkan pekerja mati', true]);
            return {
              rows: [{
                recovery: {
                  recovered: true,
                  already_clear: false,
                  mode: 'REVOKED_SESSION_TAKEOVER',
                  previous_fence_id: fenceId,
                  active_fence_id: rotatedFenceId,
                },
              }],
            };
          }
          expect(sql).toContain('rpc_finish_media_maintenance_fence');
          expect(args).toEqual([rotatedFenceId]);
          events.push('finish');
          return { rows: [{ finished: true }] };
        },
      });
      events.push('commit');
      return res;
    });

    await expect(
      withRecoveredMediaMaintenanceFence(
        pool,
        identity,
        { expectedFenceId: fenceId, reason: 'Operator sah memulihkan pekerja mati', allowTakeover: true },
        async (rec, verifyBudget) => {
          expect(rec.alreadyClear).toBe(false);
          expect(rec.mode).toBe('REVOKED_SESSION_TAKEOVER');
          expect(rec.activeFenceId).toBe(rotatedFenceId);
          verifyBudget();
          events.push('reconcile');
          return { recovered: true };
        }
      )
    ).resolves.toEqual({ recovered: true });
    expect(events).toEqual(['recover', 'commit', 'reconcile', 'finish', 'commit']);
  });

  it('tidak memanggil rpc_finish jika penanda sudah bersih (already_clear)', async () => {
    transaction.mockImplementation(async (_pool, _claims, run) =>
      run({
        query: async (sql: string) => {
          expect(sql).toContain('rpc_recover_media_maintenance_fence');
          return { rows: [{ recovery: { recovered: false, already_clear: true } }] };
        },
      })
    );
    await expect(
      withRecoveredMediaMaintenanceFence(
        pool,
        identity,
        { expectedFenceId: fenceId, reason: 'Pemeriksaan idempoten ulang', allowTakeover: false },
        async (rec) => {
          expect(rec.alreadyClear).toBe(true);
          return { alreadyClear: true };
        }
      )
    ).resolves.toEqual({ alreadyClear: true });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it('mempertahankan penanda terotasi bila callback pemulihan gagal di tengah jalan', async () => {
    transaction.mockImplementation(async (_pool, _claims, run) =>
      run({
        query: async () => ({
          rows: [{
            recovery: {
              recovered: true,
              already_clear: false,
              mode: 'SAME_SESSION_RESUME',
              previous_fence_id: fenceId,
              active_fence_id: rotatedFenceId,
            },
          }],
        }),
      })
    );
    await expect(
      withRecoveredMediaMaintenanceFence(
        pool,
        identity,
        { expectedFenceId: fenceId, reason: 'Lanjut sesi sama yang terputus', allowTakeover: false },
        async () => {
          throw new Error('disk_io_interrupted');
        }
      )
    ).rejects.toThrow('disk_io_interrupted');
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
