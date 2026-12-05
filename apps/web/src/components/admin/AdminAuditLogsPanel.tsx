import React, { useCallback, useEffect, useId, useState } from 'react';
import { Download, History, ShieldAlert } from 'lucide-react';
import { AdminFeedbackBanner, LiveRefreshButton } from '@/components/admin/AdminSharedHelpers';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { ResponsiveToolbar } from '@/components/patterns/ResponsiveToolbar';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input, Label, Select } from '@/components/ui/input';
import { AccessibleTabs } from '@/components/ui/tabs';
import { useSessionFilterState } from '@/hooks/useSessionFilterState';
import {
  extractAdminErrorInfo,
  listAdminAuditLogsRpc,
  type AuditLogCategory,
  type UnifiedAuditLogItem,
} from '@/lib/adminApi';
import { sanitizeSpreadsheetTextCell, triggerBlobDownload } from '@/lib/excelSecurity';

interface AdminAuditLogsPanelProps {
  accessToken: string;
}

const MAX_EXPORT_ROWS = 2000;

function formatDateTimeId(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

function escapeCsvCell(raw: unknown): string {
  const safe = sanitizeSpreadsheetTextCell(raw);
  return `"${safe.replace(/"/g, '""')}"`;
}

const CATEGORY_LABEL: Record<string, string> = {
  activity: 'Aktivitas',
  violation: 'Pelanggaran',
  session: 'Sesi & Auth',
  operational: 'Operasional',
};

export const AdminAuditLogsPanel: React.FC<AdminAuditLogsPanelProps> = ({ accessToken }) => {
  const [items, setItems] = useState<UnifiedAuditLogItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursorAt, setNextCursorAt] = useState<string | null>(null);
  const [nextCursorId, setNextCursorId] = useState<string | null>(null);
  const [policyNotice, setPolicyNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  const [filters, updateFilters] = useSessionFilterState(
    'admin-audit-logs',
    {
      category: 'all',
      role: 'ALL',
      search: '',
      fromDate: '',
      toDate: '',
    },
    {
      category: (v) =>
        v === 'all' || v === 'activity' || v === 'violation' || v === 'session' || v === 'operational',
      role: (v) => v === 'ALL' || v === 'ADMIN' || v === 'GURU' || v === 'PENGAWAS' || v === 'SISWA',
    }
  );
  const category = filters.category as AuditLogCategory;
  const roleFilter = filters.role;
  const search = filters.search;
  const fromDate = filters.fromDate;
  const toDate = filters.toDate;

  const baseId = useId();

  const buildQueryParams = useCallback(
    (cursorAt?: string | null, cursorId?: string | null, limit = 100) => ({
      category,
      role: roleFilter,
      search,
      from: fromDate ? new Date(`${fromDate}T00:00:00+07:00`).toISOString() : null,
      to: toDate ? new Date(`${toDate}T23:59:59+07:00`).toISOString() : null,
      cursorAt: cursorAt ?? null,
      cursorId: cursorId ?? null,
      limit,
    }),
    [category, fromDate, roleFilter, search, toDate]
  );

  const loadLogs = useCallback(async () => {
    setLoading(true);
    setFeedbackError(null);
    try {
      const res = await listAdminAuditLogsRpc(accessToken, buildQueryParams(null, null, 100));
      setItems(res.items);
      setHasMore(res.has_more);
      setNextCursorAt(res.next_cursor_at);
      setNextCursorId(res.next_cursor_id);
      setPolicyNotice(res.shared_admin_attribution_policy);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoading(false);
    }
  }, [accessToken, buildQueryParams]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const handleLoadMore = async () => {
    if (!hasMore || !nextCursorAt || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await listAdminAuditLogsRpc(accessToken, buildQueryParams(nextCursorAt, nextCursorId, 100));
      setItems((prev) => {
        const seen = new Set(prev.map((x) => `${x.category}:${x.id}`));
        const appended = res.items.filter((x) => !seen.has(`${x.category}:${x.id}`));
        return [...prev, ...appended];
      });
      setHasMore(res.has_more);
      setNextCursorAt(res.next_cursor_at);
      setNextCursorId(res.next_cursor_id);
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleExportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    setFeedbackError(null);
    try {
      const collected: UnifiedAuditLogItem[] = [];
      let cAt: string | null = null;
      let cId: string | null = null;
      while (collected.length < MAX_EXPORT_ROWS) {
        const pageSize = Math.min(200, MAX_EXPORT_ROWS - collected.length);
        const res = await listAdminAuditLogsRpc(accessToken, buildQueryParams(cAt, cId, pageSize));
        if (res.items.length === 0) break;
        collected.push(...res.items);
        if (!res.has_more || !res.next_cursor_at) break;
        cAt = res.next_cursor_at;
        cId = res.next_cursor_id;
      }

      const header = [
        'Waktu_WIB',
        'Kategori',
        'Aksi',
        'Peran_Aktor',
        'Aktor',
        'Sesi_Ujian',
        'Ruang',
        'Ringkasan',
        'Alamat_IP',
        'Catatan_Akun_Admin_Bersama',
      ].join(',');

      const lines = collected.map((row) =>
        [
          escapeCsvCell(formatDateTimeId(row.created_at)),
          escapeCsvCell(CATEGORY_LABEL[row.category] ?? row.category),
          escapeCsvCell(row.action_name),
          escapeCsvCell(row.actor_role),
          escapeCsvCell(row.actor_label),
          escapeCsvCell(row.sesi_id ?? ''),
          escapeCsvCell(row.ruang_id ?? ''),
          escapeCsvCell(row.summary),
          escapeCsvCell(row.ip_address ?? ''),
          escapeCsvCell(row.shared_admin_notice ? 'Akun & Sesi Admin (Bukan Individu)' : ''),
        ].join(',')
      );

      const csv = `\uFEFF${[header, ...lines].join('\r\n')}`;
      const stamp = new Date().toISOString().slice(0, 10);
      triggerBlobDownload(
        new Blob([csv], { type: 'text/csv;charset=utf-8;' }),
        `mlatigrade-audit-log-${stamp}.csv`
      );
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-4">
      <AdminFeedbackBanner
        successMessage={null}
        errorInfo={feedbackError}
        onDismiss={() => setFeedbackError(null)}
      />

      <Alert variant="info" title="Transparansi Identitas Log Administrator">
        Log aktivitas mengidentifikasi akun, ID sesi, perangkat, dan alamat IP yang menjalankan tindakan. Bila akun bersama (misalnya <code>admin</code>) digunakan oleh lebih dari satu petugas, log mencatat nama akun dan sesinya ({policyNotice ?? 'SHARED_ADMIN_ACCOUNT_RECORDS_ACCOUNT_AND_SESSION_ONLY'}) — bukan identitas individu secara terpisah kecuali setiap petugas memakai akun Admin pribadi.
      </Alert>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <div>
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Log Audit Terpadu &amp; Eksplorasi ({items.length})
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-[var(--fg-muted)]">
              Riwayat aktivitas sistem, pelanggaran ujian, autentikasi/sesi, dan aksi operasional Admin.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={exporting}
              disabled={loading || items.length === 0}
              onClick={() => void handleExportCsv()}
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Ekspor CSV (Maks. 2.000)</span>
            </Button>
            <LiveRefreshButton loading={loading} onClick={() => void loadLogs()} />
          </div>
        </div>

        <ResponsiveToolbar
          ariaLabel="Alat pencarian catatan audit"
          search={{
            id: `${baseId}-search`,
            label: 'Cari Aktivitas, Aktor, atau Keterangan',
            value: search,
            onChange: (v) => updateFilters({ search: v }),
            placeholder: 'Cari aktivitas, nama, NIS, atau keterangan...',
          }}
          secondaryActions={
            <AccessibleTabs
              ariaLabel="Kategori log audit"
              activeTab={category}
              onTabChange={(id) => updateFilters({ category: id })}
              options={[
                { id: 'all', label: 'Semua' },
                { id: 'activity', label: 'Aktivitas' },
                { id: 'violation', label: 'Pelanggaran' },
                { id: 'session', label: 'Sesi' },
                { id: 'operational', label: 'Operasional' },
              ]}
            />
          }
        />

        <div className="grid grid-cols-1 gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/40 px-4 py-3 text-xs sm:grid-cols-3 sm:px-5">
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-role`}>Peran Aktor</Label>
            <Select
              id={`${baseId}-role`}
              value={roleFilter}
              onChange={(e) => updateFilters({ role: e.target.value })}
            >
              <option value="ALL">Semua Peran</option>
              <option value="ADMIN">ADMIN</option>
              <option value="GURU">GURU</option>
              <option value="PENGAWAS">PENGAWAS</option>
              <option value="SISWA">SISWA</option>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-from`}>Dari Tanggal (WIB)</Label>
            <Input
              id={`${baseId}-from`}
              type="date"
              value={fromDate}
              onChange={(e) => updateFilters({ fromDate: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${baseId}-to`}>Sampai Tanggal (WIB)</Label>
            <Input
              id={`${baseId}-to`}
              type="date"
              value={toDate}
              onChange={(e) => updateFilters({ toDate: e.target.value })}
            />
          </div>
        </div>

        {items.length === 0 ? (
          <div className="p-4">
            <GuidedEmptyState
              title="Belum ada catatan audit sesuai filter"
              explanation="Sesuaikan kategori, rentang tanggal, peran, atau kata kunci lalu muat ulang."
              actionLabel="Reset Filter"
              onAction={() =>
                updateFilters({
                  category: 'all',
                  role: 'ALL',
                  search: '',
                  fromDate: '',
                  toDate: '',
                })
              }
            />
          </div>
        ) : (
          <>
            <ResponsiveDataTable
              caption="Daftar catatan audit terpadu KUSUMA ASSESSMENT"
              rows={items}
              getRowKey={(r) => `${r.category}:${r.id}`}
              enableSorting
              enableColumnControls
              enableDensityToggle
              tableId="admin-audit-logs"
              columns={[
                {
                  key: 'time',
                  header: 'Waktu (WIB)',
                  essential: true,
                  sortValue: (r) => r.created_at,
                  render: (r) => (
                    <span className="whitespace-nowrap text-xs tabular-nums text-[var(--fg-secondary)]">
                      {formatDateTimeId(r.created_at)}
                    </span>
                  ),
                },
                {
                  key: 'category',
                  header: 'Kategori',
                  sortValue: (r) => r.category,
                  render: (r) => (
                    <Badge variant={r.category === 'violation' ? 'warning' : 'info'}>
                      {CATEGORY_LABEL[r.category] ?? r.category}
                    </Badge>
                  ),
                },
                {
                  key: 'action',
                  header: 'Tindakan',
                  isRowHeader: true,
                  essential: true,
                  sortValue: (r) => r.action_name,
                  render: (r) => (
                    <div className="flex items-center gap-1.5 text-xs">
                      {r.category === 'violation' && (
                        <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--status-warning)]" aria-hidden="true" />
                      )}
                      <span className="font-semibold text-[var(--fg-primary)]">{r.action_name}</span>
                    </div>
                  ),
                },
                {
                  key: 'actor',
                  header: 'Aktor & Peran',
                  sortValue: (r) => r.actor_label,
                  render: (r) => (
                    <div className="space-y-0.5 text-xs">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="font-medium text-[var(--fg-primary)]">{r.actor_label}</span>
                        <Badge variant="neutral">{r.actor_role}</Badge>
                        {r.shared_admin_notice && <Badge variant="warning">Akun Bersama/Sesi</Badge>}
                      </div>
                      {r.ip_address && (
                        <p className="font-mono text-[10px] text-[var(--fg-muted)]">IP {r.ip_address}</p>
                      )}
                    </div>
                  ),
                },
                {
                  key: 'summary',
                  header: 'Ringkasan',
                  render: (r) => (
                    <div className="space-y-0.5 text-xs text-[var(--fg-secondary)]">
                      <p>{r.summary || '—'}</p>
                      {(r.sesi_id || r.ruang_id) && (
                        <p className="font-mono text-[10px] text-[var(--fg-muted)]">
                          {[r.sesi_id, r.ruang_id, r.kelas].filter(Boolean).join(' · ')}
                        </p>
                      )}
                    </div>
                  ),
                },
              ]}
            />
            {hasMore && (
              <div className="flex justify-center border-t border-[var(--border-subtle)] p-3">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={loadingMore}
                  onClick={() => void handleLoadMore()}
                >
                  Muat Lebih Banyak Log
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
};
