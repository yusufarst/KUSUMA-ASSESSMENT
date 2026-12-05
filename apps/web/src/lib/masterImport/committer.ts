import {
  sanitizeSpreadsheetTextCell,
  yieldToMainThread,
} from '@/lib/excelSecurity';
import {
  InsforgeApiError,
  callAuthResolveEdge,
  fetchAllInsforgeRecords,
  mutateInsforgeRecords,
} from '@/lib/insforge';
import { getMasterEntityLabel, type MasterServerSnapshot } from '@/lib/masterImport/parser';
import type {
  EphemeralProvisionReceipt,
  MasterImportCommitResult,
  MasterImportParsePlan,
  MasterImportProgress,
  StagedParticipantRow,
  StagedProctorAssignmentRow,
  StagedRoomRow,
  StagedSessionRow,
} from '@/lib/masterImport/types';

async function withRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const transient =
        err instanceof InsforgeApiError && (err.status === 0 || err.status >= 500 || err.status === 429);
      if (!transient || attempt >= retries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastErr;
}

export async function fetchMasterServerSnapshot(accessToken: string): Promise<MasterServerSnapshot> {
  const [rooms, sessions, proctors, students, packages, assignments, participants, activeAttempts] =
    await Promise.all([
      fetchAllInsforgeRecords<{ ruang_id: string; kapasitas: number }>('rooms?select=ruang_id,kapasitas&archived_at=is.null', accessToken),
      fetchAllInsforgeRecords<{ sesi_id: string; status: 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI' }>(
        'exam_sessions?select=sesi_id,status&archived_at=is.null',
        accessToken
      ),
      fetchAllInsforgeRecords<{ id_pengawas: string; username: string }>(
        'proctors?select=id_pengawas,username',
        accessToken
      ),
      fetchAllInsforgeRecords<{ id_siswa: string; nis: string | null; username: string }>(
        'students?select=id_siswa,nis,username',
        accessToken
      ),
      fetchAllInsforgeRecords<{ paket_id: string; mapel: string; status: 'AKTIF' | 'DRAFT' | 'NONAKTIF' }>(
        'question_packages?select=paket_id,mapel,status&archived_at=is.null',
        accessToken
      ),
      fetchAllInsforgeRecords<{ id_penugasan: string; sesi_id: string; id_pengawas: string; ruang_id: string; status: string }>(
        'proctor_session_assignments?select=id_penugasan,sesi_id,id_pengawas,ruang_id,status&archived_at=is.null',
        accessToken
      ),
      fetchAllInsforgeRecords<{ peserta_id: string; sesi_id: string; id_siswa: string; paket_id: string; ruang_id: string; status: string }>(
        'exam_participants?select=peserta_id,sesi_id,id_siswa,paket_id,ruang_id,status&archived_at=is.null',
        accessToken
      ),
      fetchAllInsforgeRecords<{ sesi_id: string | null; status: string }>(
        'exam_attempts?select=sesi_id,status&status=eq.IN_PROGRESS',
        accessToken
      ),
    ]);

  const studentByNis = new Map<string, string>();
  const studentByUsernameLower = new Map<string, string>();
  for (const s of students) {
    if (s.nis) studentByNis.set(s.nis, s.id_siswa);
    studentByUsernameLower.set(s.username.trim().toLowerCase(), s.id_siswa);
  }

  const proctorByUsernameLower = new Map<string, string>();
  for (const p of proctors) {
    proctorByUsernameLower.set(p.username.trim().toLowerCase(), p.id_pengawas);
  }

  const activeProctorSessionRooms = new Map<string, string>();
  const assignmentTriples = new Set<string>();
  for (const a of assignments) {
    assignmentTriples.add(`${a.sesi_id}::${a.id_pengawas}::${a.ruang_id}`);
    if (a.status === 'AKTIF') {
      activeProctorSessionRooms.set(`${a.sesi_id}::${a.id_pengawas}`, a.ruang_id);
    }
  }

  const participantTriples = new Set<string>();
  const roomOccupanciesBySession = new Map<string, number>();
  for (const ep of participants) {
    participantTriples.add(`${ep.sesi_id}::${ep.id_siswa}::${ep.paket_id}`);
    if (ep.status === 'AKTIF') {
      const occKey = `${ep.sesi_id}::${ep.ruang_id}`;
      roomOccupanciesBySession.set(occKey, (roomOccupanciesBySession.get(occKey) ?? 0) + 1);
    }
  }

  return {
    roomIds: new Set(rooms.map((r) => r.ruang_id)),
    roomCapacities: new Map(rooms.map((r) => [r.ruang_id, r.kapasitas])),
    sessionStatuses: new Map(sessions.map((s) => [s.sesi_id, s.status])),
    sessionHasActiveAttempts: new Set(activeAttempts.map((a) => a.sesi_id).filter(Boolean) as string[]),
    proctorIds: new Set(proctors.map((p) => p.id_pengawas)),
    proctorByUsernameLower,
    studentIds: new Set(students.map((s) => s.id_siswa)),
    studentByNis,
    studentByUsernameLower,
    packagesById: new Map(packages.map((pkg) => [pkg.paket_id, { mapel: pkg.mapel, status: pkg.status }])),
    assignmentIds: new Set(assignments.map((a) => a.id_penugasan)),
    assignmentTriples,
    activeProctorSessionRooms,
    participantIds: new Set(participants.map((p) => p.peserta_id)),
    participantTriples,
    roomOccupanciesBySession,
  };
}

