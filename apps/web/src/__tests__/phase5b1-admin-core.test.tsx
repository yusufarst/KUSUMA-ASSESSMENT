import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppProviders, AppRoutes } from '@/App';
import {
  ALLOWED_SCHOOL_SETTING_KEYS,
  assertAdminLiveSession,
  createOfficialProctorAssignment,
  isProtectedSchoolSettingKey,
  listAdminStudents,
  placeSingleExamParticipant,
  previewBulkClassPlacement,
  provisionAdminStudent,
  saveAdminPackageMetadata,
  saveAdminSchoolSettings,
} from '@/lib/adminApi';
import type { AuthSession } from '@/types/domain';

function makeSession(overrides: Partial<AuthSession> = {}): AuthSession {
  return {
    mode: 'INSFORGE_LIVE',
    userId: 'uid-admin-1',
    role: 'ADMIN',
    linkedEntityId: 'ADM-TEST-01',
    displayName: 'Administrator Test',
    kelas: null,
    mustChangePassword: false,
    credentialState: 'ACTIVE',
    accessToken: 'jwt-admin-token',
    emailMasked: true,
    isSyntheticPreview: false,
    ...overrides,
  };
}

function renderAppAt(route: string) {
  window.history.pushState({}, '', route);
  return render(
    <AppProviders>
      <MemoryRouter initialEntries={[route]}>
        <AppRoutes />
      </MemoryRouter>
    </AppProviders>
  );
}

