import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SeatingLayoutGrid } from '@/components/proctor/SeatingLayoutGrid';
import { DeviceReadinessPanel } from '@/components/student/DeviceReadinessPanel';
import { UnlockAuthorizationCard } from '@/components/unlock/UnlockAuthorizationCard';
import { UnlockQrScanner } from '@/components/unlock/UnlockQrScanner';
import type { AdminQuestionRecord } from '@/lib/adminApi';
import { describeRoomEvents, summarizeRoomEvents } from '@/lib/sl6/beritaAcaraEvents';
import { evaluateDeviceReadiness, summarizeReadiness, type ReadinessEnv } from '@/lib/sl6/deviceReadiness';
import { findDuplicateQuestions, normalizeQuestionText, planPackageDuplicate, questionHasMedia, suggestDuplicatePackageId } from '@/lib/sl6/packageTools';
import { loadQuestionDraft, questionDraftKey, samePayload, saveQuestionDraft, stripUnsavedMedia, type QuestionDraftPayload } from '@/lib/sl6/questionDraftStore';
import { groupTicket, normalizeTransferTicket } from '@/lib/sl6/recoveryApi';
import { detectScheduleConflicts, sessionsOverlap } from '@/lib/sl6/scheduleConflicts';
import { normalizeUnlockQrPayload, unlockSecondsLeft, type ExamUnlockIssueResponse } from '@/lib/sl6/unlockApi';

const HEX = 'ABCDEF0123456789ABCDEF0123456789';

describe('SL6 F01 unlock credential helpers', () => {
  it('accepts only the strict PII-free unlock payload', () => {
    expect(normalizeUnlockQrPayload(` mgu1.123456.${HEX.toLowerCase()} `)).toBe(`MGU1.123456.${HEX}`);
    expect(normalizeUnlockQrPayload(`MGU1.12345.${HEX}`)).toBeNull();
    expect(normalizeUnlockQrPayload('https://contoh.invalid/?code=123456')).toBeNull();
    expect(normalizeUnlockQrPayload(`MGU1.123456.${HEX}.NIS-0012`)).toBeNull();
  });

  it('counts down on server time corrected by the issuance offset (client clock skew does not matter)', () => {
    // Server says now=10:00:00, expiry 10:01:30; the client clock is 5 minutes behind.
    const issuedClient = Date.parse('2026-11-30T09:55:00Z');
    expect(unlockSecondsLeft('2026-11-30T10:01:30Z', '2026-11-30T10:00:00Z', issuedClient, issuedClient)).toBe(90);
    expect(unlockSecondsLeft('2026-11-30T10:01:30Z', '2026-11-30T10:00:00Z', issuedClient, issuedClient + 60_000)).toBe(30);
    expect(unlockSecondsLeft('2026-11-30T10:01:30Z', '2026-11-30T10:00:00Z', issuedClient, issuedClient + 120_000)).toBe(0);
    expect(unlockSecondsLeft('bukan-tanggal', '2026-11-30T10:00:00Z', issuedClient)).toBe(0);
  });
});

