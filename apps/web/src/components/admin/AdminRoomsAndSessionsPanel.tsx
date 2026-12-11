import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ScheduleConflictsDialog } from '@/components/admin/ScheduleConflictsDialog';
import { confirmedStaffHandler } from '@/lib/acx/acxClient';
import { Building2, CalendarClock, KeyRound, Lock, Pencil, Plus, Power, RotateCcw, SlidersHorizontal, Trash2 } from 'lucide-react';
import {
  AdminFeedbackBanner,
  LiveRefreshButton,
  TableActionGroup,
} from '@/components/admin/AdminSharedHelpers';
import { ConsequenceConfirmDialog } from '@/components/patterns/ConsequenceConfirmDialog';
import { GuidedEmptyState } from '@/components/patterns/GuidedEmptyState';
import { ResponsiveDataTable } from '@/components/patterns/ResponsiveDataTable';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { NativeDialog } from '@/components/ui/dialog';
import { Input, Label, Select } from '@/components/ui/input';
import {
  createAdminPhysicalRoom,
  createAdminPlacementGroup,
  deleteAdminRoom,
  extractAdminErrorInfo,
  fetchAdminRoomSessionReadiness,
  getTokenSubjectKey,
  listAdminPhysicalRooms,
  listAdminRooms,
  listAdminSessions,
  listAdminScheduleSummaries,
  rotateAdminSessionToken,
  saveAdminPhysicalRoomSessionAllocation,
  saveAdminRoom,
  saveAdminRoomSessionAllocation,
  saveAdminSession,
  setAdminPhysicalRoomStatus,
  setAdminSessionStatus,
  updateAdminPhysicalRoom,
  type AdminExamSessionRecord,
  type AdminPhysicalRoomRecord,
  type AdminRoomRecord,
} from '@/lib/adminApi';
import type {
  AuthoritativePhysicalRoomReadiness,
  AuthoritativePhysicalRoomSessionSlot,
  AuthoritativeRoomSessionSlot,
} from '@/lib/periodScope';
import {
  getWibTodayDateString,
} from '@/lib/officialSessionSelection';
import { cn } from '@/lib/utils';

interface AdminRoomsAndSessionsPanelProps {
  periodId?: string;
  accessToken: string;
  section?: 'all' | 'rooms' | 'sessions';
  onDataMutated?: () => void;
}

function generateAutoRoomCode(existingIds: Set<string>): string {
  for (let i = 1; i <= 999; i += 1) {
    const code = `R${i}`;
    if (!existingIds.has(code)) return code;
  }
  return `R-${Date.now().toString().slice(-4)}`;
}

function generateAutoSessionCode(existingIds: Set<string>): string {
  const year = new Date().getFullYear();
  for (let i = 1; i <= 999; i += 1) {
    const code = `SES-${year}-${String(i).padStart(2, '0')}`;
    if (!existingIds.has(code)) return code;
  }
  return `SES-${year}-${Date.now().toString().slice(-4)}`;
}

function generateRandomSessionToken(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 6; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)]!;
  }
  return out;
}

