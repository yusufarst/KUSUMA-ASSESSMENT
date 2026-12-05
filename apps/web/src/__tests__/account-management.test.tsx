import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import { AdminAccountsPanel } from '@/components/admin/AdminAccountsPanel';

describe('MAS V4 Account Management & Login UX Safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows non-misleading staff login placeholder and never hints literal "atau admin"', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/api/auth/public-config')) {
          return new Response(
            JSON.stringify({ disableSignup: true, passwordMinLength: 8, requireNumber: true }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      })
    );

    const user = userEvent.setup();
    render(
      <AppProviders>
        <MemoryRouter initialEntries={['/login']}>
          <AppRoutes />
        </MemoryRouter>
      </AppProviders>
    );

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Staf Sekolah/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: /Staf Sekolah/i }));
    const identInput = screen.getByLabelText(/Nama Pengguna atau Kode Staf/i) as HTMLInputElement;
    expect(identInput.placeholder).toMatch(/kode staf/i);
    expect(identInput.placeholder).not.toMatch(/atau admin/i);
  });

  it('lists administrators, blocks duplicate IDs, provisions new admin with mandatory first password change, and protects self reset', async () => {
    const fetchCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const adminsState = [
      {
        user_id: 'uid-admin-1',
        role: 'ADMIN',
        linked_entity_id: 'ADM-STAGING-01',
        active: true,
        must_change_password: false,
        created_at: '2026-11-18T10:00:00Z',
        updated_at: '2026-11-18T10:00:00Z',
      },
      {
        user_id: 'uid-admin-2',
        role: 'ADMIN',
        linked_entity_id: 'ADM-MLATI-02',
        active: true,
        must_change_password: true,
        created_at: '2026-11-20T10:00:00Z',
        updated_at: '2026-11-20T10:00:00Z',
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        let parsedBody: Record<string, unknown> | undefined;
        if (typeof init?.body === 'string') {
          try {
            parsedBody = JSON.parse(init.body) as Record<string, unknown>;
          } catch {
            parsedBody = undefined;
          }
        }
        fetchCalls.push({ url, body: parsedBody });

        if (url.includes('/api/database/records/user_roles?role=eq.ADMIN')) {
          return new Response(JSON.stringify(adminsState), { status: 200 });
        }
        if (url.includes('/api/database/records/students?') || url.includes('/api/database/records/proctors?')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.endsWith('/functions/auth-resolve-login') && parsedBody?.action === 'admin_provision') {
          adminsState.push({
            user_id: 'uid-admin-3',
            role: 'ADMIN',
            linked_entity_id: String(parsedBody.entity_id),
            active: true,
            must_change_password: true,
            created_at: '2026-11-23T15:00:00Z',
            updated_at: '2026-11-23T15:00:00Z',
          });
          return new Response(
            JSON.stringify({
              provisioned: true,
              role: 'ADMIN',
              linked_entity_id: parsedBody.entity_id,
              username: parsedBody.username,
              must_change_password: true,
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      })
    );

    const user = userEvent.setup();
    render(<AdminAccountsPanel accessToken="admin-jwt-test" currentUserId="uid-admin-1" />);

    await waitFor(() => {
      expect(screen.getByText('ADM-STAGING-01')).toBeInTheDocument();
      expect(screen.getByText('ADM-MLATI-02')).toBeInTheDocument();
    });

    // Self admin cannot be reset via table action; secondary admin has active Reset Sandi button
    const selfBtn = screen.getByRole('button', { name: /Akun Aktif/i });
    expect(selfBtn).toBeDisabled();
    const otherResetBtn = screen.getByRole('button', { name: /Reset Sandi/i });
    expect(otherResetBtn).not.toBeDisabled();

    // Open Add Administrator modal and test duplicate rejection first
    await user.click(screen.getByRole('button', { name: /Tambah Administrator/i }));
    await user.type(screen.getByLabelText(/ID Administrator/i), 'adm-staging-01');
    await user.type(screen.getByLabelText(/Nama Lengkap/i), 'Admin Duplikat');
    await user.type(screen.getByLabelText(/Username Masuk/i), 'adm-dup');
    await user.click(screen.getByLabelText(/Saya memastikan akun Administrator ini diberikan/i));
    await user.click(screen.getByRole('button', { name: /Daftarkan Administrator/i }));

    await waitFor(() => {
      expect(screen.getByText(/sudah terdaftar/i)).toBeInTheDocument();
    });
    expect(fetchCalls.some((c) => c.body?.action === 'admin_provision')).toBe(false);

    // Fix ID to a new unique administrator ID and submit
    const idInput = screen.getByLabelText(/ID Administrator/i);
    await user.clear(idInput);
    await user.type(idInput, 'ADM-MLATI-03');
    const userInput = screen.getByLabelText(/Username Masuk/i);
    await user.clear(userInput);
    await user.type(userInput, 'adm-mlati-03');
    await user.click(screen.getByRole('button', { name: /Daftarkan Administrator/i }));

    await waitFor(() => {
      expect(screen.getByText(/Kredensial Sementara/i)).toBeInTheDocument();
      expect(screen.getAllByText(/ADM-MLATI-03/).length).toBeGreaterThanOrEqual(1);
    });

    const provCall = fetchCalls.find((c) => c.body?.action === 'admin_provision');
    expect(provCall?.body?.role).toBe('ADMIN');
    expect(provCall?.body?.must_change_password).toBe(true);
  });
});
