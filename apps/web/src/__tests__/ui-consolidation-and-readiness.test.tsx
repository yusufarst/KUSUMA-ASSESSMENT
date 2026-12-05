import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { ActionMenu } from '@/components/patterns/ActionMenu';
import { DataSourceModeBadge } from '@/components/patterns/DataSourceModeBadge';
import { ResponsiveToolbar } from '@/components/patterns/ResponsiveToolbar';
import { AccessibleTabs } from '@/components/ui/tabs';
import type { AdminReadinessSummary } from '@/lib/adminApi';
import { computeAdminPrepReadiness } from '@/lib/adminReadiness';
import { queryInsforgeRecords } from '@/lib/insforge';
import type { AuthSession } from '@/types/domain';

function seedSession(role: AuthSession['role'] = 'ADMIN') {
  const session: AuthSession = {
    mode: 'INSFORGE_LIVE',
    userId: 'uid-admin-test',
    role,
    linkedEntityId: 'ADM-TEST-01',
    displayName: 'Admin Simulasi',
    kelas: null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: 'jwt-test-token',
    emailMasked: true,
    isSyntheticPreview: false,
    isTeacher: false,
    isProctor: false,
    assignedMapel: [],
  };
  window.sessionStorage.setItem('mas-v4-auth-session-v1', JSON.stringify(session));
}

function renderAt(path: string) {
  window.history.pushState({}, '', path);
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[path]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

describe('UI Consolidation, Guided Readiness, Responsive Primitives & Expiry Handling', () => {
  afterEach(() => {
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('computes accurate guided readiness without false 100% when only accounts & rooms exist', () => {
    const partial: AdminReadinessSummary = {
      activePackagesCount: 0,
      activeQuestionsCount: 0,
      activeRoomsCount: 4,
      totalRoomCapacity: 144,
      activeSessionsCount: 0,
      readyActiveSessionsCount: 0,
      draftSessionsCount: 0,
      activeParticipantsCount: 0,
      activeProctorAssignmentsCount: 0,
      activeStudentsCount: 427,
      totalStudentsCount: 427,
      activeProctorsCount: 13,
      activeTeachersCount: 1,
      activeStaffCount: 13,
      activeAdminsCount: 3,
      pendingActivationCount: 27,
    };

    const readiness = computeAdminPrepReadiness(partial);
    expect(readiness.isFullyReady).toBe(false);
    expect(readiness.completedCount).toBe(2); // Akun + Ruang
    expect(readiness.completionPct).toBe(33);
    // SL6 F10: without the authoritative server report the label also says it is not server-verified.
    expect(readiness.statusLabel).toBe('2/6 Langkah Siap · Belum Terverifikasi Server');
    expect(readiness.nextStep?.id).toBe('packages');
    expect(readiness.nextStep?.to).toBe('/admin/paket-soal');
  });

  it('warns when placed participants exceed total active room seat capacity', () => {
    const overbooked: AdminReadinessSummary = {
      activePackagesCount: 2,
      activeQuestionsCount: 40,
      activeRoomsCount: 2,
      totalRoomCapacity: 60,
      activeSessionsCount: 1,
      readyActiveSessionsCount: 1,
      draftSessionsCount: 0,
      activeParticipantsCount: 85,
      activeProctorAssignmentsCount: 2,
      activeStudentsCount: 100,
      totalStudentsCount: 100,
      activeProctorsCount: 4,
      activeTeachersCount: 2,
      activeStaffCount: 4,
      activeAdminsCount: 1,
      pendingActivationCount: 0,
    };

    const readiness = computeAdminPrepReadiness(overbooked);
    expect(readiness.isFullyReady).toBe(false);
    expect(readiness.capacityWarning).toMatch(/85.*60/);
  });

  it('renders responsive Admin sidebar hierarchy and clean Beranda dashboard without duplicated tables', async () => {
    seedSession('ADMIN');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-admin-test',
              has_role: true,
              role: 'ADMIN',
              linked_entity_id: 'ADM-TEST-01',
              display_name: 'Admin Simulasi',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('[]', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Range': '*/0' },
        });
      })
    );

    renderAt('/admin/beranda');

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Beranda & Persiapan Ujian' })).toBeInTheDocument();
    });

    const nav = screen.getByRole('navigation', { name: 'Navigasi utama peran' });
    expect(nav.querySelectorAll('a, button').length).toBeGreaterThanOrEqual(7);
    expect(screen.getByRole('link', { name: /^Beranda$/i })).toHaveAttribute('aria-current', 'page');
    // The guided-readiness links are rendered by the lazily loaded Beranda page after its data settles.
    expect(await screen.findByRole('link', { name: /^Ruang Ujian$/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Sesi & Jadwal$/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Peserta Ujian$/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Penugasan Pengawas$/i })).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('supports keyboard navigation on AccessibleTabs, ResponsiveToolbar, and ActionMenu', () => {
    const onTab = vi.fn();
    const onFirst = vi.fn();
    const onEdit = vi.fn();
    render(
      <div>
        <AccessibleTabs
          ariaLabel="Tab Uji"
          activeTab="a"
          onTabChange={onTab}
          options={[
            { id: 'a', label: 'Tab A' },
            { id: 'b', label: 'Tab B' },
          ]}
        />
        <ResponsiveToolbar
          ariaLabel="Toolbar Uji"
          primaryAction={<button type="button" onClick={onFirst}>Utama</button>}
          secondaryActions={<button type="button">Sekunder</button>}
        />
        <ActionMenu
          triggerLabel="Menu Uji"
          items={[
            { id: 'edit', label: 'Ubah Item', onSelect: onEdit },
            { id: 'del', label: 'Hapus Item', onSelect: () => undefined, tone: 'danger' },
          ]}
        />
      </div>
    );

    const tabA = screen.getByRole('tab', { name: 'Tab A' });
    tabA.focus();
    fireEvent.keyDown(tabA, { key: 'ArrowRight' });
    expect(onTab).toHaveBeenCalledWith('b');

    const menuTrigger = screen.getByRole('button', { name: 'Menu Uji' });
    expect(menuTrigger).not.toHaveAttribute('aria-haspopup', 'menu');
    fireEvent.click(menuTrigger);
    expect(menuTrigger).toHaveAttribute('aria-expanded', 'true');
    const editBtn = screen.getByRole('button', { name: 'Ubah Item' });
    fireEvent.click(editBtn);
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(menuTrigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('displays accurate sync, offline, and expired badges and triggers immediate logout on HTTP 401', async () => {
    const { rerender } = render(<DataSourceModeBadge label="Tersinkron" state="live" />);
    expect(screen.getByText('Tersinkron')).toBeInTheDocument();
    rerender(<DataSourceModeBadge label="Tersinkron" state="syncing" />);
    expect(screen.getByText('Menyinkronkan...')).toBeInTheDocument();
    rerender(<DataSourceModeBadge label="Tersinkron" state="offline" />);
    expect(screen.getByText('Terputus')).toBeInTheDocument();
    rerender(<DataSourceModeBadge label="Tersinkron" state="expired" />);
    expect(screen.getByText('Sesi Berakhir')).toBeInTheDocument();

    seedSession('ADMIN');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: 'uid-admin-test',
              has_role: true,
              role: 'ADMIN',
              must_change_password: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ message: 'JWT expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    renderAt('/admin/hasil');

    await waitFor(() => {
      expect(window.sessionStorage.getItem('mas-v4-auth-session-v1')).toBeNull();
    });

    await expect(queryInsforgeRecords('rooms?select=ruang_id', 'expired-jwt')).rejects.toThrow();
  });
});