export const AdminRoomsAndSessionsPanel: React.FC<AdminRoomsAndSessionsPanelProps> = ({
  periodId,
  accessToken,
  section = 'all',
  onDataMutated,
}) => {
  const [roomsViewMode, setRoomsViewMode] = useState<'physical' | 'groups'>(() => {
    const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
    return params.get('tab') === 'groups' ? 'groups' : 'physical';
  });
  const [physicalRooms, setPhysicalRooms] = useState<AdminPhysicalRoomRecord[]>([]);
  const [physicalRoomStats, setPhysicalRoomStats] = useState<AuthoritativePhysicalRoomReadiness[]>([]);
  const [physicalRoomSlots, setPhysicalRoomSlots] = useState<AuthoritativePhysicalRoomSessionSlot[]>([]);
  const [slotPhysicalRoomFilter, setSlotPhysicalRoomFilter] = useState<string>(() => {
    const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
    return params.get('physical_room_id') || 'ALL';
  });
  const [editingPhysicalRoom, setEditingPhysicalRoom] = useState<AdminPhysicalRoomRecord | null>(null);
  const [ePhysName, setEPhysName] = useState('');
  const [ePhysCap, setEPhysCap] = useState('36');
  const [ePhysCapStatus, setEPhysCapStatus] = useState<'PROVISIONAL_FROM_GROUPS' | 'ADMIN_VERIFIED'>('ADMIN_VERIFIED');
  const [ePhysStatus, setEPhysStatus] = useState<'AKTIF' | 'NONAKTIF'>('AKTIF');
  const [ePhysNotes, setEPhysNotes] = useState('');
  const [editingPhysSlot, setEditingPhysSlot] = useState<AuthoritativePhysicalRoomSessionSlot | null>(null);
  const [physSlotSeats, setPhysSlotSeats] = useState('0');
  const [physSlotNotes, setPhysSlotNotes] = useState('');

  // Create Physical Room & Placement Group modals (dynamic 1..N rooms & 1..6 groups)
  const [createPhysOpen, setCreatePhysOpen] = useState(false);
  const [cpCode, setCpCode] = useState('');
  const [cpName, setCpName] = useState('');
  const [cpNumber, setCpNumber] = useState('');
  const [cpCap, setCpCap] = useState('36');
  const [cpGroups, setCpGroups] = useState('2');
  const [createGroupOpen, setCreateGroupOpen] = useState(false);
  const [cgPhysId, setCgPhysId] = useState('');
  const [cgRuangId, setCgRuangId] = useState('');
  const [cgNamaRuang, setCgNamaRuang] = useState('');
  const [cgSlot, setCgSlot] = useState('C');
  const [cgCap, setCgCap] = useState('18');

  const [rooms, setRooms] = useState<AdminRoomRecord[]>([]);
  const [sessions, setSessions] = useState<AdminExamSessionRecord[]>([]);
  const [roomSessionSlots, setRoomSessionSlots] = useState<AuthoritativeRoomSessionSlot[]>([]);
  const [slotSessionFilter, setSlotSessionFilter] = useState<string>(() => {
    const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
    return params.get('sesi_id') || 'ALL';
  });
  const [sessionIdFilter, setSessionIdFilter] = useState<string>(() => {
    const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
    return params.get('sesi_id') || 'ALL';
  });
  const [slotAttentionOnly, setSlotAttentionOnly] = useState<boolean>(false);
  const [editingSlot, setEditingSlot] = useState<AuthoritativeRoomSessionSlot | null>(null);
  const [slotAllocatedSeats, setSlotAllocatedSeats] = useState<string>('0');
  const [slotNotes, setSlotNotes] = useState<string>('');
  const [roomSearch, setRoomSearch] = useState('');
  const [roomStatusFilter, setRoomStatusFilter] = useState<'ALL' | 'AKTIF' | 'NONAKTIF'>('ALL');
  const [sessionFilter, setSessionFilter] = useState<'ALL' | 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI'>('ALL');

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [feedbackError, setFeedbackError] = useState<{ title: string; hint: string } | null>(null);

  // Quick Add Room state
  const [quickRoomId, setQuickRoomId] = useState('');
  const [quickRoomName, setQuickRoomName] = useState('');
  const [quickRoomCap, setQuickRoomCap] = useState('36');

  // Edit Room modal
  const [editingRoom, setEditingRoom] = useState<AdminRoomRecord | null>(null);
  const [editRoomName, setEditRoomName] = useState('');
  const [editRoomCap, setEditRoomCap] = useState('36');
  const [editRoomStatus, setEditRoomStatus] = useState<'AKTIF' | 'NONAKTIF'>('AKTIF');
  const [deleteRoomTarget, setDeleteRoomTarget] = useState<AdminRoomRecord | null>(null);

  // Create / Edit Session modal
  const [sessionModalOpen, setSessionModalOpen] = useState(false);
  const [sessionMode, setSessionMode] = useState<'create' | 'edit'>('create');
  const [sId, setSId] = useState('');
  const [sNama, setSNama] = useState('');
  const [sTanggal, setSTanggal] = useState(() => getWibTodayDateString());
  const [sMulai, setSMulai] = useState('07:30');
  const [sSelesai, setSSelesai] = useState('09:00');
  const [sDurasi, setSDurasi] = useState('90');
  const [sToken, setSToken] = useState('MLT26A');
  const [sShowScore, setSShowScore] = useState(false);
  const [sStatus, setSStatus] = useState<'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI'>('DRAFT');
  const [editingSessionMeta, setEditingSessionMeta] = useState<AdminExamSessionRecord | null>(null);

  const searchRoomId = useId();
  const qRoomIdField = useId();
  const qRoomNameField = useId();
  const qRoomCapField = useId();
  const eRoomNameField = useId();
  const eRoomCapField = useId();
  const eRoomStatusField = useId();
  const sIdField = useId();
  const sNamaField = useId();
  const sTglField = useId();
  const sMulaiField = useId();
  const sSelesaiField = useId();
  const sDurasiField = useId();
  const sTokenField = useId();
  const sStatusField = useId();
  const sScoreField = useId();
  const slotSesiFilterId = useId();
  const slotAttentionId = useId();
  const slotSeatsField = useId();
  const slotNotesField = useId();
  const physCapNameField = useId();
  const physCapSeatsField = useId();
  const physCapStatusField = useId();
  const physStatusField = useId();
  const physNotesField = useId();
  const physSlotSeatsField = useId();
  const physSlotNotesField = useId();

  const accessTokenRef = useRef(accessToken);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  accessTokenRef.current = accessToken;
  const tokenIdentityKey = getTokenSubjectKey(accessToken);
  const activeScopeKey = `${section}::${tokenIdentityKey}::${periodId ?? ''}`;
  const requestSeqRef = useRef(0);
  const activeScopeRef = useRef(activeScopeKey);
  if (activeScopeRef.current !== activeScopeKey) {
    activeScopeRef.current = activeScopeKey;
    requestSeqRef.current += 1;
  }

  useEffect(() => {
    if (!activeScopeKey) {
      return;
    }
    setRooms([]);
    setPhysicalRooms([]);
    setPhysicalRoomStats([]);
    setPhysicalRoomSlots([]);
    setSessions([]);
    setRoomSessionSlots([]);
  }, [activeScopeKey]);

  const loadData = useCallback(async () => {
    const token = accessTokenRef.current;
    if (!tokenIdentityKey || !token) return;
    const reqId = ++requestSeqRef.current;
    const expectedScope = `${section}::${tokenIdentityKey}::${periodId ?? ''}`;
    setLoading(true);
    try {
      if (section === 'sessions') {
        const sessData = await listAdminScheduleSummaries(token, periodId);
        if (reqId !== requestSeqRef.current || activeScopeRef.current !== expectedScope) return;
        setSessions(sessData);
        setRooms([]);
        setPhysicalRooms([]);
        setPhysicalRoomStats([]);
        setPhysicalRoomSlots([]);
        setRoomSessionSlots([]);
        return;
      }
      const [roomData, physRoomData, sessData, readinessData] = await Promise.all([
        listAdminRooms(token, { periodId }),
        listAdminPhysicalRooms(token, { periodId }),
        periodId === undefined ? listAdminSessions(token) : listAdminScheduleSummaries(token, periodId),
        fetchAdminRoomSessionReadiness(token, periodId),
      ]);
      if (reqId !== requestSeqRef.current || activeScopeRef.current !== expectedScope) return;
      setRooms(roomData);
      setPhysicalRooms(physRoomData);
      setPhysicalRoomStats(readinessData?.by_physical_room ?? []);
      setPhysicalRoomSlots(readinessData?.physical_room_session_slots ?? []);
      setSessions(sessData);
      setRoomSessionSlots(readinessData?.room_session_slots ?? []);
    } catch (err) {
      if (reqId !== requestSeqRef.current || activeScopeRef.current !== expectedScope) return;
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      if (reqId === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [section, tokenIdentityKey, periodId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleQuickCreateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    const resolvedRoomId =
      quickRoomId.trim().toUpperCase() ||
      generateAutoRoomCode(new Set(rooms.map((r) => r.ruang_id.toUpperCase())));
    try {
      await saveAdminRoom(accessToken, 'create', {
        ruang_id: resolvedRoomId,
        nama_ruang: quickRoomName,
        kapasitas: quickRoomCap.trim() === '' ? 36 : Number(quickRoomCap),
        status: 'AKTIF',
        period_id: periodId,
      });
      setFeedbackSuccess(`Ruang ujian "${quickRoomName.trim()}" (${resolvedRoomId}) berhasil disimpan.`);
      setQuickRoomId('');
      setQuickRoomName('');
      setQuickRoomCap('36');
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRoom || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await saveAdminRoom(accessToken, 'edit', {
        ruang_id: editingRoom.ruang_id,
        nama_ruang: editRoomName,
        kapasitas: editRoomCap.trim() === '' ? 0 : Number(editRoomCap),
        status: editRoomStatus,
      });
      setFeedbackSuccess(`Ruang "${editRoomName.trim()}" diperbarui.`);
      setEditingRoom(null);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteRoom = async () => {
    if (!deleteRoomTarget || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await deleteAdminRoom(accessToken, deleteRoomTarget.ruang_id);
      setFeedbackSuccess(`Ruang "${deleteRoomTarget.nama_ruang}" berhasil dihapus.`);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const openCreateSessionModal = () => {
    setSessionMode('create');
    setEditingSessionMeta(null);
    setSId('');
    setSNama('');
    setSTanggal(getWibTodayDateString());
    setSMulai('07:30');
    setSSelesai('09:00');
    setSDurasi('90');
    setSToken(generateRandomSessionToken());
    setSShowScore(false);
    setSStatus('DRAFT');
    setSessionModalOpen(true);
  };

  const openEditSessionModal = (sess: AdminExamSessionRecord) => {
    setSessionMode('edit');
    setEditingSessionMeta(sess);
    setSId(sess.sesi_id);
    setSNama(sess.nama_sesi);
    setSTanggal(sess.tanggal);
    setSMulai(sess.jam_mulai);
    setSSelesai(sess.jam_selesai);
    setSDurasi(String(sess.durasi_menit));
    setSToken(sess.token);
    setSShowScore(sess.show_score_after_submit);
    setSStatus(sess.status);
    setSessionModalOpen(true);
  };

  const handleSaveSession = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    const resolvedSesiId =
      sessionMode === 'edit'
        ? editingSessionMeta?.sesi_id ?? sId.trim()
        : !sId.trim()
          ? generateAutoSessionCode(new Set(sessions.map((s) => s.sesi_id.toUpperCase())))
          : sId.trim().toUpperCase();
    try {
      await saveAdminSession(accessToken, sessionMode, {
        sesi_id: resolvedSesiId,
        nama_sesi: sNama,
        tanggal: sTanggal,
        jam_mulai: sMulai,
        jam_selesai: sSelesai,
        durasi_menit: Number(sDurasi) || 90,
        token: sToken,
        show_score_after_submit: sShowScore,
        status: sStatus,
        ...(periodId === undefined ? {} : { period_id: periodId }),
      });
      setFeedbackSuccess(`Jadwal sesi "${sNama.trim()}" (${resolvedSesiId}) berhasil disimpan.`);
      setSessionModalOpen(false);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreatePhysicalRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const code = cpCode.trim().toUpperCase();
      await createAdminPhysicalRoom(accessToken, {
        physical_room_id: periodId === undefined ? code : `${periodId}-${code}`,
        kode_ruang_fisik: code,
        nama_ruang_fisik: cpName.trim(),
        room_number: Number(cpNumber),
        kapasitas_fisik: Number(cpCap) || 36,
        group_count: Math.min(6, Math.max(1, Number(cpGroups) || 2)),
        period_id: periodId,
      });
      setFeedbackSuccess(`Ruang fisik "${cpName.trim()}" (${code}) berhasil dibuat.`);
      setCreatePhysOpen(false);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleTogglePhysicalRoomStatus = async (pr: AdminPhysicalRoomRecord) => {
    if (submitting) return;
    const nextStatus = pr.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF';
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await setAdminPhysicalRoomStatus(accessToken, pr.physical_room_id, nextStatus);
      setFeedbackSuccess(`Status ruang fisik "${pr.nama_ruang_fisik}" diubah ke ${nextStatus}.`);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreatePlacementGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await createAdminPlacementGroup(accessToken, {
        physical_room_id: cgPhysId,
        ruang_id: cgRuangId.trim().toUpperCase(),
        nama_ruang: cgNamaRuang.trim(),
        group_slot: cgSlot.trim().toUpperCase() || null,
        kapasitas: Number(cgCap) || 18,
        period_id: periodId,
      });
      setFeedbackSuccess(`Kelompok penempatan "${cgNamaRuang.trim()}" berhasil ditambahkan.`);
      setCreateGroupOpen(false);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRotateSessionToken = async (s: AdminExamSessionRecord) => {
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const out = await rotateAdminSessionToken(accessToken, s.sesi_id);
      setFeedbackSuccess(`Token sesi "${s.nama_sesi}" diputar menjadi "${out.token}".`);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSessionStatus = async (s: AdminExamSessionRecord, nextStatus: 'AKTIF' | 'NONAKTIF' | 'SELESAI') => {
    if (submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      await setAdminSessionStatus(accessToken, s.sesi_id, nextStatus);
      setFeedbackSuccess(`Status sesi "${s.nama_sesi}" diperbarui ke ${nextStatus}.`);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveSlotAllocation = async (mode: 'MANUAL' | 'AUTO') => {
    if (!editingSlot || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const parsedSeats = slotAllocatedSeats.trim() === '' ? 0 : Math.floor(Number(slotAllocatedSeats));
      if (mode === 'MANUAL' && (!Number.isFinite(parsedSeats) || parsedSeats < 0 || parsedSeats > editingSlot.physical_capacity)) {
        setFeedbackError({
          title: `Alokasi manual (${parsedSeats}) tidak valid atau melebihi kapasitas fisik (${editingSlot.physical_capacity} kursi).`,
          hint: 'Masukkan angka 0 sampai kapasitas fisik ruang, atau klik Pulihkan Otomatis.',
        });
        setSubmitting(false);
        return;
      }
      await saveAdminRoomSessionAllocation(accessToken, {
        sesi_id: editingSlot.sesi_id,
        ruang_id: editingSlot.ruang_id,
        allocated_seats: mode === 'MANUAL' ? parsedSeats : null,
        mode,
        notes: slotNotes,
        period_id: periodId,
      });
      setFeedbackSuccess(
        mode === 'AUTO'
          ? `Alokasi ${editingSlot.nama_ruang} pada ${editingSlot.kode_sesi} dipulihkan ke mode Otomatis.`
          : `Alokasi operasional ${editingSlot.nama_ruang} pada ${editingSlot.kode_sesi} diatur ke ${parsedSeats} kursi.`
      );
      setEditingSlot(null);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSavePhysicalRoomEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingPhysicalRoom || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const cap = Math.floor(Number(ePhysCap));
      await updateAdminPhysicalRoom(accessToken, {
        physical_room_id: editingPhysicalRoom.physical_room_id,
        nama_ruang_fisik: ePhysName.trim(),
        kapasitas_fisik: cap,
        kapasitas_status: ePhysCapStatus,
        status: ePhysStatus,
        notes: ePhysNotes.trim() || null,
      });
      setFeedbackSuccess(
        `Ruang fisik "${ePhysName.trim()}" (${cap} kursi · ${ePhysCapStatus === 'ADMIN_VERIFIED' ? 'Terkonfirmasi' : 'Sementara'}) berhasil diperbarui.`
      );
      setEditingPhysicalRoom(null);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSavePhysicalSlotAllocation = async (mode: 'MANUAL' | 'AUTO') => {
    if (!editingPhysSlot || submitting) return;
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const parsedSeats = physSlotSeats.trim() === '' ? 0 : Math.floor(Number(physSlotSeats));
      if (mode === 'MANUAL' && (!Number.isFinite(parsedSeats) || parsedSeats < 0 || parsedSeats > editingPhysSlot.physical_capacity)) {
        setFeedbackError({
          title: `Alokasi manual ruang fisik (${parsedSeats}) melebihi kapasitas (${editingPhysSlot.physical_capacity} kursi).`,
          hint: 'Masukkan 0 sampai kapasitas fisik ruang, atau klik Pulihkan Otomatis.',
        });
        setSubmitting(false);
        return;
      }
      await saveAdminPhysicalRoomSessionAllocation(accessToken, {
        sesi_id: editingPhysSlot.sesi_id,
        physical_room_id: editingPhysSlot.physical_room_id,
        allocated_seats: mode === 'MANUAL' ? parsedSeats : null,
        mode,
        notes: physSlotNotes,
        period_id: periodId,
      });
      setFeedbackSuccess(
        mode === 'AUTO'
          ? `Alokasi ${editingPhysSlot.nama_ruang_fisik} pada ${editingPhysSlot.kode_sesi} dipulihkan Otomatis.`
          : `Alokasi ${editingPhysSlot.nama_ruang_fisik} pada ${editingPhysSlot.kode_sesi} diatur ke ${parsedSeats} kursi.`
      );
      setEditingPhysSlot(null);
      await loadData();
      onDataMutated?.();
    } catch (err) {
      setFeedbackError(extractAdminErrorInfo(err));
    } finally {
      setSubmitting(false);
    }
  };

  const showPhysicalArchitecture = physicalRooms.length > 0;
  const effectiveViewMode: 'physical' | 'groups' = showPhysicalArchitecture ? roomsViewMode : 'groups';
  const physStatMap = useMemo(
    () => new Map(physicalRoomStats.map((s) => [s.physical_room_id, s])),
    [physicalRoomStats]
  );
  const totalPhysicalSeats = physicalRooms.reduce(
    (acc, r) => acc + (r.status === 'AKTIF' ? Number(r.kapasitas_fisik) : 0),
    0
  );
  const filteredPhysRooms = useMemo(() => {
    const q = roomSearch.trim().toLowerCase();
    return physicalRooms.filter((pr) => {
      if (roomStatusFilter !== 'ALL' && pr.status !== roomStatusFilter) return false;
      if (slotPhysicalRoomFilter !== 'ALL' && pr.physical_room_id !== slotPhysicalRoomFilter) return false;
      if (!q) return true;
      const st = physStatMap.get(pr.physical_room_id);
      const haystack = [
        pr.physical_room_id,
        pr.kode_ruang_fisik,
        pr.nama_ruang_fisik,
        pr.group_a_ruang_id ?? '',
        pr.group_b_ruang_id ?? '',
        st?.group_a_nama ?? '',
        st?.group_b_nama ?? '',
        ...(st?.group_a_rombels ?? []),
        ...(st?.group_b_rombels ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [physicalRooms, physStatMap, roomSearch, roomStatusFilter, slotPhysicalRoomFilter]);
  const filteredRooms = useMemo(() => {
    const q = roomSearch.trim().toLowerCase();
    return rooms.filter((r) => {
      if (roomStatusFilter !== 'ALL' && r.status !== roomStatusFilter) return false;
      if (!q) return true;
      const haystack = [
        r.ruang_id,
        r.kode_ruang ?? '',
        r.nama_ruang,
        r.physical_room_id ?? '',
        r.kode_ruang_fisik ?? '',
        r.nama_ruang_fisik ?? '',
        r.kode_kelompok ?? '',
        r.nama_kelompok ?? '',
        r.primary_rombel ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [rooms, roomSearch, roomStatusFilter]);
  const filteredPhysSlots = physicalRoomSlots.filter((sl) => {
    if (slotSessionFilter !== 'ALL' && sl.sesi_id !== slotSessionFilter) return false;
    if (slotPhysicalRoomFilter !== 'ALL' && sl.physical_room_id !== slotPhysicalRoomFilter) return false;
    if (slotAttentionOnly && !sl.is_overcapacity && sl.allocation_mode !== 'MANUAL' && !sl.is_intentionally_unused) {
      return false;
    }
    return true;
  });

  const totalCapacity = rooms.reduce((acc, r) => acc + (r.status === 'AKTIF' ? r.kapasitas : 0), 0);
  const filteredSlots = roomSessionSlots.filter((sl) => {
    if (slotSessionFilter !== 'ALL' && sl.sesi_id !== slotSessionFilter) return false;
    if (slotAttentionOnly && !sl.is_overcapacity && sl.allocation_mode !== 'MANUAL') return false;
    return true;
  });
  const displayedSessions = useMemo(
    () =>
      sessions.filter((s) => {
        if (sessionIdFilter !== 'ALL' && s.sesi_id !== sessionIdFilter) return false;
        if (sessionFilter !== 'ALL' && s.status !== sessionFilter) return false;
        return true;
      }),
    [sessions, sessionIdFilter, sessionFilter]
  );

  return (
    <div className="space-y-5">
      <AdminFeedbackBanner
        successMessage={feedbackSuccess}
        errorInfo={feedbackError}
        onDismiss={() => {
          setFeedbackSuccess(null);
          setFeedbackError(null);
        }}
      />

      {section !== 'sessions' && showPhysicalArchitecture && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="brand">
              Ruang Fisik Utama: {physicalRooms.length} Ruang Aktual (RUANG 1–{physicalRooms.length})
            </Badge>
            <Button
              type="button"
              size="xs"
              variant={effectiveViewMode === 'groups' ? 'secondary' : 'outline'}
              aria-expanded={effectiveViewMode === 'groups'}
              onClick={() =>
                setRoomsViewMode((prev) => (prev === 'physical' ? 'groups' : 'physical'))
              }
            >
              {effectiveViewMode === 'groups'
                ? `Kembali ke Ruang Fisik (${physicalRooms.length})`
                : `Detail Kelompok Internal (${rooms.length})`}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="primary"
              onClick={() => {
                setCpCode(`PR-${String(physicalRooms.length + 1).padStart(2, '0')}`);
                setCpName(`RUANG ${physicalRooms.length + 1}`);
                setCpCap('36');
                setCpGroups('2');
                setCreatePhysOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Tambah Ruang Fisik</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={physicalRooms.length === 0}
              onClick={() => {
                setCgPhysId(physicalRooms[0]?.physical_room_id ?? '');
                setCgRuangId(generateAutoRoomCode(new Set(rooms.map((r) => r.ruang_id.toUpperCase()))));
                setCgNamaRuang('');
                setCgSlot('C');
                setCgCap('18');
                setCreateGroupOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Tambah Kelompok</span>
            </Button>
          </div>
          <LiveRefreshButton loading={loading} onClick={() => void loadData()} label="Segarkan" />
        </div>
      )}

      {section !== 'sessions' && effectiveViewMode === 'physical' && (
        <>
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
              <div className="flex items-center gap-2">
                <Building2 className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
                <div>
                  <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                    Daftar Ruang Fisik Aktual Sekolah ({physicalRooms.length})
                  </h2>
                  <p className="text-[11px] text-[var(--fg-muted)]">
                    Total kapasitas fisik serentak: {totalPhysicalSeats} kursi ({physicalRooms.length} ruang fisik · {rooms.length} kelompok penempatan).
                  </p>
                </div>
              </div>
              <Select
                aria-label="Filter ruang fisik"
                value={slotPhysicalRoomFilter}
                onChange={(e) => setSlotPhysicalRoomFilter(e.target.value)}
                className="w-full sm:w-auto sm:min-w-[180px]"
              >
                <option value="ALL">Semua Ruang Fisik ({physicalRooms.length})</option>
                {physicalRooms.map((pr) => (
                  <option key={pr.physical_room_id} value={pr.physical_room_id}>
                    {pr.nama_ruang_fisik} ({pr.kapasitas_fisik} kursi)
                  </option>
                ))}
              </Select>
            </div>
            <ResponsiveDataTable
              caption="Daftar ruang fisik aktual beserta kelompok penempatannya"
              rows={filteredPhysRooms}
              getRowKey={(pr) => pr.physical_room_id}
              columns={[
                {
                  key: 'nama',
                  header: 'Ruang Fisik',
                  isRowHeader: true,
                  render: (pr) => (
                    <div>
                      <p className="font-semibold text-[var(--fg-primary)]">{pr.nama_ruang_fisik}</p>
                      <p className="font-mono text-[11px] text-[var(--fg-muted)]">
                        {pr.physical_room_id} · {pr.kode_ruang_fisik}
                      </p>
                    </div>
                  ),
                },
                {
                  key: 'groups',
                  header: 'Pasangan Kelompok A + B & Rombel',
                  render: (pr) => {
                    const st = physStatMap.get(pr.physical_room_id);
                    return (
                      <div className="space-y-0.5 text-xs">
                        <p>
                          <strong>{st?.group_a_nama ?? pr.group_a_ruang_id ?? 'A'}</strong>:{' '}
                          {(st?.group_a_rombels ?? []).join(', ') || '-'} ({st?.group_a_students ?? 0} siswa)
                        </p>
                        <p>
                          <strong>{st?.group_b_nama ?? pr.group_b_ruang_id ?? 'B'}</strong>:{' '}
                          {(st?.group_b_rombels ?? []).join(', ') || '-'} ({st?.group_b_students ?? 0} siswa)
                        </p>
                      </div>
                    );
                  },
                },
                {
                  key: 'kapasitas',
                  header: 'Kapasitas Fisik & Puncak Serentak',
                  render: (pr) => {
                    const st = physStatMap.get(pr.physical_room_id);
                    const peak = st?.peak_concurrent_seats ?? 0;
                    const rem = Math.max(0, pr.kapasitas_fisik - peak);
                    return (
                      <div className="space-y-1 text-xs tabular-nums">
                        <p>
                          Fisik <strong>{pr.kapasitas_fisik}</strong> kursi · Puncak <strong>{peak}</strong>{' '}
                          (Sisa {rem})
                        </p>
                        <div className="flex flex-wrap gap-1">
                          <Badge
                            variant={pr.kapasitas_status === 'ADMIN_VERIFIED' ? 'success' : 'warning'}
                          >
                            {pr.kapasitas_status === 'ADMIN_VERIFIED'
                              ? 'Kapasitas Terkonfirmasi'
                              : 'Sementara (dari A+B)'}
                          </Badge>
                          <Badge variant={pr.status === 'AKTIF' ? 'success' : 'neutral'}>
                            {pr.status}
                          </Badge>
                        </div>
                      </div>
                    );
                  },
                },
                {
                  key: 'actions',
                  header: 'Aksi',
                  headerClassName: 'text-right',
                  cellClassName: 'text-right',
                  render: (pr) => (
                    <TableActionGroup>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => {
                          setEditingPhysicalRoom(pr);
                          setEPhysName(pr.nama_ruang_fisik);
                          setEPhysCap(String(pr.kapasitas_fisik));
                          setEPhysCapStatus(
                            pr.kapasitas_status === 'ADMIN_VERIFIED'
                              ? 'ADMIN_VERIFIED'
                              : 'PROVISIONAL_FROM_GROUPS'
                          );
                          setEPhysStatus(pr.status);
                          setEPhysNotes(pr.notes ?? '');
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Ubah Kapasitas</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={submitting}
                        onClick={confirmedStaffHandler(
                          { kind: 'STATUS', action: pr.status === 'AKTIF' ? 'Nonaktifkan ruang fisik' : 'Aktifkan ruang fisik', target: pr.nama_ruang_fisik },
                          () => handleTogglePhysicalRoomStatus(pr)
                        )}
                      >
                        <Power className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{pr.status === 'AKTIF' ? 'Nonaktifkan' : 'Aktifkan'}</span>
                      </Button>
                    </TableActionGroup>
                  ),
                },
              ]}
            />
          </Card>

          {filteredPhysSlots.length > 0 && (
            <Card className="overflow-hidden">
              <div className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
                <div>
                  <h3 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                    Alokasi Kursi Per Sesi — Ruang Fisik
                  </h3>
                  <p className="text-xs text-[var(--fg-muted)]">
                    Gabungan kebutuhan kelompok dibandingkan terhadap kapasitas fisik ruang. Slot sesi terbatas ditandai non-pemblokir.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    aria-label="Filter sesi alokasi ruang fisik"
                    value={slotSessionFilter}
                    onChange={(e) => setSlotSessionFilter(e.target.value)}
                    className="w-full sm:w-auto sm:min-w-[175px]"
                  >
                    <option value="ALL">Semua Sesi ({sessions.length})</option>
                    {sessions.map((s) => (
                      <option key={s.sesi_id} value={s.sesi_id}>
                        {s.kode_sesi ?? s.sesi_id} · {s.tanggal}
                      </option>
                    ))}
                  </Select>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
                    <input
                      type="checkbox"
                      checked={slotAttentionOnly}
                      onChange={(e) => setSlotAttentionOnly(e.target.checked)}
                    />
                    <span>Hanya kendala / manual / sesi terbatas</span>
                  </label>
                  {(slotPhysicalRoomFilter !== 'ALL' || slotSessionFilter !== 'ALL' || slotAttentionOnly) && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setSlotPhysicalRoomFilter('ALL');
                        setSlotSessionFilter('ALL');
                        setSlotAttentionOnly(false);
                      }}
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Reset Filter</span>
                    </Button>
                  )}
                </div>
              </div>
              <ResponsiveDataTable
                caption="Alokasi kursi per sesi dan ruang fisik"
                rows={filteredPhysSlots}
                getRowKey={(sl) => `${sl.sesi_id}::${sl.physical_room_id}`}
                columns={[
                  {
                    key: 'slot',
                    header: 'Sesi & Ruang Fisik',
                    isRowHeader: true,
                    render: (sl) => (
                      <div className="text-xs">
                        <p className="font-semibold text-[var(--fg-primary)]">
                          {sl.kode_sesi} · {sl.nama_ruang_fisik}
                        </p>
                        <p className="text-[11px] text-[var(--fg-muted)]">
                          {sl.exam_date} · {sl.jam_mulai}–{sl.jam_selesai}
                        </p>
                      </div>
                    ),
                  },
                  {
                    key: 'split',
                    header: 'Gabungan A + B & Alokasi',
                    render: (sl) => (
                      <div className="space-y-1 text-xs tabular-nums">
                        {sl.is_intentionally_unused ? (
                          <Badge variant="neutral">Sesi Terbatas (Tidak Digunakan)</Badge>
                        ) : (
                          <>
                            <p>
                              A({sl.group_a_required}) + B({sl.group_b_required}) ={' '}
                              <strong>{sl.required_seats}</strong> / Fisik{' '}
                              <strong>{sl.physical_capacity}</strong> · Alokasi{' '}
                              <strong>{sl.allocated_seats}</strong>
                            </p>
                            <div className="flex flex-wrap gap-1.5">
                              <Badge variant={sl.allocation_mode === 'MANUAL' ? 'warning' : 'neutral'}>
                                {sl.allocation_mode === 'MANUAL' ? 'Manual' : 'Otomatis'}
                              </Badge>
                              {sl.is_overcapacity ? (
                                <Badge variant="danger">Melebihi Kapasitas Fisik</Badge>
                              ) : (
                                <span className="text-[11px] text-[var(--fg-muted)]">
                                  Sisa fisik: {sl.remaining_physical_seats} kursi · {sl.effective_proctor_count} pengawas
                                </span>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    ),
                  },
                  {
                    key: 'actions',
                    header: 'Aksi',
                    headerClassName: 'text-right',
                    cellClassName: 'text-right',
                    render: (sl) =>
                      sl.is_intentionally_unused ? (
                        <span className="text-[11px] text-[var(--fg-muted)]">Slot nonaktif</span>
                      ) : (
                        <TableActionGroup>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              setEditingPhysSlot(sl);
                              setPhysSlotSeats(String(sl.allocated_seats));
                              setPhysSlotNotes('');
                            }}
                          >
                            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Atur Alokasi</span>
                          </Button>
                        </TableActionGroup>
                      ),
                  },
                ]}
              />
            </Card>
          )}
        </>
      )}

      {/* Rooms Registry (Secondary Compatibility View for 24 Internal Placement Groups, or Fallback if no physical_rooms) */}
      {section !== 'sessions' && effectiveViewMode === 'groups' && (
      <div className={cn('grid grid-cols-1 gap-4', !showPhysicalArchitecture && 'lg:grid-cols-12')}>
        <Card className={cn('overflow-hidden', !showPhysicalArchitecture && 'lg:col-span-8')}>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:px-5">
            <div className="flex items-center gap-2">
              <Building2 className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
              <div>
                <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                  {showPhysicalArchitecture
                    ? 'Detail Kompatibilitas Kelompok Penempatan Internal (A / B)'
                    : 'Daftar Ruang Ujian Sekolah'}
                </h2>
                <p className="text-[11px] text-[var(--fg-muted)]">
                  {showPhysicalArchitecture
                    ? `Menampilkan ${rooms.length} sub-kelompok internal pembentuk ${physicalRooms.length} ruang fisik aktual untuk integritas penempatan & arsip.`
                    : `Total kapasitas fisik aktif: ${totalCapacity} kursi serentak (penempatan kumulatif lintas sesi dihitung terpisah)`}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(['ALL', 'AKTIF', 'NONAKTIF'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setRoomStatusFilter(st)}
                  className={cn(
                    'min-h-[36px] rounded-md border px-2.5 text-xs font-medium transition-colors',
                    roomStatusFilter === st
                      ? 'border-[var(--brand-primary)] bg-[var(--brand-tint)] text-[var(--brand-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--fg-secondary)]'
                  )}
                >
                  {st === 'ALL' ? 'Semua' : st}
                </button>
              ))}
              <LiveRefreshButton loading={loading} onClick={() => void loadData()} label="Segarkan" />
            </div>
          </div>

          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2.5 sm:px-5">
            <Label htmlFor={searchRoomId} className="sr-only">
              Cari ruang ujian
            </Label>
            <Input
              id={searchRoomId}
              placeholder="Cari kode atau nama ruang ujian..."
              value={roomSearch}
              onChange={(e) => setRoomSearch(e.target.value)}
            />
          </div>

          {filteredRooms.length === 0 && !loading ? (
            <div className="p-5">
              <GuidedEmptyState
                title={rooms.length === 0 ? 'Belum ada ruang ujian terdaftar' : 'Tidak ada ruang ujian yang cocok'}
                explanation={
                  rooms.length === 0
                    ? 'Tambahkan minimal satu ruang ujian di formulir sebelah agar peserta dan pengawas dapat ditempatkan.'
                    : 'Ubah kata kunci pencarian atau filter status ruang untuk menampilkan kelompok penempatan lainnya.'
                }
              />
            </div>
          ) : (
            <ResponsiveDataTable
              caption="Daftar ruang ujian dan keterisian peserta"
              rows={filteredRooms}
              getRowKey={(r) => r.ruang_id}
              columns={[
                {
                  key: 'nama',
                  header: 'Ruang Ujian',
                  isRowHeader: true,
                  render: (r) => (
                    <div>
                      <p className="font-semibold text-[var(--fg-primary)]">{r.nama_ruang}</p>
                      <p className="font-mono text-[11px] text-[var(--fg-muted)]">{r.ruang_id}</p>
                    </div>
                  ),
                },
                {
                  key: 'kapasitas',
                  header: 'Kapasitas Fisik & Kebutuhan Sesi',
                  render: (r) => {
                    const peak = r.peak_session_participant_count ?? 0;
                    const sessionsUsed = r.active_sessions_used ?? 0;
                    const over = peak > r.kapasitas;
                    const remaining = Math.max(0, r.kapasitas - peak);
                    return (
                      <div className="space-y-0.5 text-xs tabular-nums">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span>
                            Puncak/sesi: <strong>{peak}</strong> / Fisik <strong>{r.kapasitas}</strong> kursi
                          </span>
                          {over ? (
                            <Badge variant="danger">Kelebihan +{peak - r.kapasitas}</Badge>
                          ) : peak > 0 ? (
                            <Badge variant="success">Sisa {remaining}</Badge>
                          ) : null}
                        </div>
                        <p className="text-[11px] text-[var(--fg-muted)]">
                          Kumulatif: {r.assigned_participant_count} penempatan ({sessionsUsed} sesi)
                          {r.assigned_proctor_count > 0 ? ` · ${r.assigned_proctor_count} penugasan pengawas` : ''}
                        </p>
                      </div>
                    );
                  },
                },
                {
                  key: 'status',
                  header: 'Status',
                  render: (r) => (
                    <Badge variant={r.status === 'AKTIF' ? 'success' : 'neutral'} dot>
                      {r.status}
                    </Badge>
                  ),
                },
                {
                  key: 'actions',
                  header: 'Aksi',
                  headerClassName: 'text-right',
                  cellClassName: 'text-right',
                  render: (r) => (
                    <TableActionGroup>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        aria-label={`Ubah ruang ${r.nama_ruang}`}
                        onClick={() => {
                          setEditingRoom(r);
                          setEditRoomName(r.nama_ruang);
                          setEditRoomCap(String(r.kapasitas));
                          setEditRoomStatus(r.status);
                        }}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Ubah</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={`Hapus ruang ${r.nama_ruang}`}
                        onClick={() => setDeleteRoomTarget(r)}
                        className="text-[var(--status-danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Hapus</span>
                      </Button>
                    </TableActionGroup>
                  ),
                },
              ]}
            />
          )}
        </Card>

        {!showPhysicalArchitecture && (
        <Card className="p-4 sm:p-5 lg:col-span-4">
          <h3 className="text-sm font-semibold text-[var(--fg-primary)]">Tambah Ruang Ujian Baru</h3>
          <p className="mt-1 text-xs text-[var(--fg-muted)]">
            Tambahkan ruang ujian resmi beserta kapasitas kursinya ke daftar aktif.
          </p>
          <form onSubmit={confirmedStaffHandler({ kind: 'CREATE', action: 'Simpan ruang ujian baru', target: quickRoomName.trim() || quickRoomId.trim() || 'Ruang baru' }, handleQuickCreateRoom)} className="mt-4 space-y-3">
            <div className="space-y-1">
              <Label htmlFor={qRoomIdField}>
                Kode Ruang (opsional otomatis)
              </Label>
              <Input
                id={qRoomIdField}
                placeholder="Otomatis (mis. R5)"
                value={quickRoomId}
                onChange={(e) => setQuickRoomId(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={qRoomNameField} requiredMark>
                Nama Ruang
              </Label>
              <Input
                id={qRoomNameField}
                required
                placeholder="Contoh: Lab Komputer 1"
                value={quickRoomName}
                onChange={(e) => setQuickRoomName(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={qRoomCapField} requiredMark>
                Kapasitas Kursi
              </Label>
              <Input
                id={qRoomCapField}
                type="number"
                min={0}
                required
                value={quickRoomCap}
                onChange={(e) => setQuickRoomCap(e.target.value)}
              />
            </div>
            <Button type="submit" variant="primary" className="w-full" loading={submitting}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Simpan Ruang</span>
            </Button>
          </form>
        </Card>
        )}
      </div>
      )}

      {section !== 'sessions' && effectiveViewMode === 'groups' && roomSessionSlots.length > 0 && (
        <Card className="overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
            <div>
              <h3 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Kebutuhan &amp; Alokasi Kursi Per Sesi-Ruang
              </h3>
              <p className="text-xs text-[var(--fg-muted)]">
                Memisahkan Kapasitas Fisik ruang dari Kebutuhan Kursi peserta per sesi dan Alokasi Operasional (Otomatis atau Override Manual).
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                id={slotSesiFilterId}
                aria-label="Filter sesi pada alokasi kursi ruang"
                value={slotSessionFilter}
                onChange={(e) => setSlotSessionFilter(e.target.value)}
                className="w-full sm:w-auto sm:min-w-[175px]"
              >
                <option value="ALL">Semua Sesi ({sessions.length})</option>
                {sessions.map((s) => (
                  <option key={s.sesi_id} value={s.sesi_id}>
                    {s.kode_sesi ?? s.sesi_id} · {s.tanggal}
                  </option>
                ))}
              </Select>
              <label htmlFor={slotAttentionId} className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
                <input
                  id={slotAttentionId}
                  type="checkbox"
                  checked={slotAttentionOnly}
                  onChange={(e) => setSlotAttentionOnly(e.target.checked)}
                />
                <span>Hanya kendala / manual</span>
              </label>
            </div>
          </div>

          <ResponsiveDataTable
            caption="Alokasi kursi operasional per sesi dan ruang"
            rows={filteredSlots}
            getRowKey={(sl) => `${sl.sesi_id}::${sl.ruang_id}`}
            columns={[
              {
                key: 'slot',
                header: 'Sesi & Ruang',
                isRowHeader: true,
                render: (sl) => (
                  <div className="text-xs">
                    <p className="font-semibold text-[var(--fg-primary)]">
                      {sl.kode_sesi} · {sl.nama_ruang}
                    </p>
                    <p className="text-[11px] text-[var(--fg-muted)] tabular-nums">
                      {sl.exam_date} · {sl.jam_mulai}–{sl.jam_selesai} ({sl.ruang_id})
                    </p>
                  </div>
                ),
              },
              {
                key: 'capacity',
                header: 'Kapasitas Fisik / Kebutuhan / Alokasi',
                render: (sl) => (
                  <div className="space-y-0.5 text-xs tabular-nums">
                    <p>
                      Fisik <strong>{sl.physical_capacity}</strong> · Butuh <strong>{sl.required_seats}</strong> · Alokasi{' '}
                      <strong>{sl.allocated_seats}</strong>
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={sl.allocation_mode === 'MANUAL' ? 'warning' : 'neutral'}>
                        {sl.allocation_mode === 'MANUAL' ? 'Manual' : 'Otomatis'}
                      </Badge>
                      {sl.over_physical_seats > 0 && (
                        <Badge variant="danger">Kelebihan kapasitas (+{sl.over_physical_seats})</Badge>
                      )}
                      {sl.allocation_deficit_seats > 0 && (
                        <Badge variant="danger">Alokasi kurang (-{sl.allocation_deficit_seats})</Badge>
                      )}
                      {!sl.is_overcapacity && (
                        <span className="text-[11px] text-[var(--fg-muted)]">
                          Sisa fisik: {sl.remaining_physical_seats} kursi
                        </span>
                      )}
                    </div>
                  </div>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (sl) => (
                  <TableActionGroup>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setEditingSlot(sl);
                        setSlotAllocatedSeats(String(sl.allocated_seats));
                        setSlotNotes(sl.notes ?? '');
                      }}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Atur Alokasi</span>
                    </Button>
                  </TableActionGroup>
                ),
              },
            ]}
          />
        </Card>
      )}

      {/* Exam Sessions Registry */}
      {section !== 'rooms' && (
      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <div className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-[var(--brand-primary)]" aria-hidden="true" />
            <div>
              <h2 className="text-[15px] font-semibold text-[var(--fg-primary)]">
                Jadwal Sesi Ujian &amp; Kode Masuk
              </h2>
              <p className="text-xs text-[var(--fg-muted)]">
                Total periode ini: {sessions.length} sesi ({sessions.filter((s) => s.status === 'AKTIF').length} AKTIF · {sessions.filter((s) => s.status === 'DRAFT').length} DRAFT · {sessions.filter((s) => s.status === 'NONAKTIF' || s.status === 'SELESAI').length} nonaktif/selesai).
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <Button type="button" size="xs" variant="outline" onClick={() => setConflictsOpen(true)}>
              <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Periksa Bentrok Jadwal</span>
            </Button>
            {sessionIdFilter !== 'ALL' && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                onClick={() => setSessionIdFilter('ALL')}
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Sesi: {sessionIdFilter} (Tampilkan Semua)</span>
              </Button>
            )}
            <Select
              aria-label="Filter status sesi"
              value={sessionFilter}
              onChange={(e) =>
                setSessionFilter(e.target.value as 'ALL' | 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI')
              }
              className="w-full sm:w-auto sm:min-w-[155px]"
            >
              <option value="ALL">Semua Status Sesi</option>
              <option value="DRAFT">DRAFT</option>
              <option value="AKTIF">AKTIF</option>
              <option value="NONAKTIF">NONAKTIF</option>
              <option value="SELESAI">SELESAI</option>
            </Select>
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={openCreateSessionModal}
              className="whitespace-nowrap shrink-0"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Tambah Jadwal Sesi</span>
            </Button>
          </div>
        </div>

        {displayedSessions.length === 0 && !loading ? (
          <div className="p-5">
            <GuidedEmptyState
              title="Belum ada jadwal sesi ujian"
              explanation="Buat jadwal sesi ujian dengan tanggal, jendela jam 24 WIB, durasi, serta kode masuk 5–6 karakter."
              actionLabel="Buat Jadwal Sesi Pertama"
              onAction={openCreateSessionModal}
            />
          </div>
        ) : (
          <ResponsiveDataTable
            caption="Daftar jadwal sesi ujian"
            rows={displayedSessions}
            getRowKey={(s) => s.sesi_id}
            columns={[
              {
                key: 'nama',
                header: 'Sesi Ujian',
                isRowHeader: true,
                render: (s) => (
                  <div>
                    <p className="font-semibold text-[var(--fg-primary)]">{s.nama_sesi}</p>
                    <p className="font-mono text-[11px] text-[var(--fg-muted)]">{s.sesi_id}</p>
                  </div>
                ),
              },
              {
                key: 'waktu',
                header: 'Tanggal & Jam WIB',
                render: (s) => (
                  <span className="text-xs tabular-nums">
                    {s.tanggal} · {s.jam_mulai}–{s.jam_selesai} ({s.durasi_menit} mnt)
                  </span>
                ),
              },
              {
                key: 'token',
                header: 'Token Masuk',
                render: (s) => (
                  <span className="inline-block rounded bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-xs font-semibold">
                    {s.token}
                  </span>
                ),
              },
              {
                key: 'allocations',
                header: 'Alokasi & Nilai',
                render: (s) => (
                  <div className="text-xs">
                    <p>
                      {s.participant_count} peserta · {s.room_count} ruang · {s.proctor_count} pengawas
                    </p>
                    <p className="text-[11px] text-[var(--fg-muted)]">
                      Tampil nilai: {s.show_score_after_submit ? 'Ya' : 'Sembunyikan'}
                      {s.active_attempt_count > 0 ? ` · ${s.active_attempt_count} sedang ujian` : ''}
                    </p>
                  </div>
                ),
              },
              {
                key: 'status',
                header: 'Status',
                render: (s) => (
                  <Badge
                    variant={
                      s.status === 'AKTIF'
                        ? 'success'
                        : s.status === 'DRAFT'
                          ? 'warning'
                          : s.status === 'SELESAI'
                            ? 'info'
                            : 'neutral'
                    }
                    dot
                  >
                    {s.status}
                  </Badge>
                ),
              },
              {
                key: 'actions',
                header: 'Aksi',
                headerClassName: 'text-right',
                cellClassName: 'text-right',
                render: (s) => (
                  <TableActionGroup>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      aria-label={`Ubah sesi ${s.nama_sesi}`}
                      onClick={() => openEditSessionModal(s)}
                    >
                      {s.active_attempt_count > 0 ? (
                        <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : (
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      <span>Ubah</span>
                    </Button>
                    {s.status !== 'SELESAI' && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        aria-label={`Putar token sesi ${s.nama_sesi}`}
                        disabled={submitting}
                        onClick={confirmedStaffHandler(
                          { kind: 'STATUS', action: 'Putar token sesi ujian', target: s.nama_sesi },
                          () => handleRotateSessionToken(s)
                        )}
                      >
                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Putar Token</span>
                      </Button>
                    )}
                    {s.status !== 'SELESAI' && s.active_attempt_count === 0 && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={`${s.status === 'AKTIF' ? 'Nonaktifkan' : 'Aktifkan'} sesi ${s.nama_sesi}`}
                        disabled={submitting}
                        onClick={confirmedStaffHandler(
                          { kind: 'STATUS', action: `${s.status === 'AKTIF' ? 'Nonaktifkan' : 'Aktifkan'} sesi ujian`, target: s.nama_sesi },
                          () => handleSessionStatus(s, s.status === 'AKTIF' ? 'NONAKTIF' : 'AKTIF')
                        )}
                      >
                        <Power className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{s.status === 'AKTIF' ? 'Nonaktifkan' : 'Aktifkan'}</span>
                      </Button>
                    )}
                    {(s.status === 'AKTIF' || s.status === 'NONAKTIF') && s.active_attempt_count === 0 && (
                      <Button type="button" size="xs" variant="outline" disabled={submitting}
                        aria-label={`Selesaikan sesi ${s.nama_sesi}`}
                        onClick={confirmedStaffHandler({
                          kind: 'STATUS', action: 'Selesaikan sesi ujian', target: s.nama_sesi,
                          consequences: ['Jadwal dikunci dan sesi tidak dapat dibuka kembali.'],
                        }, () => handleSessionStatus(s, 'SELESAI'))}>
                        Selesaikan
                      </Button>
                    )}
                  </TableActionGroup>
                ),
              },
            ]}
          />
        )}
      </Card>
      )}

      {/* Per-Session Operational Allocation Dialog */}
      <NativeDialog
        open={Boolean(editingSlot)}
        onOpenChange={(open) => !open && setEditingSlot(null)}
        title={`Atur Alokasi Kursi — ${editingSlot?.nama_ruang ?? ''}`}
        description={`${editingSlot?.kode_sesi ?? ''} (${editingSlot?.exam_date ?? ''}) · Kapasitas fisik: ${editingSlot?.physical_capacity ?? 0} kursi · Kebutuhan peserta: ${editingSlot?.required_seats ?? 0} siswa.`}
      >
        <div className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={slotSeatsField} requiredMark>
              Alokasi Kursi Operasional (maks {editingSlot?.physical_capacity ?? 0})
            </Label>
            <Input
              id={slotSeatsField}
              type="number"
              min={0}
              max={editingSlot?.physical_capacity ?? 999}
              value={slotAllocatedSeats}
              onChange={(e) => setSlotAllocatedSeats(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={slotNotesField}>Catatan (opsional)</Label>
            <Input
              id={slotNotesField}
              placeholder="Mis. penyesuaian tata letak ruang"
              value={slotNotes}
              onChange={(e) => setSlotNotes(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap justify-between gap-2 pt-2">
            <Button
              type="button"
              variant="secondary"
              loading={submitting}
              onClick={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Pulihkan alokasi kursi otomatis', target: editingSlot?.ruang_id ?? 'Ruang terpilih' }, () => handleSaveSlotAllocation('AUTO'))}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Pulihkan Otomatis</span>
            </Button>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => setEditingSlot(null)}>
                Batal
              </Button>
              <Button
                type="button"
                variant="primary"
                loading={submitting}
                onClick={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Simpan alokasi kursi manual', target: editingSlot?.ruang_id ?? 'Ruang terpilih' }, () => handleSaveSlotAllocation('MANUAL'))}
              >
                Simpan Alokasi Manual
              </Button>
            </div>
          </div>
        </div>
      </NativeDialog>

      {/* Edit Room Dialog */}
      <NativeDialog
        open={Boolean(editingRoom)}
        onOpenChange={(open) => !open && setEditingRoom(null)}
        title={`Kelola Ruang — ${editingRoom?.nama_ruang ?? ''}`}
        description={`Kode ruang ${editingRoom?.ruang_id ?? ''} · ${editingRoom?.assigned_participant_count ?? 0} peserta terpasang.`}
      >
        <form onSubmit={confirmedStaffHandler({ kind: 'EDIT', action: 'Simpan perubahan ruang ujian', target: editRoomName.trim() || editingRoom?.ruang_id || 'Ruang ujian' }, handleUpdateRoom)} className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={eRoomNameField} requiredMark>
              Nama Ruang
            </Label>
            <Input
              id={eRoomNameField}
              required
              value={editRoomName}
              onChange={(e) => setEditRoomName(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={eRoomCapField} requiredMark>
                Kapasitas Kursi
              </Label>
              <Input
                id={eRoomCapField}
                type="number"
                min={0}
                required
                value={editRoomCap}
                onChange={(e) => setEditRoomCap(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={eRoomStatusField}>Status Ruang</Label>
              <Select
                id={eRoomStatusField}
                value={editRoomStatus}
                onChange={(e) => setEditRoomStatus(e.target.value as 'AKTIF' | 'NONAKTIF')}
              >
                <option value="AKTIF">AKTIF</option>
                <option value="NONAKTIF">NONAKTIF</option>
              </Select>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setEditingRoom(null)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Simpan Ruang
            </Button>
          </div>
        </form>
      </NativeDialog>

      <ConsequenceConfirmDialog
        open={Boolean(deleteRoomTarget)}
        onOpenChange={(open) => !open && setDeleteRoomTarget(null)}
        title={`Hapus Ruang ${deleteRoomTarget?.nama_ruang ?? ''}?`}
        summary="Penghapusan ruang hanya diizinkan bila belum ada peserta, pengawas, atau riwayat ujian yang tertaut."
        consequences={[
          'Jika ruang sudah pernah dipakai, sistem akan menolak penghapusan dan menyarankan status NONAKTIF.',
        ]}
        confirmLabel="Hapus Ruang"
        riskTone="destructive"
        onConfirm={() => handleDeleteRoom()}
      />

      {/* Create / Edit Session Dialog */}
      <NativeDialog
        open={sessionModalOpen}
        onOpenChange={setSessionModalOpen}
        title={sessionMode === 'create' ? 'Tambah Jadwal Sesi Ujian' : `Kelola Sesi — ${sNama}`}
        description={
          editingSessionMeta && editingSessionMeta.active_attempt_count > 0
            ? `Perhatian: ${editingSessionMeta.active_attempt_count} peserta sedang mengerjakan pada sesi ini. Tanggal & durasi terkunci.`
            : 'Atur kode sesi, jendela jam 24 WIB, durasi, kode masuk ujian, dan keterbukaan nilai.'
        }
      >
        <form onSubmit={confirmedStaffHandler({ kind: sessionMode === 'create' ? 'CREATE' : 'EDIT', action: sessionMode === 'create' ? 'Simpan sesi ujian baru' : 'Simpan perubahan sesi ujian', target: sNama.trim() || sId.trim() || 'Sesi ujian' }, handleSaveSession)} className="space-y-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={sIdField}>
                Kode Sesi (opsional otomatis)
              </Label>
              <Input
                id={sIdField}
                disabled={sessionMode === 'edit'}
                placeholder="Otomatis (mis. SES-2026-01)"
                value={sId}
                onChange={(e) => setSId(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={sTokenField} requiredMark>
                Kode Masuk Ujian (Token)
              </Label>
              <div className="flex gap-1.5">
                <Input
                  id={sTokenField}
                  required
                  placeholder="Contoh: MLT26A"
                  value={sToken}
                  onChange={(e) => setSToken(e.target.value.toUpperCase())}
                />
                {sessionMode === 'create' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setSToken(generateRandomSessionToken())}
                  >
                    Acak
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={sNamaField} requiredMark>
              Nama Sesi
            </Label>
            <Input
              id={sNamaField}
              required
              placeholder="Contoh: Sesi 1 — Informatika XII"
              value={sNama}
              onChange={(e) => setSNama(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={sTglField} requiredMark>
                Tanggal
              </Label>
              <Input
                id={sTglField}
                type="date"
                required
                disabled={Boolean(editingSessionMeta && editingSessionMeta.active_attempt_count > 0)}
                value={sTanggal}
                onChange={(e) => setSTanggal(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={sMulaiField} requiredMark>
                Jam Mulai (WIB)
              </Label>
              <Input
                id={sMulaiField}
                type="time"
                required
                value={sMulai}
                onChange={(e) => setSMulai(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={sSelesaiField} requiredMark>
                Jam Selesai
              </Label>
              <Input
                id={sSelesaiField}
                type="time"
                required
                value={sSelesai}
                onChange={(e) => setSSelesai(e.target.value)}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={sDurasiField} requiredMark>
                Durasi (Menit)
              </Label>
              <Input
                id={sDurasiField}
                type="number"
                min={1}
                max={600}
                required
                disabled={Boolean(editingSessionMeta && editingSessionMeta.active_attempt_count > 0)}
                value={sDurasi}
                onChange={(e) => setSDurasi(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={sStatusField}>Status Sesi</Label>
              <Select
                id={sStatusField}
                value={sStatus}
                onChange={(e) =>
                  setSStatus(e.target.value as 'DRAFT' | 'AKTIF' | 'NONAKTIF' | 'SELESAI')
                }
              >
                <option value="DRAFT">DRAFT</option>
                <option value="AKTIF">AKTIF</option>
                <option value="NONAKTIF">NONAKTIF</option>
                <option value="SELESAI">SELESAI</option>
              </Select>
            </div>
          </div>

          <label htmlFor={sScoreField} className="flex items-center gap-2 text-xs text-[var(--fg-secondary)]">
            <input
              id={sScoreField}
              type="checkbox"
              checked={sShowScore}
              onChange={(e) => setSShowScore(e.target.checked)}
            />
            <span>Tampilkan skor akhir langsung kepada peserta resmi setelah dikumpulkan.</span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setSessionModalOpen(false)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              <Power className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Simpan Jadwal Sesi</span>
            </Button>
          </div>
        </form>
      </NativeDialog>

      <NativeDialog
        open={Boolean(editingPhysicalRoom)}
        onOpenChange={(open) => !open && setEditingPhysicalRoom(null)}
        title={`Kelola Ruang Fisik — ${editingPhysicalRoom?.nama_ruang_fisik ?? ''}`}
        description={`Kode ${editingPhysicalRoom?.physical_room_id ?? ''} · Kelompok ${editingPhysicalRoom?.group_a_ruang_id ?? 'A'} & ${editingPhysicalRoom?.group_b_ruang_id ?? 'B'}.`}
      >
        <form onSubmit={confirmedStaffHandler({ kind: 'EDIT', action: 'Simpan perubahan ruang fisik', target: ePhysName.trim() || 'Ruang fisik' }, handleSavePhysicalRoomEdit)} className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={physCapNameField} requiredMark>
              Nama Ruang Fisik
            </Label>
            <Input
              id={physCapNameField}
              required
              value={ePhysName}
              onChange={(e) => setEPhysName(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={physCapSeatsField} requiredMark>
                Kapasitas Fisik (Kursi)
              </Label>
              <Input
                id={physCapSeatsField}
                type="number"
                min={1}
                max={200}
                required
                value={ePhysCap}
                onChange={(e) => setEPhysCap(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={physCapStatusField}>Status Kapasitas</Label>
              <Select
                id={physCapStatusField}
                value={ePhysCapStatus}
                onChange={(e) =>
                  setEPhysCapStatus(e.target.value as 'PROVISIONAL_FROM_GROUPS' | 'ADMIN_VERIFIED')
                }
              >
                <option value="ADMIN_VERIFIED">Terkonfirmasi Sekolah</option>
                <option value="PROVISIONAL_FROM_GROUPS">Sementara (dari A+B)</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={physStatusField}>Status Ruang</Label>
              <Select
                id={physStatusField}
                value={ePhysStatus}
                onChange={(e) => setEPhysStatus(e.target.value as 'AKTIF' | 'NONAKTIF')}
              >
                <option value="AKTIF">AKTIF</option>
                <option value="NONAKTIF">NONAKTIF</option>
              </Select>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={physNotesField}>Catatan (opsional)</Label>
            <Input
              id={physNotesField}
              placeholder="Catatan ruang / konfirmasi tata kursi..."
              value={ePhysNotes}
              onChange={(e) => setEPhysNotes(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setEditingPhysicalRoom(null)}>
              Batal
            </Button>
            <Button type="submit" variant="primary" loading={submitting}>
              Simpan Kapasitas Ruang Fisik
            </Button>
          </div>
        </form>
      </NativeDialog>

      <NativeDialog
        open={Boolean(editingPhysSlot)}
        onOpenChange={(open) => !open && setEditingPhysSlot(null)}
        title={`Alokasi Kursi Ruang Fisik — ${editingPhysSlot?.nama_ruang_fisik ?? ''}`}
        description={`${editingPhysSlot?.kode_sesi ?? ''} · Kapasitas fisik ${editingPhysSlot?.physical_capacity ?? 0} kursi · Kebutuhan A+B: ${editingPhysSlot?.required_seats ?? 0} siswa.`}
      >
        <div className="space-y-3.5">
          <div className="space-y-1">
            <Label htmlFor={physSlotSeatsField} requiredMark>
              Alokasi Kursi Ruang Fisik (maks {editingPhysSlot?.physical_capacity ?? 0})
            </Label>
            <Input
              id={physSlotSeatsField}
              type="number"
              min={0}
              max={editingPhysSlot?.physical_capacity ?? 200}
              value={physSlotSeats}
              onChange={(e) => setPhysSlotSeats(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={physSlotNotesField}>Catatan (opsional)</Label>
            <Input
              id={physSlotNotesField}
              placeholder="Penyesuaian jumlah kursi sesi ini..."
              value={physSlotNotes}
              onChange={(e) => setPhysSlotNotes(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap justify-between gap-2 pt-2">
            <Button
              type="button"
              variant="secondary"
              loading={submitting}
              onClick={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Pulihkan alokasi kursi ruang fisik otomatis', target: editingPhysSlot?.physical_room_id ?? 'Ruang fisik terpilih' }, () => handleSavePhysicalSlotAllocation('AUTO'))}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Pulihkan Otomatis</span>
            </Button>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => setEditingPhysSlot(null)}>
                Batal
              </Button>
              <Button
                type="button"
                variant="primary"
                loading={submitting}
                onClick={confirmedStaffHandler({ kind: 'ASSIGN', action: 'Simpan alokasi kursi ruang fisik manual', target: editingPhysSlot?.physical_room_id ?? 'Ruang fisik terpilih' }, () => handleSavePhysicalSlotAllocation('MANUAL'))}
              >
                Simpan Alokasi Manual
              </Button>
            </div>
          </div>
        </div>
      </NativeDialog>
      <ScheduleConflictsDialog open={conflictsOpen} accessToken={accessToken} onClose={() => setConflictsOpen(false)} />

      <NativeDialog
        open={createPhysOpen}
        onOpenChange={setCreatePhysOpen}
        title="Tambah Ruang Fisik Baru"
        description="Buat ruang fisik dengan jumlah kelompok penempatan fleksibel (1–6 kelompok)."
      >
        <form
          onSubmit={confirmedStaffHandler({ kind: 'EDIT', action: 'Tambah ruang fisik baru', target: cpCode || 'Ruang fisik' }, handleCreatePhysicalRoom)}
          className="space-y-3"
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${searchRoomId}-cpcode`} requiredMark>Kode Ruang Fisik</Label>
              <Input id={`${searchRoomId}-cpcode`} required value={cpCode} onChange={(e) => setCpCode(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${searchRoomId}-cpname`} requiredMark>Nama Ruang Fisik</Label>
              <Input id={`${searchRoomId}-cpname`} required value={cpName} onChange={(e) => setCpName(e.target.value)} />
              <Label htmlFor={`${searchRoomId}-cpnumber`} requiredMark>Nomor Ruang</Label>
              <Input id={`${searchRoomId}-cpnumber`} type="number" min={1} max={9999} required value={cpNumber} onChange={(e) => setCpNumber(e.target.value)} />
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${searchRoomId}-cpcap`} requiredMark>Kapasitas Fisik (Kursi)</Label>
              <Input id={`${searchRoomId}-cpcap`} type="number" min={1} max={300} required value={cpCap} onChange={(e) => setCpCap(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${searchRoomId}-cpgrp`} requiredMark>Jumlah Kelompok (1–6)</Label>
              <Select id={`${searchRoomId}-cpgrp`} value={cpGroups} onChange={(e) => setCpGroups(e.target.value)}>
                {['1', '2', '3', '4', '5', '6'].map((n) => (
                  <option key={n} value={n}>{n} kelompok</option>
                ))}
              </Select>
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setCreatePhysOpen(false)}>Batal</Button>
            <Button type="submit" variant="primary" loading={submitting}>Simpan Ruang Fisik</Button>
          </div>
        </form>
      </NativeDialog>

      <NativeDialog
        open={createGroupOpen}
        onOpenChange={setCreateGroupOpen}
        title="Tambah Kelompok Penempatan"
        description="Tambahkan kelompok penempatan baru ke ruang fisik terpilih (slot A–F)."
      >
        <form
          onSubmit={confirmedStaffHandler({ kind: 'EDIT', action: 'Tambah kelompok penempatan', target: cgRuangId || 'Kelompok baru' }, handleCreatePlacementGroup)}
          className="space-y-3"
        >
          <div className="space-y-1">
            <Label htmlFor={`${searchRoomId}-cgphys`} requiredMark>Ruang Fisik Induk</Label>
            <Select id={`${searchRoomId}-cgphys`} value={cgPhysId} onChange={(e) => setCgPhysId(e.target.value)}>
              {physicalRooms.map((pr) => (
                <option key={pr.physical_room_id} value={pr.physical_room_id}>{pr.nama_ruang_fisik} ({pr.physical_room_id})</option>
              ))}
            </Select>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={`${searchRoomId}-cgrid`} requiredMark>Kode Kelompok</Label>
              <Input id={`${searchRoomId}-cgrid`} required value={cgRuangId} onChange={(e) => setCgRuangId(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${searchRoomId}-cgslot`} requiredMark>Slot (A–F)</Label>
              <Select id={`${searchRoomId}-cgslot`} value={cgSlot} onChange={(e) => setCgSlot(e.target.value)}>
                {['A', 'B', 'C', 'D', 'E', 'F'].map((s) => (
                  <option key={s} value={s}>Slot {s}</option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${searchRoomId}-cgcap`} requiredMark>Kapasitas</Label>
              <Input id={`${searchRoomId}-cgcap`} type="number" min={1} max={300} required value={cgCap} onChange={(e) => setCgCap(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${searchRoomId}-cgnm`} requiredMark>Nama Kelompok</Label>
            <Input id={`${searchRoomId}-cgnm`} required placeholder="Contoh: RUANG 1C" value={cgNamaRuang} onChange={(e) => setCgNamaRuang(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setCreateGroupOpen(false)}>Batal</Button>
            <Button type="submit" variant="primary" loading={submitting}>Simpan Kelompok</Button>
          </div>
        </form>
      </NativeDialog>
    </div>
  );
};