describe('SL6 F01 staff unlock card and student scanner', () => {
  const issued: ExamUnlockIssueResponse = {
    attempt_id: 'a1',
    purpose: 'VIOLATION',
    token_code: '482913',
    qr_payload: `MGU1.482913.${HEX}`,
    expires_at: new Date(Date.now() + 90_000).toISOString(),
    ttl_seconds: 90,
    replaced_previous: true,
    credential: 'TOKEN_AND_QR_SINGLE_USE',
    violation_tokens_used: 1,
    reentry_tokens_used: 0,
    server_now: new Date().toISOString(),
  };

  it('shows the code, a locally rendered QR (no student data) and a countdown; replace/cancel call back', () => {
    const onReissue = vi.fn();
    const onCancel = vi.fn();
    render(<UnlockAuthorizationCard participantName="Siswa Sintetis" issued={issued} issuedClientMs={Date.now()} onReissue={onReissue} onCancel={onCancel} onClose={() => undefined} />);
    expect(screen.getByText('482913')).toBeInTheDocument();
    const qr = screen.getByRole('img', { name: 'QR Code buka kunci ujian sekali pakai' });
    expect(qr.getAttribute('data-qr-version')).toBe('4');
    expect(qr.getAttribute('data-qr-ec')).toBe('H');
    expect(qr.outerHTML).not.toContain('Siswa Sintetis');
    expect(screen.getByTestId('unlock-countdown').textContent).toMatch(/Sisa waktu 1:(29|30)/);
    expect(screen.getByText('Kode dan QR sebelumnya sudah tidak berlaku.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Terbitkan Ulang' }));
    fireEvent.click(screen.getByRole('button', { name: 'Batalkan Otorisasi' }));
    expect(onReissue).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('marks an expired authorization and disables cancellation', () => {
    render(
      <UnlockAuthorizationCard
        participantName="Siswa"
        issued={{ ...issued, expires_at: new Date(Date.now() - 1000).toISOString(), replaced_previous: false }}
        issuedClientMs={Date.now()}
        onReissue={() => undefined}
        onCancel={() => undefined}
        onClose={() => undefined}
      />
    );
    expect(screen.getByTestId('unlock-countdown').textContent).toContain('Kedaluwarsa');
    expect(screen.getByRole('button', { name: 'Batalkan Otorisasi' })).toBeDisabled();
  });

  it('never opens the camera by itself and falls back to the manual code without BarcodeDetector', async () => {
    const getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    render(<UnlockQrScanner onPayload={() => undefined} />);
    expect(await screen.findByTestId('unlock-qr-unsupported')).toHaveTextContent('kode 6 angka');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('with an on-device detector the camera starts only after a tap, stops after a valid read and returns the payload', async () => {
    const stop = vi.fn();
    const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    class FakeDetector {
      static getSupportedFormats = () => Promise.resolve(['qr_code']);
      detect = () => Promise.resolve([{ rawValue: `mgu1.482913.${HEX}` }]);
    }
    (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector = FakeDetector;
    Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { get: () => 4, configurable: true });
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    const onPayload = vi.fn();
    try {
      render(<UnlockQrScanner onPayload={onPayload} />);
      const btn = await screen.findByRole('button', { name: 'Pindai QR Code Pengawas' });
      expect(getUserMedia).not.toHaveBeenCalled();
      fireEvent.click(btn);
      await waitFor(() => expect(onPayload).toHaveBeenCalledWith(`MGU1.482913.${HEX}`));
      expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({ audio: false }));
      expect(stop).toHaveBeenCalled();
      expect(onPayload).toHaveBeenCalledTimes(1);
    } finally {
      delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
    }
  });
});

describe('SL6 F08 recovery ticket helpers', () => {
  it('accepts a scanned MGT1 QR or a typed ticket with spaces, and groups it for reading', () => {
    expect(normalizeTransferTicket('MGT1.AbCd_ef-1234567890xyz')).toBe('AbCd_ef-1234567890xyz');
    expect(normalizeTransferTicket('AbCd ef12 3456 7890')).toBe('AbCdef1234567890');
    expect(normalizeTransferTicket('pendek')).toBeNull();
    expect(normalizeTransferTicket('ada/garis miring1234567')).toBeNull();
    expect(groupTicket('ABCDEFGHIJ')).toBe('ABCD EFGH IJ');
  });
});

describe('SL6 F03 device readiness (advisory, honest about browser limits)', () => {
  const base: ReadinessEnv = {
    hasIndexedDb: true,
    hasCryptoSubtle: true,
    hasFetch: true,
    online: true,
    viewportWidth: 390,
    fullscreenSupported: true,
    standalone: false,
    storageProbe: async () => ({ writable: true, quotaBytes: 500 * 1024 * 1024, usageBytes: 10 * 1024 * 1024 }),
    battery: async () => ({ level: 0.8, charging: false }),
  };

  it('reports device integrity as unverifiable in a browser and everything else from local signals', async () => {
    const checks = await evaluateDeviceReadiness(base);
    expect(checks.find((c) => c.id === 'DEVICE_INTEGRITY')?.level).toBe('UNVERIFIABLE');
    expect(summarizeReadiness(checks)).toBe('READY_WITH_NOTES');
  });

  it('warns on offline, low storage and missing fullscreen; fails on low battery and old browsers; unknown battery is unverifiable', async () => {
    const warn = await evaluateDeviceReadiness({
      ...base,
      online: false,
      fullscreenSupported: false,
      storageProbe: async () => ({ writable: true, quotaBytes: 60 * 1024 * 1024, usageBytes: 20 * 1024 * 1024 }),
      battery: async () => null,
    });
    expect(warn.find((c) => c.id === 'NETWORK')?.level).toBe('WARN');
    expect(warn.find((c) => c.id === 'STORAGE')?.level).toBe('WARN');
    expect(warn.find((c) => c.id === 'FULLSCREEN')?.level).toBe('WARN');
    expect(warn.find((c) => c.id === 'BATTERY')?.level).toBe('UNVERIFIABLE');
    expect(summarizeReadiness(warn)).toBe('READY_WITH_NOTES');
    const fail = await evaluateDeviceReadiness({ ...base, hasCryptoSubtle: false, battery: async () => ({ level: 0.1, charging: false }) });
    expect(fail.find((c) => c.id === 'BROWSER')?.level).toBe('FAIL');
    expect(fail.find((c) => c.id === 'BATTERY')?.level).toBe('FAIL');
    expect(summarizeReadiness(fail)).toBe('NOT_READY');
    const throwing = await evaluateDeviceReadiness({ ...base, storageProbe: async () => { throw new Error('x'); }, battery: async () => { throw new Error('y'); } });
    expect(throwing.find((c) => c.id === 'STORAGE')?.level).toBe('WARN');
  });

  it('renders the checklist with plain Indonesian labels', async () => {
    render(<DeviceReadinessPanel env={base} />);
    expect(await screen.findByText('Perangkat siap digunakan.')).toBeInTheDocument();
    expect(screen.getByText('Pemeriksaan kesiapan dasar berhasil.')).toBeInTheDocument();
    expect(screen.queryByText(/root|VPN|keamanan perangkat/i)).not.toBeInTheDocument();
  });

  it('omits unsupported battery data and checks again on request', async () => {
    const storageProbe = vi.fn(base.storageProbe);
    render(<DeviceReadinessPanel env={{ ...base, storageProbe, battery: async () => null }} />);
    expect(await screen.findByText('Penyimpanan jawaban')).toBeInTheDocument();
    expect(screen.queryByText('Daya baterai')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Periksa Ulang' }));
    expect(await screen.findByText('Pemeriksaan kesiapan dasar berhasil.')).toBeInTheDocument();
    expect(storageProbe).toHaveBeenCalledTimes(2);
  });
});

const q = (id: string, html: string, opts: Partial<AdminQuestionRecord> = {}): AdminQuestionRecord => ({
  id: id,
  package_id: 'p',
  paket_id: 'PKT',
  id_soal: id,
  urutan: 1,
  jenis_soal: 'PG',
  pertanyaan_html: html,
  opsi_a: '1',
  opsi_b: '2',
  opsi_c: '3',
  opsi_d: '',
  opsi_e: '',
  kunci_jawaban: 'A',
  media_keys: [],
  poin: 1,
  status: 'AKTIF',
  created_at: '',
  updated_at: '',
  ...opts,
});

describe('SL6 F11 / F14 package tools', () => {
  it('duplicates text questions only; image questions are listed, inactive ones skipped', () => {
    const plan = planPackageDuplicate([
      q('Q1', '<p>Teks</p>'),
      q('Q2', '<p><img data-mas-media-key="packages/PKT/x/1.png"></p>'),
      q('Q3', '<p>Teks</p>', { media_keys: ['packages/PKT/x/2.png'] }),
      q('Q4', '<p>Nonaktif</p>', { status: 'NONAKTIF' }),
    ]);
    expect(plan.copy.map((x) => x.id_soal)).toEqual(['Q1']);
    expect(plan.skippedWithMedia.map((x) => x.id_soal)).toEqual(['Q2', 'Q3']);
    expect(plan.skippedInactive).toBe(1);
    expect(questionHasMedia(q('Q5', '<p>a</p>', { opsi_b: '<img src="x">' }))).toBe(true);
    expect(suggestDuplicatePackageId('MTK-X', ['MTK-X-SALIN', 'mtk-x-salin-2'])).toBe('MTK-X-SALIN-3');
  });

  it('finds exact and potential duplicates deterministically without false positives', () => {
    expect(normalizeQuestionText('<p>Berapa&nbsp;<b>2 + 2</b>?</p>')).toBe('berapa 2 + 2');
    const findings = findDuplicateQuestions([
      q('A', '<p>Ibu kota negara Indonesia adalah kota apa pada tahun 2024?</p>'),
      q('B', '<p>Ibu kota negara Indonesia adalah kota apa pada tahun 2024?</p>'),
      q('C', '<p>Ibu kota negara Indonesia adalah kota apa pada tahun 2024?</p>', { opsi_a: 'Jakarta' }),
      q('D', '<p>Ibu kota negara Indonesia adalah kota apa pada tahun 2024 ini?</p>'),
      q('E', '<p>Sebutkan hukum Newton yang pertama tentang kelembaman benda.</p>'),
      q('F', '<p>Ibu kota negara Indonesia adalah kota apa pada tahun 2024?</p>', { status: 'NONAKTIF' }),
    ]);
    expect(findings.find((f) => f.a === 'A' && f.b === 'B')?.kind).toBe('EXACT');
    expect(findings.find((f) => f.a === 'A' && f.b === 'C')?.kind).toBe('POTENTIAL');
    expect(findings.some((f) => (f.a === 'A' && f.b === 'D') || (f.a === 'D' && f.b === 'A'))).toBe(true);
    expect(findings.some((f) => f.a === 'E' || f.b === 'E')).toBe(false);
    expect(findings.some((f) => f.a === 'F' || f.b === 'F')).toBe(false);
    expect(findings[0]!.kind).toBe('EXACT');
  });
});

describe('SL6 F13 question drafts', () => {
  const payload: QuestionDraftPayload = {
    idSoal: 'Q1',
    urutan: '1',
    jenisSoal: 'PG',
    pertanyaanHtml: '<p>Soal <img data-mas-import-media-id="tmp1" src="blob:x"></p>',
    opsi: ['a', '<img data-mas-import-media-id="tmp2">', '', '', ''],
    kunciPg: 'A',
    kunciPgk: ['A'],
    kunciBs: ['B'],
    poin: '1',
    status: 'AKTIF',
  };

  it('binds drafts to the signed-in account and never stores unsaved image uploads', () => {
    expect(questionDraftKey(undefined, 'PKT', 'create', null)).toBeNull();
    expect(questionDraftKey('u1', 'PKT', 'create', null)).toBe('u1|PKT|baru');
    expect(questionDraftKey('u1', 'PKT', 'edit', 'uuid-9')).toBe('u1|PKT|uuid-9');
    const clean = stripUnsavedMedia(payload);
    expect(clean.pertanyaanHtml).toBe('<p>Soal </p>');
    expect(clean.opsi[1]).toBe('');
    expect(samePayload(payload, { ...payload })).toBe(true);
    expect(samePayload(payload, { ...payload, poin: '2' })).toBe(false);
  });

  it('degrades to a no-op where IndexedDB is unavailable', async () => {
    await expect(saveQuestionDraft('u1|PKT|baru', payload)).resolves.toBeUndefined();
    await expect(loadQuestionDraft('u1|PKT|baru')).resolves.toBeNull();
  });
});

describe('SL6 F16 schedule conflicts (mixed-grade physical rooms respected)', () => {
  const S = (id: string, tanggal: string, mulai: string, durasi = 90) => ({ sesi_id: id, nama_sesi: id, tanggal, jam_mulai: mulai, jam_selesai: mulai, durasi_menit: durasi });
  const sessions = [S('S1', '2026-12-01', '07:30'), S('S2', '2026-12-01', '08:30'), S('S3', '2026-12-01', '10:00'), S('S4', '2026-12-02', '07:30')];
  const rooms = [
    { ruang_id: 'R1', physical_room_id: 'PR-01' },
    { ruang_id: 'R2', physical_room_id: 'PR-01' },
    { ruang_id: 'R3', physical_room_id: 'PR-02' },
  ];

  it('computes overlap from start + duration on the same day only', () => {
    expect(sessionsOverlap(sessions[0]!, sessions[1]!)).toBe(true);
    expect(sessionsOverlap(sessions[0]!, sessions[2]!)).toBe(false);
    expect(sessionsOverlap(sessions[0]!, sessions[3]!)).toBe(false);
  });

  it('flags double-booked students, proctors across physical rooms and rooms; never the A/B groups of one physical room', () => {
    const out = detectScheduleConflicts({
      sessions,
      rooms,
      participants: [
        { sesi_id: 'S1', id_siswa: 'X1', ruang_id: 'R1' },
        { sesi_id: 'S1', id_siswa: 'X2', ruang_id: 'R2' },
        { sesi_id: 'S2', id_siswa: 'X1', ruang_id: 'R3' },
        { sesi_id: 'S3', id_siswa: 'X3', ruang_id: 'R1' },
        { sesi_id: 'S2', id_siswa: 'X4', ruang_id: 'R1' },
      ],
      assignments: [
        { sesi_id: 'S1', id_pengawas: 'P1', ruang_id: 'R1' },
        { sesi_id: 'S1', id_pengawas: 'P1', ruang_id: 'R2' },
        { sesi_id: 'S2', id_pengawas: 'P2', ruang_id: 'R3' },
        { sesi_id: 'S1', id_pengawas: 'P2', ruang_id: 'R1' },
      ],
    });
    const kinds = out.map((c) => `${c.kind}:${c.subject}`).sort();
    expect(kinds).toEqual(['PROCTOR_DOUBLE_BOOKED:P2', 'ROOM_DOUBLE_BOOKED:R1', 'STUDENT_DOUBLE_BOOKED:X1']);
  });
});

describe('SL6 F15 Berita Acara events and F02 seating', () => {
  it('separates supervised unlock records from violations', () => {
    const s = summarizeRoomEvents([{ jenis: 'TAB_SWITCH' }, { jenis: 'REDEEM_TOKEN_VIOLATION' }, { jenis: 'REDEEM_TOKEN_REENTRY' }, { jenis: 'PROCTOR_TOKEN_ATTEMPTS_EXHAUSTED' }]);
    expect(s).toEqual({ violations: 1, unlocks: 1, reentries: 1, exhaustedAttempts: 1 });
    expect(describeRoomEvents({ violations: 0, unlocks: 0, reentries: 0, exhaustedAttempts: 0 })).toBe('tidak ada');
  });

  it('numbers seats in the given order with accessible labels and adjustable columns', () => {
    const onSelect = vi.fn();
    render(
      <SeatingLayoutGrid
        seats={[
          { key: 'a', nama: 'Ani', kelas: 'X-1', groupLabel: 'R1', statusLabel: 'Sedang Mengerjakan', tone: 'info' },
          { key: 'b', nama: 'Budi', kelas: 'X-1', groupLabel: 'R1', statusLabel: 'Terblokir', tone: 'danger' },
        ]}
        onSelect={onSelect}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Kursi 2: Budi, X-1, Terblokir' }));
    expect(onSelect).toHaveBeenCalledWith('b');
    fireEvent.change(screen.getByRole('combobox', { name: 'Jumlah kolom denah' }), { target: { value: '4' } });
    expect(screen.getByRole('list', { name: 'Denah 1 baris × 4 kolom' })).toBeInTheDocument();
  });
});