export async function commitMasterImportPlan(args: {
  accessToken: string;
  plan: MasterImportParsePlan;
  signal?: AbortSignal;
  onProgress?: (progress: MasterImportProgress) => void;
}): Promise<MasterImportCommitResult> {
  const { accessToken, plan, signal, onProgress } = args;
  const rowsToRun = plan.rows.filter((r) => r.includeInCommit && r.disposition !== 'ERROR');
  const skippedCount = plan.rows.length - rowsToRun.length;

  let insertedCount = 0;
  let updatedCount = 0;
  let failedCount = 0;
  let batchCount = 0;
  let processed = 0;
  const errors: MasterImportCommitResult['errors'] = [];
  const provisionReceipts: EphemeralProvisionReceipt[] = [];

  const CHUNK_SIZE = 25;

  const updateProg = (entityLabel: string, message: string) => {
    onProgress?.({
      phase: 'COMMITTING',
      entityLabel,
      processed,
      total: rowsToRun.length,
      message,
    });
  };

  // 1. Rooms
  const roomRows = rowsToRun.filter((r): r is StagedRoomRow => r.entityKind === 'RUANG');
  const newRooms = roomRows.filter((r) => r.existingAction === 'NONE');
  const updateRooms = roomRows.filter((r) => r.existingAction === 'EXISTS_IN_DB');
  for (let i = 0; i < newRooms.length; i += CHUNK_SIZE) {
    await yieldToMainThread(signal);
    const slice = newRooms.slice(i, i + CHUNK_SIZE);
    batchCount += 1;
    updateProg(getMasterEntityLabel('RUANG'), `Menyimpan ${slice.length} ruang baru...`);
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          'rooms',
          'POST',
          accessToken,
          slice.map((s) => s.payload),
          { prefer: 'return=minimal' }
        )
      );
      insertedCount += slice.length;
    } catch (err) {
      const msg = err instanceof InsforgeApiError ? err.userMessage : String(err);
      for (const item of slice) {
        failedCount += 1;
        errors.push({ rowKey: item.rowKey, entityKind: item.entityKind, sourceRowNumber: item.sourceRowNumber, message: msg });
      }
    }
    processed += slice.length;
  }
  for (const item of updateRooms) {
    await yieldToMainThread(signal);
    batchCount += 1;
    updateProg(getMasterEntityLabel('RUANG'), `Memperbarui ruang ${item.payload.ruang_id}...`);
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          `rooms?ruang_id=eq.${encodeURIComponent(item.payload.ruang_id)}`,
          'PATCH',
          accessToken,
          {
            nama_ruang: item.payload.nama_ruang,
            kapasitas: item.payload.kapasitas,
            status: item.payload.status,
          },
          { prefer: 'return=minimal' }
        )
      );
      updatedCount += 1;
    } catch (err) {
      failedCount += 1;
      errors.push({
        rowKey: item.rowKey,
        entityKind: item.entityKind,
        sourceRowNumber: item.sourceRowNumber,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
    processed += 1;
  }

  // 2. Sessions
  const sessionRows = rowsToRun.filter((r): r is StagedSessionRow => r.entityKind === 'SESI_UJIAN');
  const newSessions = sessionRows.filter((r) => r.existingAction === 'NONE');
  const updateSessions = sessionRows.filter((r) => r.existingAction === 'EXISTS_IN_DB');
  for (let i = 0; i < newSessions.length; i += CHUNK_SIZE) {
    await yieldToMainThread(signal);
    const slice = newSessions.slice(i, i + CHUNK_SIZE);
    batchCount += 1;
    updateProg(getMasterEntityLabel('SESI_UJIAN'), `Menyimpan ${slice.length} sesi baru...`);
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          'exam_sessions',
          'POST',
          accessToken,
          slice.map((s) => s.payload),
          { prefer: 'return=minimal' }
        )
      );
      insertedCount += slice.length;
    } catch (err) {
      const msg = err instanceof InsforgeApiError ? err.userMessage : String(err);
      for (const item of slice) {
        failedCount += 1;
        errors.push({ rowKey: item.rowKey, entityKind: item.entityKind, sourceRowNumber: item.sourceRowNumber, message: msg });
      }
    }
    processed += slice.length;
  }
  for (const item of updateSessions) {
    await yieldToMainThread(signal);
    batchCount += 1;
    updateProg(getMasterEntityLabel('SESI_UJIAN'), `Memperbarui sesi ${item.payload.sesi_id}...`);
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          `exam_sessions?sesi_id=eq.${encodeURIComponent(item.payload.sesi_id)}`,
          'PATCH',
          accessToken,
          {
            nama_sesi: item.payload.nama_sesi,
            tanggal: item.payload.tanggal,
            jam_mulai: item.payload.jam_mulai,
            jam_selesai: item.payload.jam_selesai,
            durasi_menit: item.payload.durasi_menit,
            token: item.payload.token,
            show_score_after_submit: item.payload.show_score_after_submit,
            status: item.payload.status,
          },
          { prefer: 'return=minimal' }
        )
      );
      updatedCount += 1;
    } catch (err) {
      failedCount += 1;
      errors.push({
        rowKey: item.rowKey,
        entityKind: item.entityKind,
        sourceRowNumber: item.sourceRowNumber,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
    processed += 1;
  }

  // 3. Proctors (Provisioning via auth-resolve-login for new accounts, metadata PATCH for existing)
  const proctorRows = rowsToRun.filter((r) => r.entityKind === 'PENGAWAS');
  for (const item of proctorRows) {
    await yieldToMainThread(signal);
    batchCount += 1;
    updateProg(getMasterEntityLabel('PENGAWAS'), `Memproses pengawas ${item.payload.nama}...`);
    try {
      if (item.existingAction === 'NONE') {
        await withRetry(() =>
          callAuthResolveEdge(accessToken, {
            action: 'admin_provision',
            role: 'PENGAWAS',
            entity_id: item.payload.id_pengawas,
            nama: item.payload.nama,
            username: item.payload.username,
            initial_password: item.payload.initial_password,
            must_change_password: true,
            mark_pin_printed: true,
          })
        );
        insertedCount += 1;
        provisionReceipts.push({
          role: 'PENGAWAS',
          entityId: item.payload.id_pengawas,
          nama: item.payload.nama,
          kelas: '-',
          username: item.payload.username,
          tempPin: item.payload.initial_password,
        });
      } else {
        await withRetry(() =>
          mutateInsforgeRecords(
            `proctors?id_pengawas=eq.${encodeURIComponent(item.payload.id_pengawas)}`,
            'PATCH',
            accessToken,
            {
              nama: item.payload.nama,
              username: item.payload.username,
              status: item.payload.status,
            },
            { prefer: 'return=minimal' }
          )
        );
        updatedCount += 1;
      }
    } catch (err) {
      failedCount += 1;
      errors.push({
        rowKey: item.rowKey,
        entityKind: item.entityKind,
        sourceRowNumber: item.sourceRowNumber,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
    processed += 1;
  }

  // 4. Students (Provisioning via auth-resolve-login for new accounts, metadata PATCH preserving leading zeros)
  const studentRows = rowsToRun.filter((r) => r.entityKind === 'SISWA');
  for (const item of studentRows) {
    await yieldToMainThread(signal);
    batchCount += 1;
    updateProg(getMasterEntityLabel('SISWA'), `Memproses siswa ${item.payload.nama} (NIS ${item.payload.nis})...`);
    try {
      if (item.existingAction === 'NONE') {
        await withRetry(() =>
          callAuthResolveEdge(accessToken, {
            action: 'admin_provision',
            role: 'SISWA',
            entity_id: item.payload.id_siswa,
            nama: item.payload.nama,
            username: item.payload.username,
            kelas: item.payload.kelas,
            nis: item.payload.nis || null,
            initial_password: item.payload.initial_password,
            must_change_password: true,
            mark_pin_printed: true,
          })
        );
        if (item.payload.status === 'NONAKTIF') {
          await mutateInsforgeRecords(
            `students?id_siswa=eq.${encodeURIComponent(item.payload.id_siswa)}`,
            'PATCH',
            accessToken,
            { status: 'NONAKTIF' },
            { prefer: 'return=minimal' }
          );
        }
        insertedCount += 1;
        provisionReceipts.push({
          role: 'SISWA',
          entityId: item.payload.id_siswa,
          nama: item.payload.nama,
          kelas: item.payload.kelas,
          username: item.payload.username,
          tempPin: item.payload.initial_password,
        });
      } else {
        await withRetry(() =>
          mutateInsforgeRecords(
            `students?id_siswa=eq.${encodeURIComponent(item.payload.id_siswa)}`,
            'PATCH',
            accessToken,
            {
              nis: item.payload.nis || null,
              nama: item.payload.nama,
              kelas: item.payload.kelas,
              username: item.payload.username,
              status: item.payload.status,
            },
            { prefer: 'return=minimal' }
          )
        );
        updatedCount += 1;
      }
    } catch (err) {
      failedCount += 1;
      errors.push({
        rowKey: item.rowKey,
        entityKind: item.entityKind,
        sourceRowNumber: item.sourceRowNumber,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
    processed += 1;
  }

  // 5. Proctor Assignments
  const assignmentRows = rowsToRun.filter(
    (r): r is StagedProctorAssignmentRow => r.entityKind === 'PENUGASAN_PENGAWAS'
  );
  const newAssignments = assignmentRows.filter((r) => r.existingAction === 'NONE');
  const updateAssignments = assignmentRows.filter((r) => r.existingAction === 'EXISTS_IN_DB');
  for (let i = 0; i < newAssignments.length; i += CHUNK_SIZE) {
    await yieldToMainThread(signal);
    const slice = newAssignments.slice(i, i + CHUNK_SIZE);
    batchCount += 1;
    updateProg(getMasterEntityLabel('PENUGASAN_PENGAWAS'), `Menyimpan ${slice.length} penugasan pengawas...`);
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          'proctor_session_assignments',
          'POST',
          accessToken,
          slice.map((s) => s.payload),
          { prefer: 'return=minimal' }
        )
      );
      insertedCount += slice.length;
    } catch (err) {
      const msg = err instanceof InsforgeApiError ? err.userMessage : String(err);
      for (const item of slice) {
        failedCount += 1;
        errors.push({ rowKey: item.rowKey, entityKind: item.entityKind, sourceRowNumber: item.sourceRowNumber, message: msg });
      }
    }
    processed += slice.length;
  }
  for (const item of updateAssignments) {
    await yieldToMainThread(signal);
    batchCount += 1;
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          `proctor_session_assignments?sesi_id=eq.${encodeURIComponent(item.payload.sesi_id)}&id_pengawas=eq.${encodeURIComponent(item.payload.id_pengawas)}`,
          'PATCH',
          accessToken,
          { ruang_id: item.payload.ruang_id, status: item.payload.status },
          { prefer: 'return=minimal' }
        )
      );
      updatedCount += 1;
    } catch (err) {
      failedCount += 1;
      errors.push({
        rowKey: item.rowKey,
        entityKind: item.entityKind,
        sourceRowNumber: item.sourceRowNumber,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
    processed += 1;
  }

  // 6. Exam Participants
  const participantRows = rowsToRun.filter(
    (r): r is StagedParticipantRow => r.entityKind === 'PESERTA_UJIAN'
  );
  const newParticipants = participantRows.filter((r) => r.existingAction === 'NONE');
  const updateParticipants = participantRows.filter((r) => r.existingAction === 'EXISTS_IN_DB');
  for (let i = 0; i < newParticipants.length; i += CHUNK_SIZE) {
    await yieldToMainThread(signal);
    const slice = newParticipants.slice(i, i + CHUNK_SIZE);
    batchCount += 1;
    updateProg(getMasterEntityLabel('PESERTA_UJIAN'), `Menempatkan ${slice.length} peserta ujian...`);
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          'exam_participants',
          'POST',
          accessToken,
          slice.map((s) => ({
            peserta_id: s.payload.peserta_id,
            sesi_id: s.payload.sesi_id,
            id_siswa: s.payload.id_siswa,
            paket_id: s.payload.paket_id,
            mapel: s.payload.mapel,
            ruang_id: s.payload.ruang_id,
            status: s.payload.status,
            pilihan_status: s.payload.pilihan_status,
          })),
          { prefer: 'return=minimal' }
        )
      );
      insertedCount += slice.length;
    } catch (err) {
      const msg = err instanceof InsforgeApiError ? err.userMessage : String(err);
      for (const item of slice) {
        failedCount += 1;
        errors.push({ rowKey: item.rowKey, entityKind: item.entityKind, sourceRowNumber: item.sourceRowNumber, message: msg });
      }
    }
    processed += slice.length;
  }
  for (const item of updateParticipants) {
    await yieldToMainThread(signal);
    batchCount += 1;
    try {
      await withRetry(() =>
        mutateInsforgeRecords(
          `exam_participants?sesi_id=eq.${encodeURIComponent(item.payload.sesi_id)}&id_siswa=eq.${encodeURIComponent(item.payload.id_siswa)}&paket_id=eq.${encodeURIComponent(item.payload.paket_id)}`,
          'PATCH',
          accessToken,
          {
            ruang_id: item.payload.ruang_id,
            status: item.payload.status,
            pilihan_status: item.payload.pilihan_status,
          },
          { prefer: 'return=minimal' }
        )
      );
      updatedCount += 1;
    } catch (err) {
      failedCount += 1;
      errors.push({
        rowKey: item.rowKey,
        entityKind: item.entityKind,
        sourceRowNumber: item.sourceRowNumber,
        message: err instanceof InsforgeApiError ? err.userMessage : String(err),
      });
    }
    processed += 1;
  }

  onProgress?.({
    phase: 'DONE',
    entityLabel: 'Selesai',
    processed: rowsToRun.length,
    total: rowsToRun.length,
    message: `Impor selesai: ${insertedCount} baru, ${updatedCount} diperbarui, ${skippedCount} dilewati, ${failedCount} gagal.`,
  });

  return {
    insertedCount,
    updatedCount,
    skippedCount,
    failedCount,
    batchCount,
    errors,
    provisionReceipts,
  };
}

export async function generateMasterImportTemplateXlsx(): Promise<Blob> {
  const { default: writeXlsxFile } = await import('write-excel-file/universal');
  const bold = (value: string) => ({ value, fontWeight: 'bold' as const, type: String });
  const str = (value: string) => ({ value: sanitizeSpreadsheetTextCell(value), type: String });

  const sheets = [
    {
      sheet: 'RUANG',
      data: [
        [bold('ruang_id'), bold('nama_ruang'), bold('kapasitas'), bold('status')],
        [str('RUANG1'), str('Lab Komputer 1'), 36, str('AKTIF')],
      ],
    },
    {
      sheet: 'SESI_UJIAN',
      data: [
        [
          bold('sesi_id'),
          bold('nama_sesi'),
          bold('tanggal'),
          bold('jam_mulai'),
          bold('jam_selesai'),
          bold('durasi_menit'),
          bold('token'),
          bold('status'),
        ],
        [
          str('SESI-TO-01'),
          str('Sesi 1 — Pagi'),
          str('2026-11-25'),
          str('07:30'),
          str('09:00'),
          90,
          str('MLT26A'),
          str('DRAFT'),
        ],
      ],
    },
    {
      sheet: 'PENGAWAS',
      data: [
        [bold('id_pengawas'), bold('nama'), bold('username'), bold('status')],
        [str('PGW-001'), str('Bapak Pengawas Contoh'), str('pgw.contoh01'), str('AKTIF')],
      ],
    },
    {
      sheet: 'SISWA',
      data: [
        [bold('id_siswa'), bold('nis'), bold('nama'), bold('kelas'), bold('username'), bold('status')],
        [str('SIS-001'), str('009501'), str('Siswa Contoh'), str('XII/A'), str('009501'), str('AKTIF')],
      ],
    },
    {
      sheet: 'PENUGASAN_PENGAWAS',
      data: [
        [bold('id_penugasan'), bold('sesi_id'), bold('id_pengawas'), bold('ruang_id'), bold('status')],
        [str('TGS-001'), str('SESI-TO-01'), str('PGW-001'), str('RUANG1'), str('AKTIF')],
      ],
    },
    {
      sheet: 'PESERTA_UJIAN',
      data: [
        [
          bold('peserta_id'),
          bold('sesi_id'),
          bold('id_siswa'),
          bold('paket_id'),
          bold('mapel'),
          bold('ruang_id'),
          bold('status'),
          bold('pilihan_status'),
        ],
        [
          str('PST-001'),
          str('SESI-TO-01'),
          str('009501'),
          str('TO-PKN'),
          str('Pendidikan Pancasila'),
          str('RUANG1'),
          str('AKTIF'),
          str('AKTIF'),
        ],
      ],
    },
  ];

  const ret = await writeXlsxFile(sheets);
  return ret.toBlob();
}

export function generateOneTimeCredentialSlipCsv(receipts: EphemeralProvisionReceipt[]): Blob {
  const escCsv = (val: string) => {
    const safe = sanitizeSpreadsheetTextCell(val);
    if (/[",\n\r;]/.test(safe)) {
      return `"${safe.replaceAll('"', '""')}"`;
    }
    return safe;
  };
  const rows = [
    ['peran', 'id_entitas', 'nama', 'kelas', 'username', 'pin_aktivasi_awal_sekali_lihat'],
    ...receipts.map((r) => [r.role, r.entityId, r.nama, r.kelas, r.username, r.tempPin]),
  ];
  const content = '\uFEFF' + rows.map((row) => row.map(escCsv).join(',')).join('\r\n');
  return new Blob([content], { type: 'text/csv;charset=utf-8' });
}
