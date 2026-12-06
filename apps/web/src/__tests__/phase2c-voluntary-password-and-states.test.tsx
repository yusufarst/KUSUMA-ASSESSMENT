import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminActivationPanel } from '@/components/admin/AdminActivationPanel';
import { CredentialStateBadge } from '@/components/admin/AdminSharedHelpers';
import { SESSION_STORAGE_KEY } from '@/features/auth/AuthContext';
import type { AuthSession, UserRole } from '@/types/domain';

function makeUnsignedJwt(expEpochSeconds: number): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const payload = btoa(JSON.stringify({ sub: 'uid-test', exp: expEpochSeconds }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${header}.${payload}.sig`;
}

function makeSession(role: UserRole, overrides: Partial<AuthSession> = {}): AuthSession {
  const futureExp = Math.floor((Date.now() + 3_600_000) / 1000);
  return {
    mode: 'INSFORGE_LIVE',
    userId: `uid-${role.toLowerCase()}-old`,
    role,
    linkedEntityId: role === 'ADMIN' ? 'admin' : role === 'SISWA' ? '2026-X-1' : '1',
    displayName: `Pengguna ${role}`,
    kelas: role === 'SISWA' ? 'X/A' : null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: makeUnsignedJwt(futureExp),
    refreshToken: 'refresh-initial',
    accessTokenExpiresAt: futureExp * 1000,
    emailMasked: true,
    isSyntheticPreview: false,
    isTeacher: role === 'GURU' || role === 'PENGAWAS',
    isProctor: role === 'GURU' || role === 'PENGAWAS',
    assignedMapel: [],
    ...overrides,
  };
}

function renderAt(route: string) {
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

describe('Phase 2C — Voluntary Password Management & Account-State Consistency', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exposes Ubah Kata Sandi in account menu for SISWA outside exam workspace, keeps session on wrong current password, and updates session+userId on voluntary change without requiring Mlati/Guru prefix', async () => {
    const sess = makeSession('SISWA');
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sess));
    const rotatedJwt = makeUnsignedJwt(Math.floor((Date.now() + 7_200_000) / 1000));

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('rpc_get_my_auth_context')) {
          return new Response(
            JSON.stringify({
              user_id: sess.userId,
              has_role: true,
              role: 'SISWA',
              linked_entity_id: '2026-X-1',
              display_name: 'Pengguna SISWA',
              must_change_password: false,
              credential_state: 'ACTIVE',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/functions/auth-resolve-login')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            action?: string;
            current_password?: string;
            new_password?: string;
          };
          if (body.action === 'change_own_password') {
            if (body.current_password === 'SalahSandi9') {
              return new Response(
                JSON.stringify({
                  error: 'INVALID_CURRENT_PASSWORD',
                  message: 'Kata sandi saat ini tidak sesuai.',
                }),
                { status: 401 }
              );
            }
            return new Response(
              JSON.stringify({
                password_changed: true,
                accessToken: rotatedJwt,
                refreshToken: 'refresh-rotated-new',
                user: { id: 'uid-siswa-rotated-new', email_masked: true },
              }),
              { status: 200 }
            );
          }
        }
        return new Response('[]', { status: 200 });
      })
    );

    renderAt('/siswa');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Akun Pengguna SISWA/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Akun Pengguna SISWA/i }));
    fireEvent.click(screen.getByRole('button', { name: /Ubah Kata Sandi/i }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/tanpa harus diawali Mlati atau Guru/i)).toBeInTheDocument();

    // 1. Mismatch confirmation rejected locally
    fireEvent.change(within(dialog).getByLabelText(/^Kata Sandi Saat Ini/i), {
      target: { value: 'Mlati1234' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Kata Sandi Baru/i), {
      target: { value: 'mandiri2026' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Konfirmasi Kata Sandi Baru/i), {
      target: { value: 'beda2026' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Simpan Kata Sandi Baru/i }));
    expect(within(dialog).getByText(/Konfirmasi kata sandi baru tidak cocok/i)).toBeInTheDocument();

    // 2. Wrong current password returns 401 INVALID_CURRENT_PASSWORD — MUST NOT log user out!
    fireEvent.change(within(dialog).getByLabelText(/^Kata Sandi Saat Ini/i), {
      target: { value: 'SalahSandi9' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Konfirmasi Kata Sandi Baru/i), {
      target: { value: 'mandiri2026' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Simpan Kata Sandi Baru/i }));

    await waitFor(() => {
      expect(within(dialog).getByText(/Kata sandi saat ini tidak sesuai/i)).toBeInTheDocument();
    });
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).not.toBeNull();

    // 3. Valid voluntary password change (no Mlati/Guru prefix required) succeeds & rotates userId + tokens
    fireEvent.change(within(dialog).getByLabelText(/^Kata Sandi Saat Ini/i), {
      target: { value: 'Mlati1234' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /Simpan Kata Sandi Baru/i }));

    await waitFor(() => {
      expect(within(dialog).getByText(/Kata sandi Anda berhasil diperbarui/i)).toBeInTheDocument();
    });

    const persisted = JSON.parse(window.localStorage.getItem(SESSION_STORAGE_KEY) || '{}') as AuthSession;
    expect(persisted.accessToken).toBe(rotatedJwt);
    expect(persisted.refreshToken).toBe('refresh-rotated-new');
    expect(persisted.userId).toBe('uid-siswa-rotated-new');
    expect(persisted.mustChangePassword).toBe(false);
  });

  it('shows Akses Nonaktif instead of misleading PIN Siap (Ubah Awal) for deactivated accounts and excludes them from AdminActivationPanel pending filter', async () => {
    const { rerender } = render(
      <CredentialStateBadge state="PIN_PRINTED" hasLinkedAuth={true} accountStatus="NONAKTIF" />
    );
    expect(screen.getByText('Akses Nonaktif')).toBeInTheDocument();
    expect(screen.queryByText(/Ubah Awal/i)).not.toBeInTheDocument();

    rerender(<CredentialStateBadge state="ACTIVE" hasLinkedAuth={true} accountStatus="AKTIF" />);
    expect(screen.getByText('Akun Aktif')).toBeInTheDocument();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('students?')) {
          return new Response(
            JSON.stringify([
              {
                id: 's1',
                auth_user_id: 'auth-s1',
                id_siswa: '2026-X-1',
                nis: '7801',
                nama: 'Siswa Aktif',
                kelas: 'X/A',
                username: '7801',
                status: 'AKTIF',
                credential_state: 'ACTIVE',
                initial_pin_printed_at: null,
                created_at: '2026-11-25T00:00:00Z',
                updated_at: '2026-11-25T00:00:00Z',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('proctors?')) {
          return new Response(
            JSON.stringify([
              {
                id: 'p1',
                auth_user_id: 'auth-p1',
                id_pengawas: '1',
                nama: 'Guru Aktif',
                username: 'Pengawas1',
                status: 'AKTIF',
                credential_state: 'ACTIVE',
                initial_pin_printed_at: null,
                is_teacher: true,
                is_proctor: true,
                assigned_mapel: [],
                staff_nip: null,
                identity_status: 'VERIFIED',
                created_at: '2026-11-25T00:00:00Z',
                updated_at: '2026-11-25T00:00:00Z',
              },
              {
                id: 'p2',
                auth_user_id: 'auth-demo',
                id_pengawas: 'GR-DEMO-01',
                nama: 'Guru Demo Nonaktif',
                username: 'guru.demo',
                status: 'NONAKTIF',
                credential_state: 'PIN_PRINTED',
                initial_pin_printed_at: null,
                is_teacher: true,
                is_proctor: true,
                assigned_mapel: [],
                staff_nip: null,
                identity_status: 'VERIFIED',
                created_at: '2026-11-25T00:00:00Z',
                updated_at: '2026-11-25T00:00:00Z',
              },
            ]),
            { status: 200 }
          );
        }
        if (url.includes('user_roles?')) {
          return new Response(
            JSON.stringify([
              {
                user_id: 'uid-admin',
                role: 'ADMIN',
                linked_entity_id: 'admin',
                active: true,
                must_change_password: false,
                created_at: '2026-11-25T00:00:00Z',
                updated_at: '2026-11-25T00:00:00Z',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('[]', { status: 200 });
      })
    );

    render(<AdminActivationPanel accessToken="jwt-admin" currentUserId="uid-admin" />);

    await waitFor(() => {
      expect(
        screen.getByText(/Tidak ada akun aktif yang memerlukan aktivasi awal/i)
      ).toBeInTheDocument();
    });
    expect(screen.queryByText('Guru Demo Nonaktif')).not.toBeInTheDocument();
  });
});
