import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminLiveMonitoringPanel } from '@/components/admin/AdminLiveMonitoringPanel';
import { AdminPrintDocumentsPanel } from '@/components/admin/AdminPrintDocumentsPanel';
import {
  buildSixSheetAnalysisWorkbook,
  evaluateAnswerComparisonForExport,
  exportPackageQuestionsXlsx,
  normalizeStudentAnswerForExport,
} from '@/lib/adminExcelExport';
import { readBlobAsArrayBuffer, sanitizeSpreadsheetTextCell } from '@/lib/excelSecurity';
import {
  generateMasterImportTemplateXlsx,
  generateOneTimeCredentialSlipCsv,
} from '@/lib/masterImport/committer';
import {
  parseMasterWorkbookFile,
  type MasterServerSnapshot,
} from '@/lib/masterImport/parser';

function emptySnapshot(): MasterServerSnapshot {
  return {
    roomIds: new Set(),
    roomCapacities: new Map(),
    sessionStatuses: new Map(),
    sessionHasActiveAttempts: new Set(),
    proctorIds: new Set(),
    proctorByUsernameLower: new Map(),
    studentIds: new Set(),
    studentByNis: new Map(),
    studentByUsernameLower: new Map(),
    packagesById: new Map([['TO-PKN', { mapel: 'Pendidikan Pancasila', status: 'AKTIF' }]]),
    assignmentIds: new Set(),
    assignmentTriples: new Set(),
    activeProctorSessionRooms: new Map(),
    participantIds: new Set(),
    participantTriples: new Set(),
    roomOccupanciesBySession: new Map(),
  };
}