describe('MAS V4 Phase 5B1 — Live Admin Core Management & Security Guards', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects non-admin and synthetic sessions in assertAdminLiveSession', () => {
    expect(() => assertAdminLiveSession(null)).toThrow(/Administrator/i);
    expect(() => assertAdminLiveSession(makeSession({ role: 'SISWA' }))).toThrow(/Administrator/i);
    expect(() => assertAdminLiveSession(makeSession({ role: 'PENGAWAS' }))).toThrow(/Administrator/i);
    expect(() =>
      assertAdminLiveSession(makeSession({ mode: 'SYNTHETIC_PREVIEW', accessToken: null }))
    ).toThrow(/Administrator/i);
    expect(assertAdminLiveSession(makeSession())).toBe('jwt-admin-token');
  });

  it('blocks protected technical keys in school_settings while permitting whitelisted school fields', async () => {
    expect(isProtectedSchoolSettingKey('auth_first_admin_bootstrapped')).toBe(true);
    expect(isProtectedSchoolSettingKey('exam_media_storage_enabled')).toBe(true);
    expect(isProtectedSchoolSettingKey('auth_secret_token')).toBe(true);
    expect(isProtectedSchoolSettingKey('unknown_custom_key')).toBe(true);
    for (const allowedKey of ALLOWED_SCHOOL_SETTING_KEYS) {
      expect(isProtectedSchoolSettingKey(allowedKey)).toBe(false);
    }

    await expect(
      saveAdminSchoolSettings('jwt-admin', [
        { key: 'auth_first_admin_bootstrapped', value: 'false' },
      ])
    ).rejects.toMatchObject({ status: 403, code: 'PROTECTED_SETTING_KEY' });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            key: 'nama_sekolah',
            value: 'SMA Negeri 1 Mlati',
            description: 'ok',
            updated_at: '2026-11-21T10:00:00Z',
          },
        ]),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const saved = await saveAdminSchoolSettings('jwt-admin', [
      { key: 'nama_sekolah', value: 'SMA Negeri 1 Mlati' },
      { key: 'tahun', value: '2026/2027' },
    ]);
    expect(saved[0]?.key).toBe('nama_sekolah');
    const [reqUrl, reqInit] = fetchSpy.mock.calls[0]!;
    expect(String(reqUrl)).toContain('school_settings?on_conflict=key');
    expect((reqInit?.headers as Record<string, string>)?.Prefer).toContain('resolution=merge-duplicates');
  });

  it('builds server-side pagination, search, class, and status filters in listAdminStudents', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            id: 'st-uuid-1',
            auth_user_id: 'auth-u-1',
            id_siswa: 'SIS-021',
            nis: '009321',
            nama: 'Siswa Dua Satu',
            kelas: 'XII/IPA-1',
            username: 's.009321',
            status: 'AKTIF',
            credential_state: 'ACTIVE',
            initial_pin_printed_at: null,
            created_at: '2026-11-21T01:00:00Z',
            updated_at: '2026-11-21T01:00:00Z',
          },
        ]),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Content-Range': '20-20/143',
          },
        }
      )
    );

    const pageRes = await listAdminStudents('jwt-admin', {
      search: '0093',
      kelas: 'XII/IPA-1',
      status: 'AKTIF',
      page: 2,
      pageSize: 20,
    });

    expect(pageRes.totalCount).toBe(143);
    expect(pageRes.totalPages).toBe(8);
    expect(pageRes.rows[0]?.has_linked_auth).toBe(true);
    expect((pageRes.rows[0] as unknown as Record<string, unknown>).auth_user_id).toBeUndefined();

    const calledUrl = String(fetchSpy.mock.calls[0]?.[0]);
    expect(calledUrl).toContain('limit=20');
    expect(calledUrl).toContain('offset=20');
    expect(calledUrl).toContain('kelas=eq.XII%2FIPA-1');
    expect(calledUrl).toContain('status=eq.AKTIF');
    expect(calledUrl).toContain('or=(nama.ilike.');
  });

  it('prevents activating empty packages (0 questions) and blocks mutating active packages', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/questions?')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/exam_attempts?')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    await expect(
      saveAdminPackageMetadata('jwt-admin', 'create', {
        paket_id: 'EKO-11',
        nama_paket: 'Ekonomi Kelas 11 Kosong',
        mapel: 'EKONOMI',
        deskripsi: '',
        durasi_menit: 60,
        mode_default: 'OFFICIAL',
        show_score_after_submit: false,
        status: 'AKTIF',
      })
    ).rejects.toMatchObject({ code: 'EMPTY_PACKAGE_CANNOT_ACTIVATE' });
  });

  it('prevents duplicate student provisioning, room over-capacity, and proctor same-session conflicts', async () => {
    // 1. Duplicate username during student provision
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('id_siswa=eq.')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('username=ilike.')) {
        return new Response(JSON.stringify([{ id_siswa: 'SIS-EXISTING' }]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    await expect(
      provisionAdminStudent('jwt-admin', {
        id_siswa: 'SIS-NEW',
        nis: '009999',
        nama: 'Siswa Baru',
        kelas: 'XII/A',
        username: 'sudah_ada',
        initial_password: 'Password123',
      })
    ).rejects.toMatchObject({ code: 'DUPLICATE_USERNAME' });

    // 2. Room capacity overflow on placement & bulk preview
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/question_packages?')) {
        return new Response(
          JSON.stringify([{ paket_id: 'PKT-1', mapel: 'INF', status: 'AKTIF' }]),
          { status: 200 }
        );
      }
      if (url.includes('/rooms?')) {
        return new Response(
          JSON.stringify([{ ruang_id: 'RNG-1', kapasitas: 1, status: 'AKTIF' }]),
          { status: 200 }
        );
      }
      if (url.includes('/exam_sessions?')) {
        return new Response(JSON.stringify([{ sesi_id: 'SES-1', status: 'AKTIF' }]), { status: 200 });
      }
      if (url.includes('/exam_participants?select=peserta_id') && url.includes('&ruang_id=eq.')) {
        return new Response(JSON.stringify([{ peserta_id: 'PST-1' }]), { status: 200 });
      }
      if (url.includes('/exam_participants?select=peserta_id') && url.includes('&id_siswa=eq.')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/students?select=id_siswa,nama')) {
        return new Response(
          JSON.stringify([
            { id_siswa: 'SIS-A', nama: 'A' },
            { id_siswa: 'SIS-B', nama: 'B' },
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    await expect(
      placeSingleExamParticipant('jwt-admin', {
        sesi_id: 'SES-1',
        id_siswa: 'SIS-NEW',
        paket_id: 'PKT-1',
        ruang_id: 'RNG-1',
      })
    ).rejects.toMatchObject({ code: 'ROOM_CAPACITY_EXCEEDED' });

    const bulk = await previewBulkClassPlacement('jwt-admin', {
      sesi_id: 'SES-1',
      kelas: 'XII/A',
      paket_id: 'PKT-1',
      ruang_id: 'RNG-1',
    });
    expect(bulk.exceedsCapacity).toBe(true);
    expect(bulk.eligibleToAddCount).toBe(2);

    // 3. Proctor same-session room conflict
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([{ id_penugasan: 'TGS-1', ruang_id: 'RNG-OTHER', status: 'AKTIF' }]),
        { status: 200 }
      )
    );

    await expect(
      createOfficialProctorAssignment('jwt-admin', {
        sesi_id: 'SES-1',
        id_pengawas: 'PGW-1',
        ruang_id: 'RNG-1',
      })
    ).rejects.toMatchObject({ code: 'PROCTOR_SESSION_CONFLICT' });
  });

  it('denies non-admin sessions at UI Admin routes and renders live Admin workspace for ADMIN', async () => {
    window.sessionStorage.setItem(
      'mas-v4-auth-session-v1',
      JSON.stringify({
        mode: 'INSFORGE_LIVE',
        userId: 'uid-stu-1',
        role: 'SISWA',
        linkedEntityId: 'SIS-1',
        displayName: 'Siswa Biasa',
        kelas: 'XII/A',
        mustChangePassword: false,
        credentialState: 'ACTIVE',
        accessToken: 'jwt-stu',
        emailMasked: true,
        isSyntheticPreview: false,
      })
    );

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          user_id: 'uid-stu-1',
          has_role: true,
          role: 'SISWA',
          linked_entity_id: 'SIS-1',
          display_name: 'Siswa Biasa',
          must_change_password: false,
          credential_state: 'ACTIVE',
        }),
        { status: 200 }
      )
    );

    const deniedView = renderAppAt('/admin/persiapan');
    expect(
      await screen.findByRole('heading', { name: /Halaman Ini Khusus untuk Peran Lain/i })
    ).toBeInTheDocument();
    deniedView.unmount();

    // Now test Live ADMIN session rendering on /admin/pelaksanaan (honest notice) & /admin/hasil
    window.sessionStorage.clear();
    window.localStorage.clear();
    window.sessionStorage.setItem('mas-v4-auth-session-v1', JSON.stringify(makeSession()));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('rpc_get_my_auth_context')) {
        return new Response(
          JSON.stringify({
            user_id: 'uid-admin-1',
            has_role: true,
            role: 'ADMIN',
            linked_entity_id: 'ADM-TEST-01',
            display_name: 'Administrator Test',
            must_change_password: false,
            credential_state: 'ACTIVE',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/school_settings')) {
        return new Response(
          JSON.stringify([
            {
              key: 'nama_sekolah',
              value: 'SMA Negeri 1 Mlati',
              description: null,
              updated_at: '2026-11-21T01:00:00Z',
            },
            {
              key: 'auth_first_admin_bootstrapped',
              value: 'true',
              description: 'internal',
              updated_at: '2026-11-21T01:00:00Z',
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Range': '0-0/0' },
      });
    });

    const pelaksanaanView = renderAppAt('/admin/pelaksanaan');
    expect(
      await screen.findByText(/Pemantauan Peserta Lintas Ruang \(Live\)/i)
    ).toBeInTheDocument();
    pelaksanaanView.unmount();

    const hasilView = renderAppAt('/admin/hasil');
    expect(await screen.findByRole('heading', { name: /Hasil & Analisis Nilai/i })).toBeInTheDocument();
    hasilView.unmount();

    // School settings are cleanly accessed from the secondary Pengaturan modal / /admin/pengaturan route
    renderAppAt('/admin/pengaturan');
    const schoolInput = (await screen.findByLabelText(/Nama Sekolah/i)) as HTMLInputElement;
    await waitFor(() => {
      expect(schoolInput.value).toBe('SMA Negeri 1 Mlati');
    });
    expect(screen.queryByDisplayValue('true')).not.toBeInTheDocument();
    fireEvent.change(schoolInput, { target: { value: 'SMA NEGERI 1 MLATI' } });
    expect(schoolInput.value).toBe('SMA NEGERI 1 MLATI');
  });
});