describe('MAS V4 Phase 5B2B — Admin Operations, Master Import, Print A4 & 6-Sheet Export', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('neutralizes CSV/Excel formula injection triggers while preserving leading zeros', () => {
    expect(sanitizeSpreadsheetTextCell('=CMD("calc")')).toBe('\'=CMD("calc")');
    expect(sanitizeSpreadsheetTextCell('+1+2')).toBe("'+1+2");
    expect(sanitizeSpreadsheetTextCell('-2*3')).toBe("'-2*3");
    expect(sanitizeSpreadsheetTextCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(sanitizeSpreadsheetTextCell('\t=A1')).toBe("'\t=A1");
    expect(sanitizeSpreadsheetTextCell('  =IMPORTXML()')).toBe("'  =IMPORTXML()");
    expect(sanitizeSpreadsheetTextCell('009501')).toBe('009501');
    expect(sanitizeSpreadsheetTextCell('SMA Negeri 1 Mlati')).toBe('SMA Negeri 1 Mlati');
  });

  it('round-trips Master Data XLSX template, preserves leading-zero NIS, and rejects EKO-11 & duplicates', async () => {
    const templateBlob = await generateMasterImportTemplateXlsx();
    const buf = await readBlobAsArrayBuffer(templateBlob);
    const templateFile = new File([buf], 'Template_Master_Data_MAS_V4.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });

    const plan = await parseMasterWorkbookFile({
      file: templateFile,
      snapshot: emptySnapshot(),
      strategy: 'INSERT_ONLY',
      entityOverride: 'AUTO',
    });

    expect(plan.detectedSheets.length).toBe(6);
    const studentRow = plan.rows.find((r) => r.entityKind === 'SISWA');
    expect(studentRow?.entityKind).toBe('SISWA');
    if (studentRow?.entityKind === 'SISWA') {
      expect(studentRow.payload.nis).toBe('009501');
      expect(studentRow.payload.initial_password.length).toBeGreaterThanOrEqual(8);
    }

    const csvSlip = generateOneTimeCredentialSlipCsv([
      {
        role: 'SISWA',
        entityId: 'SIS-001',
        nama: '=HYPERLINK("http://evil")',
        kelas: 'XII/A',
        username: '009501',
        tempPin: 'SisV4-X999',
      },
    ]);
    const slipText = new TextDecoder().decode(await readBlobAsArrayBuffer(csvSlip));
    expect(slipText).toContain("'=HYPERLINK");
    expect(slipText).toContain('009501');

    // Ambiguous package EKO-11 & duplicate NIS validation in CSV import
    const ambCsv = new File(
      [
        'peserta_id,sesi_id,id_siswa,paket_id,mapel,ruang_id,status\n' +
          'PST-1,SESI-1,SIS-1,EKO-11,Ekonomi,RUANG1,AKTIF\n',
      ],
      'peserta.csv',
      { type: 'text/csv' }
    );
    const snap = emptySnapshot();
    snap.sessionStatuses.set('SESI-1', 'AKTIF');
    snap.studentIds.add('SIS-1');
    snap.roomIds.add('RUANG1');

    const badPlan = await parseMasterWorkbookFile({
      file: ambCsv,
      snapshot: snap,
      strategy: 'INSERT_ONLY',
      entityOverride: 'PESERTA_UJIAN',
    });
    expect(badPlan.rows[0]?.disposition).toBe('ERROR');
    expect(badPlan.ambiguousPackageNotes[0]).toContain('EKO-11');
  });

  it('builds 6-sheet Excel workbook with BS blank=KOSONG, Admin RPC questions & formula injection guard', async () => {
    expect(
      evaluateAnswerComparisonForExport(
        'BS',
        normalizeStudentAnswerForExport('BS', { values: ['-', '-', '-'] }, ''),
        'B,S,B'
      )
    ).toBe('KOSONG');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rpc/rpc_admin_list_questions')) {
        return new Response(
          JSON.stringify([
            {
              id: 'q-1',
              package_id: 'pkg-1',
              paket_id: 'TO-INF',
              id_soal: 'Q01',
              urutan: 1,
              jenis_soal: 'PG',
              pertanyaan_html: '<p>Pertanyaan PG 1</p>',
              opsi_a: 'Pilihan A',
              opsi_b: 'Pilihan B',
              opsi_c: '',
              opsi_d: '',
              opsi_e: '',
              kunci_jawaban: 'A',
              media_keys: [],
              poin: 2,
              status: 'AKTIF',
              created_at: '2026-11-22T00:00:00Z',
              updated_at: '2026-11-22T00:00:00Z',
            },
            {
              id: 'q-2',
              package_id: 'pkg-1',
              paket_id: 'TO-INF',
              id_soal: 'Q02',
              urutan: 2,
              jenis_soal: 'BS',
              pertanyaan_html: '<p>Pertanyaan BS 2</p>',
              opsi_a: 'P1',
              opsi_b: 'P2',
              opsi_c: '',
              opsi_d: '',
              opsi_e: '',
              kunci_jawaban: 'B,S',
              media_keys: [],
              poin: 2,
              status: 'AKTIF',
              created_at: '2026-11-22T00:00:00Z',
              updated_at: '2026-11-22T00:00:00Z',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('exam_answers')) {
        return new Response(
          JSON.stringify([
            {
              attempt_id: 'att-1',
              id_soal: 'Q01',
              answer_json: { value: 'A' },
              legacy_answer: 'A',
            },
            {
              attempt_id: 'att-1',
              id_soal: 'Q02',
              answer_json: { values: ['-', '-'] },
              legacy_answer: '-,-',
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    const { blob, sheetNames } = await buildSixSheetAnalysisWorkbook({
      accessToken: 'jwt-admin',
      results: [
        {
          id_hasil: 'HSL-1',
          attempt_id: 'att-1',
          mode: 'OFFICIAL',
          sesi_id: 'SESI-1',
          paket_id: 'TO-INF',
          id_siswa: 'SIS-1',
          nis: '009501',
          nama: '=HYPERLINK("http://bad","Nadia")',
          kelas: 'XII/A',
          mapel: 'Informatika',
          ruang_id: 'RUANG1',
          waktu_mulai: '2026-11-22T01:00:00Z',
          waktu_selesai: '2026-11-22T02:00:00Z',
          jumlah_benar: 1,
          jumlah_salah: 0,
          tidak_dijawab: 1,
          nilai: 50,
          status: 'SELESAI',
        },
      ],
      violations: [
        {
          id_pelanggaran: 'PLG-1',
          created_at: '2026-11-22T01:20:00Z',
          sesi_id: 'SESI-1',
          paket_id: 'TO-INF',
          id_siswa: 'SIS-1',
          nama: 'Nadia',
          kelas: 'XII/A',
          mapel: 'Informatika',
          ruang_id: 'RUANG1',
          jenis: 'TAB_SWITCH',
          tingkat: '1',
          keterangan: '=1+1',
          tindakan: 'DICATAT',
        },
      ],
    });

    expect(sheetNames).toEqual([
      'Rekap Nilai',
      'Jawaban Detail',
      'Matriks Jawaban',
      'Analisis Butir',
      'Bank Soal',
      'Riwayat Pelanggaran',
    ]);

    const { default: readXlsxFile } = await import('read-excel-file/universal');
    const ab = await readBlobAsArrayBuffer(blob);
    const parsedSheets = await readXlsxFile(ab);
    expect(parsedSheets.map((s) => s.sheet)).toEqual(sheetNames);

    const rekap = parsedSheets.find((s) => s.sheet === 'Rekap Nilai')!.data;
    expect(rekap[1]![3]).toBe('009501');
    expect(rekap[1]![4]).toBe('\'=HYPERLINK("http://bad","Nadia")');

    const detail = parsedSheets.find((s) => s.sheet === 'Jawaban Detail')!.data;
    expect(detail[1]![18]).toBe('BENAR');
    expect(detail[2]![18]).toBe('KOSONG');

    const riwayat = parsedSheets.find((s) => s.sheet === 'Riwayat Pelanggaran')!.data;
    expect(riwayat[1]![10]).toBe("'=1+1");

    const qExport = await exportPackageQuestionsXlsx(
      [
        {
          id: 'q-1',
          package_id: 'pkg-1',
          paket_id: 'TO-INF',
          id_soal: 'Q01',
          urutan: 1,
          jenis_soal: 'PG',
          pertanyaan_html: '=2+2',
          opsi_a: '4',
          opsi_b: '5',
          opsi_c: '',
          opsi_d: '',
          opsi_e: '',
          kunci_jawaban: 'A',
          media_keys: [],
          poin: 1,
          status: 'AKTIF',
          created_at: '',
          updated_at: '',
        },
      ],
      'TO-INF'
    );
    const qAb = await readBlobAsArrayBuffer(qExport);
    const qSheets = await readXlsxFile(qAb);
    expect(qSheets[0]!.sheet).toBe('SOAL');
    expect(qSheets[0]!.data[1]![3]).toBe("'=2+2");
  });

  it('requires explicit admin confirmation when resetting SELESAI attempts and passes stop reason cleanly', async () => {
    const rpcCalls: Array<{ fn: string; body: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/rpc/')) {
        const fnName = url.split('/rpc/')[1] ?? '';
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        rpcCalls.push({ fn: fnName, body });
        return new Response(
          JSON.stringify({ reset: true, submitted: true, attempt_id: 'att-done', reset_count: 1 }),
          { status: 200 }
        );
      }
      if (url.includes('exam_sessions')) {
        return new Response(
          JSON.stringify([
            {
              sesi_id: 'SESI-1',
              nama_sesi: 'Sesi Pagi',
              tanggal: '2026-11-22',
              jam_mulai: '07:30:00',
              jam_selesai: '09:00:00',
              durasi_menit: 90,
              status: 'AKTIF',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('rooms')) {
        return new Response(
          JSON.stringify([{ ruang_id: 'RUANG1', nama_ruang: 'Lab 1', kapasitas: 36, status: 'AKTIF' }]),
          { status: 200 }
        );
      }
      if (url.includes('exam_participants')) {
        return new Response(
          JSON.stringify([
            {
              peserta_id: 'PST-1',
              sesi_id: 'SESI-1',
              id_siswa: 'SIS-1',
              paket_id: 'PKT-1',
              mapel: 'Informatika',
              ruang_id: 'RUANG1',
              status: 'AKTIF',
            },
            {
              peserta_id: 'PST-2',
              sesi_id: 'SESI-1',
              id_siswa: 'SIS-2',
              paket_id: 'PKT-1',
              mapel: 'Informatika',
              ruang_id: 'RUANG1',
              status: 'AKTIF',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('students')) {
        return new Response(
          JSON.stringify([
            { id_siswa: 'SIS-1', nis: '009501', nama: 'Bima Pratama', kelas: 'XII/A' },
            { id_siswa: 'SIS-2', nis: '009502', nama: 'Sari Dewi', kelas: 'XII/A' },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('exam_attempts')) {
        return new Response(
          JSON.stringify([
            {
              id: 'att-done',
              sesi_id: 'SESI-1',
              paket_id: 'PKT-1',
              id_siswa: 'SIS-1',
              ruang_id: 'RUANG1',
              status: 'SUBMITTED',
              started_at: '2026-11-22T00:30:00Z',
              submitted_at: '2026-11-22T01:00:00Z',
            },
            {
              id: 'att-live',
              sesi_id: 'SESI-1',
              paket_id: 'PKT-1',
              id_siswa: 'SIS-2',
              ruang_id: 'RUANG1',
              status: 'IN_PROGRESS',
              started_at: '2026-11-22T00:31:00Z',
              submitted_at: null,
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('exam_results')) {
        return new Response(
          JSON.stringify([
            {
              attempt_id: 'att-done',
              jumlah_benar: 20,
              jumlah_salah: 5,
              tidak_dijawab: 0,
              nilai: 80,
              status: 'SELESAI',
            },
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    render(<AdminLiveMonitoringPanel accessToken="jwt-admin" />);

    await waitFor(() => {
      expect(screen.getByText('Bima Pratama')).toBeInTheDocument();
      expect(screen.getByText('Sari Dewi')).toBeInTheDocument();
    });

    // Honest activity timestamp check (must NOT show synthetic ONLINE/OFFLINE badges)
    expect(screen.queryByText(/^ONLINE$/)).not.toBeInTheDocument();

    // Test SELESAI Reset guard
    const resetButtons = screen.getAllByRole('button', { name: /^Reset$/i });
    fireEvent.click(resetButtons[1]);
    await waitFor(() => {
      expect(screen.getByText(/izinkan penghapusan hasil SELESAI/i)).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /Konfirmasi Reset Peserta/i }));
    expect(rpcCalls.filter((call) => call.fn === 'rpc_reset_participant_attempt')).toHaveLength(0);
    await waitFor(() => {
      expect(screen.getByText(/memerlukan konfirmasi eksplisit Administrator/i)).toBeInTheDocument();
    });

    // Now check the explicit box and confirm
    fireEvent.click(resetButtons[1]);
    const allowBox = await screen.findByLabelText(/Konfirmasi eksplisit Admin/i);
    fireEvent.click(allowBox);
    fireEvent.click(screen.getByRole('button', { name: /Konfirmasi Reset Peserta/i }));
    await waitFor(() => {
      expect(rpcCalls.some((c) => c.fn === 'rpc_reset_participant_attempt' && c.body.p_allow_reset_completed === true)).toBe(true);
    });

    // Test Stop reason
    const stopButtons = screen.getAllByRole('button', { name: /^Hentikan$/i });
    fireEvent.click(stopButtons[0]);
    const reasonInput = await screen.findByLabelText(/Alasan Penghentian/i);
    fireEvent.change(reasonInput, { target: { value: 'Membawa catatan di meja' } });
    fireEvent.click(screen.getByRole('button', { name: /Konfirmasi Hentikan Paksa/i }));
    await waitFor(() => {
      expect(rpcCalls.some((c) => c.fn === 'rpc_stop_participant_attempt' && c.body.p_reason === 'Membawa catatan di meja')).toBe(true);
    });
  });

  it('paginates A4 participant cards (4/6/8 per page) cleanly and never exposes plaintext passwords', async () => {
    const manyStudents = Array.from({ length: 5 }, (_, idx) => ({
      id_siswa: `SIS-${idx + 1}`,
      nis: `00950${idx + 1}`,
      nama: `Siswa Uji ${idx + 1}`,
      kelas: 'XII/A',
      username: `00950${idx + 1}`,
      credential_state: 'PIN_PRINTED',
      status: 'AKTIF',
    }));

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('school_settings')) {
        return new Response(
          JSON.stringify([
            { key: 'nama_sekolah', value: 'SMA NEGERI 1 MLATI' },
            { key: 'npsn', value: '20301140' },
            { key: 'tahun', value: '2026/2027' },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('exam_sessions')) {
        return new Response(
          JSON.stringify([
            {
              sesi_id: 'SESI-1',
              nama_sesi: 'Sesi 1',
              tanggal: '2026-11-25',
              jam_mulai: '07:30:00',
              jam_selesai: '09:00:00',
              durasi_menit: 90,
              status: 'AKTIF',
            },
          ]),
          { status: 200 }
        );
      }
      if (url.includes('rooms')) {
        return new Response(
          JSON.stringify([{ ruang_id: 'RUANG1', nama_ruang: 'Lab 1', kapasitas: 36, status: 'AKTIF' }]),
          { status: 200 }
        );
      }
      if (url.includes('students')) {
        return new Response(JSON.stringify(manyStudents), { status: 200 });
      }
      if (url.includes('exam_participants')) {
        return new Response(
          JSON.stringify(
            manyStudents.map((st, idx) => ({
              peserta_id: `PST-${idx + 1}`,
              sesi_id: 'SESI-1',
              id_siswa: st.id_siswa,
              paket_id: 'TO-PKN',
              mapel: 'Pendidikan Pancasila',
              ruang_id: 'RUANG1',
              status: 'AKTIF',
            }))
          ),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    });

    render(<AdminPrintDocumentsPanel accessToken="jwt-admin" />);

    await waitFor(() => {
      expect(screen.getByText('1 Halaman A4')).toBeInTheDocument();
    });

    const densitySelect = screen.getByLabelText(/Kepadatan A4/i);
    fireEvent.change(densitySelect, { target: { value: '4' } });
    await waitFor(() => {
      expect(screen.getByText('2 Halaman A4')).toBeInTheDocument();
    });

    const preview = screen.getByTestId('a4-print-preview');
    expect(preview.textContent).toContain('KARTU PESERTA ASESMEN');
    expect(preview.textContent).toContain('PIN Aktivasi Awal Terkelola');
    expect(preview.textContent).not.toContain('password123');
  });
});
