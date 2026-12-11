import React, { Suspense, useEffect, useId, useMemo, useState } from 'react';
import {
  Activity,
  ArrowLeftRight,
  Bell,
  BookOpen,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  DoorOpen,
  FileBarChart2,
  FileSpreadsheet,
  FileText,
  FolderKanban,
  HelpCircle,
  History,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Printer,
  Search,
  Settings,
  ShieldCheck,
  Upload,
  User,
  UserCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { ActionMenu, type ActionMenuItem } from '@/components/patterns/ActionMenu';
import { DataSourceModeBadge } from '@/components/patterns/DataSourceModeBadge';
import { SkipLink } from '@/components/patterns/SkipLink';
import { PwaInstallControl } from '@/components/pwa/PwaInstallControl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { NativeDialog } from '@/components/ui/dialog';
import { NativeSheet } from '@/components/ui/sheet';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';
import { runWithStaffConfirmation } from '@/lib/acx/acxClient';
import { checkLocalPendingOriginState } from '@/lib/examStorage';
import { fetchActiveAnnouncements, type ActiveSchoolAnnouncementItem } from '@/lib/l41Api';
import { clearLastNonExamRoute, recordLastNonExamRoute } from '@/lib/lastNonExamRoute';
import { cn } from '@/lib/utils';
import type { QuickNavEntry } from './QuickNavPaletteDialog';

const LazyRoleHelpSheet = React.lazy(() => import('@/components/help/RoleHelpSheet'));
const LazyChangeOwnPasswordDialog = React.lazy(() =>
  import('@/components/auth/ChangeOwnPasswordDialog').then((m) => ({ default: m.ChangeOwnPasswordDialog }))
);
const LazyQuickNavPaletteDialog = React.lazy(() =>
  import('./QuickNavPaletteDialog').then((m) => ({ default: m.QuickNavPaletteDialog }))
);

export type SidebarMode = 'expanded' | 'collapsed' | 'hidden';
export type UiTextSize = 'normal' | 'large';
export const SIDEBAR_STORAGE_KEY = 'mas-v4-sidebar-mode-v1';
const TEXT_SIZE_PREFIX = 'mas-v4-text-size-v1:';

function makeNoticeReadKey(
  userId: string | undefined,
  role: string | undefined,
  item: ActiveSchoolAnnouncementItem
): string {
  return `mas-v4-ann-dismissed:${userId || 'anon'}:${role || 'GUEST'}:${item.id}:${item.updated_at}`;
}

function readUiTextSize(userId?: string): UiTextSize {
  if (typeof window === 'undefined') return 'normal';
  try {
    return window.localStorage?.getItem(`${TEXT_SIZE_PREFIX}${userId || 'guest'}`) === 'large'
      ? 'large'
      : 'normal';
  } catch {
    return 'normal';
  }
}

export interface SidebarLeaf {
  type: 'link';
  id: string;
  to: string;
  label: string;
  icon: LucideIcon;
  matchPrefixes?: string[];
}

export interface SidebarGroup {
  type: 'group';
  id: string;
  label: string;
  icon: LucideIcon;
  defaultTo: string;
  children: SidebarLeaf[];
}

export type SidebarNode = SidebarLeaf | SidebarGroup;

function readInitialSidebarMode(): SidebarMode {
  if (typeof window === 'undefined') return 'expanded';
  try {
    const saved = window.localStorage?.getItem(SIDEBAR_STORAGE_KEY);
    if (saved === 'expanded' || saved === 'collapsed' || saved === 'hidden') {
      return saved;
    }
  } catch {
    // ignore storage restriction
  }
  return window.innerWidth >= 1024 ? 'expanded' : 'collapsed';
}

function buildRoleNavigationNodes(role: string | undefined): SidebarNode[] {
  if (role === 'ADMIN') {
    return [
      {
        type: 'link',
        id: 'admin-beranda',
        to: '/admin/beranda',
        label: 'Beranda',
        icon: LayoutDashboard,
        matchPrefixes: ['/admin/beranda', '/admin/persiapan'],
      },
      {
        type: 'group',
        id: 'admin-ujian',
        label: 'Manajemen Ujian',
        icon: CalendarClock,
        defaultTo: '/admin/ujian',
        children: [
          { type: 'link', id: 'admin-ujian-list', to: '/admin/ujian', label: 'Daftar Ujian', icon: ClipboardCheck },
          { type: 'link', id: 'admin-ujian-create', to: '/admin/ujian/buat', label: 'Buat Ujian', icon: CalendarClock },
        ],
      },
      {
        type: 'group',
        id: 'admin-pengguna',
        label: 'Data Pengguna',
        icon: Users,
        defaultTo: '/admin/pengguna/siswa',
        children: [
          {
            type: 'link',
            id: 'admin-users-siswa',
            to: '/admin/pengguna/siswa',
            label: 'Daftar Siswa',
            icon: Users,
          },
          {
            type: 'link',
            id: 'admin-users-staf',
            to: '/admin/pengguna/guru-pengawas',
            label: 'Guru & Pengawas',
            icon: UserCheck,
          },
          {
            type: 'link',
            id: 'admin-users-admin',
            to: '/admin/pengguna/admin',
            label: 'Admin',
            icon: ShieldCheck,
          },
          {
            type: 'link',
            id: 'admin-users-aktivasi',
            to: '/admin/pengguna/aktivasi',
            label: 'Aktivasi & Reset',
            icon: KeyRound,
          },
          {
            type: 'link',
            id: 'admin-users-impor',
            to: '/admin/pengguna/impor',
            label: 'Impor & Rekonsiliasi',
            icon: Upload,
          },
        ],
      },
      {
        type: 'group',
        id: 'admin-akademik',
        label: 'Akademik & Soal',
        icon: BookOpen,
        defaultTo: '/admin/paket-soal',
        children: [
          {
            type: 'link',
            id: 'admin-paket-soal',
            to: '/admin/paket-soal',
            label: 'Paket Soal',
            icon: BookOpen,
          },
          {
            type: 'link',
            id: 'admin-bank-soal',
            to: '/admin/bank-soal',
            label: 'Bank Soal',
            icon: FileText,
          },
        ],
      },
      {
        type: 'group',
        id: 'admin-persiapan',
        label: 'Persiapan Ujian',
        icon: FolderKanban,
        defaultTo: '/admin/ruang',
        children: [
          {
            type: 'link',
            id: 'admin-kesiapan',
            to: '/admin/kesiapan',
            label: 'Kesiapan Ujian',
            icon: FolderKanban,
          },
          {
            type: 'link',
            id: 'admin-ruang',
            to: '/admin/ruang',
            label: 'Ruang Ujian',
            icon: DoorOpen,
          },
          {
            type: 'link',
            id: 'admin-sesi',
            to: '/admin/sesi',
            label: 'Sesi & Jadwal',
            icon: CalendarClock,
          },
          {
            type: 'link',
            id: 'admin-peserta',
            to: '/admin/peserta',
            label: 'Peserta Ujian',
            icon: Users,
          },
          {
            type: 'link',
            id: 'admin-penugasan',
            to: '/admin/penugasan-pengawas',
            label: 'Penugasan Pengawas',
            icon: UserCheck,
          },
        ],
      },
      {
        type: 'group',
        id: 'admin-pelaksanaan',
        label: 'Pelaksanaan',
        icon: ClipboardCheck,
        defaultTo: '/admin/monitoring',
        children: [
          {
            type: 'link',
            id: 'admin-monitoring',
            to: '/admin/monitoring',
            label: 'Monitoring Live',
            icon: ClipboardCheck,
            matchPrefixes: ['/admin/monitoring', '/admin/pelaksanaan'],
          },
          {
            type: 'link',
            id: 'admin-dokumen',
            to: '/admin/dokumen',
            label: 'Cetak Dokumen',
            icon: Printer,
          },
        ],
      },
      {
        type: 'group',
        id: 'admin-laporan',
        label: 'Hasil & Laporan',
        icon: FileBarChart2,
        defaultTo: '/admin/hasil',
        children: [
          {
            type: 'link',
            id: 'admin-hasil',
            to: '/admin/hasil',
            label: 'Nilai & Hasil',
            icon: FileBarChart2,
          },
          {
            type: 'link',
            id: 'admin-ekspor',
            to: '/admin/ekspor',
            label: 'Ekspor Excel',
            icon: FileSpreadsheet,
          },
          {
            type: 'link',
            id: 'admin-audit',
            to: '/admin/audit',
            label: 'Log Audit',
            icon: History,
          },
        ],
      },
      {
        type: 'group',
        id: 'admin-sistem',
        defaultTo: '/admin/pengaturan',
        label: 'Sistem & Pengaturan',
        icon: Settings,
        children: [
          { type: 'link', id: 'admin-pengaturan', to: '/admin/pengaturan', label: 'Identitas Sekolah', icon: Settings },
          { type: 'link', id: 'admin-kesehatan', to: '/admin/kesehatan', label: 'Kesehatan Server', icon: Activity },
        ],
      },
    ];
  }

  if (role === 'GURU') {
    return [
      {
        type: 'link',
        id: 'guru-beranda',
        to: '/guru/beranda',
        label: 'Beranda Guru',
        icon: LayoutDashboard,
        matchPrefixes: ['/guru/beranda', '/guru'],
      },
      { type: 'link', id: 'guru-ujian', to: '/guru/ujian', label: 'Ujian Saya', icon: CalendarClock },
      {
        type: 'link',
        id: 'guru-paket',
        to: '/guru/paket-soal',
        label: 'Paket Soal',
        icon: BookOpen,
      },
      {
        type: 'link',
        id: 'guru-bank',
        to: '/guru/bank-soal',
        label: 'Bank Soal',
        icon: FileText,
      },
      {
        type: 'link',
        id: 'guru-hasil',
        to: '/guru/hasil',
        label: 'Hasil & Analisis',
        icon: FileBarChart2,
      },
    ];
  }

  if (role === 'PENGAWAS') {
    return [
      {
        type: 'link',
        id: 'pengawas-ruang',
        to: '/pengawas/ruang',
        label: 'Ruang Ujian',
        icon: ClipboardCheck,
        matchPrefixes: ['/pengawas/ruang', '/pengawas'],
      },
      {
        type: 'link',
        id: 'pengawas-token',
        to: '/pengawas/token',
        label: 'Kode Pengawas',
        icon: KeyRound,
      },
    ];
  }

  return [];
}

function isLeafPathActive(pathname: string, leaf: SidebarLeaf): boolean {
  if (pathname === leaf.to) return true;
  if (leaf.matchPrefixes?.includes(pathname)) return true;
  return false;
}

const ShellContext = React.createContext(false);

export const RoleShell: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const mounted = React.useContext(ShellContext);
  return mounted ? <>{children}</> : (
    <ShellContext.Provider value={true}><RoleShellLayout>{children}</RoleShellLayout></ShellContext.Provider>
  );
};

const RoleShellLayout: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { session, authState, switchStaffRole, logout } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();
  const location = useLocation();

  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(() => readInitialSidebarMode());
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [quickNavOpen, setQuickNavOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [switchingRole, setSwitchingRole] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [textSize, setTextSize] = useState<UiTextSize>(() => readUiTextSize(session?.userId));
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [notifLoading, setNotifLoading] = useState(false);
  const [notifError, setNotifError] = useState<string | null>(null);
  const [notifItems, setNotifItems] = useState<ActiveSchoolAnnouncementItem[]>([]);
  const [readVersion, setReadVersion] = useState(0);

  const sidebarId = useId();
  const isExamWorkspace = location.pathname.startsWith('/siswa/ujian');

  useEffect(() => {
    setTextSize(readUiTextSize(session?.userId));
  }, [session?.userId]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.uiTextSize = isExamWorkspace ? 'normal' : textSize;
  }, [isExamWorkspace, textSize]);

  useEffect(() => {
    if (!session?.userId || session.mustChangePassword || isExamWorkspace) return;
    recordLastNonExamRoute(session.userId, session.role, `${location.pathname}${location.search}`);
  }, [isExamWorkspace, location.pathname, location.search, session?.mustChangePassword, session?.role, session?.userId]);

  const updateTextSize = (next: UiTextSize) => {
    setTextSize(next);
    try {
      window.localStorage?.setItem(`${TEXT_SIZE_PREFIX}${session?.userId || 'guest'}`, next);
    } catch {
      // ignore storage errors
    }
  };

  const openNotificationCenter = () => {
    setNotificationsOpen(true);
    if (!session?.accessToken) return;
    setNotifLoading(true);
    setNotifError(null);
    void fetchActiveAnnouncements(session.accessToken)
      .then((res) => setNotifItems(res.enabled ? res.items : []))
      .catch(() => setNotifError('Belum dapat memuat daftar pemberitahuan sekolah saat ini.'))
      .finally(() => setNotifLoading(false));
  };

  const isNoticeRead = (item: ActiveSchoolAnnouncementItem): boolean => {
    void readVersion;
    if (typeof window === 'undefined') return false;
    try {
      return window.localStorage?.getItem(makeNoticeReadKey(session?.userId, session?.role, item)) === '1';
    } catch {
      return false;
    }
  };

  const setNoticeRead = (item: ActiveSchoolAnnouncementItem, read: boolean) => {
    if (typeof window !== 'undefined') {
      try {
        const key = makeNoticeReadKey(session?.userId, session?.role, item);
        if (read) window.localStorage?.setItem(key, '1');
        else window.localStorage?.removeItem(key);
      } catch {
        // ignore storage errors
      }
    }
    setReadVersion((v) => v + 1);
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onSync = (ev: Event) => {
      const detail = (ev as CustomEvent<{ syncing?: boolean }>).detail;
      setIsSyncing(Boolean(detail?.syncing));
    };
    window.addEventListener('mas:sync-activity', onSync);
    return () => window.removeEventListener('mas:sync-activity', onSync);
  }, []);

  const updateSidebarMode = (next: SidebarMode) => {
    setSidebarMode(next);
    try {
      window.localStorage?.setItem(SIDEBAR_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  const navNodes = useMemo(() => {
    if (!session || session.mustChangePassword) return [];
    if (session.role === 'SISWA' || session.role === 'STUDENT_PORTAL') return [];
    return buildRoleNavigationNodes(session.role);
  }, [session]);

  const showSidebar = navNodes.length > 0;

  const quickNavEntries = useMemo<QuickNavEntry[]>(() => {
    const out: QuickNavEntry[] = [];
    for (const node of navNodes) {
      if (node.type === 'link') {
        out.push({
          id: node.id,
          label: node.label,
          groupLabel: 'Utama',
          to: node.to,
          keywords: node.matchPrefixes?.join(' '),
        });
      } else {
        for (const child of node.children) {
          out.push({
            id: child.id,
            label: child.label,
            groupLabel: node.label,
            to: child.to,
            keywords: child.matchPrefixes?.join(' '),
          });
        }
      }
    }
    return out;
  }, [navNodes]);

  useEffect(() => {
    if (typeof window === 'undefined' || isExamWorkspace || quickNavEntries.length === 0) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229 || ev.defaultPrevented) return;
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        setQuickNavOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isExamWorkspace, quickNavEntries.length]);

  const activeGroupIds = useMemo(() => {
    const activeSet = new Set<string>();
    for (const node of navNodes) {
      if (node.type === 'group') {
        if (node.children.some((c) => isLeafPathActive(location.pathname, c))) {
          activeSet.add(node.id);
        }
      }
    }
    if (activeSet.size === 0 && navNodes.some((n) => n.type === 'group' && n.id === 'admin-persiapan')) {
      activeSet.add('admin-persiapan');
    }
    return activeSet;
  }, [navNodes, location.pathname]);

  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const gid of activeGroupIds) {
      initial[gid] = true;
    }
    return initial;
  });

  useEffect(() => {
    setOpenGroups((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const gid of activeGroupIds) {
        if (!next[gid]) {
          next[gid] = true;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeGroupIds]);

  const hasEffectiveTeacherScope =
    Boolean(session?.isTeacher) &&
    (Boolean(session?.assignedMapel?.includes('*')) || (session?.assignedMapel?.length ?? 0) > 0);

  const canSwitchStaffRole =
    Boolean(session) &&
    !session?.mustChangePassword &&
    (session?.role === 'GURU' || session?.role === 'PENGAWAS') &&
    Boolean(session?.isProctor && hasEffectiveTeacherScope);


  const handleStaffRoleSwitch = async () => {
    if (!session || switchingRole) return;
    const nextRole: 'GURU' | 'PENGAWAS' = session.role === 'GURU' ? 'PENGAWAS' : 'GURU';
    await runWithStaffConfirmation(
      {
        kind: 'EDIT',
        action: nextRole === 'GURU' ? 'Beralih ke Mode Guru' : 'Beralih ke Mode Pengawas',
        target: 'Peran aktif sesi staf Anda',
        confirmLabel: nextRole === 'GURU' ? 'Ya, buka Mode Guru' : 'Ya, buka Mode Pengawas',
        consequences: [
          nextRole === 'GURU'
            ? 'Hak akses aktif beralih ke Mode Guru (kelola paket soal dan bank soal mapel resmi Anda).'
            : 'Hak akses aktif beralih ke Mode Pengawas (pemantauan ruang ujian dan penerbitan kode buka blokir).',
          'Perubahan peran dicatat di log audit server dan dapat dialihkan kembali kapan saja sesuai penugasan.',
        ],
      },
      async () => {
        setSwitchingRole(true);
        try {
          const resolved = await switchStaffRole(nextRole);
          navigate(resolved === 'GURU' ? '/guru' : '/pengawas/ruang');
        } catch {
          // AuthContext preserves current role cleanly
        } finally {
          setSwitchingRole(false);
        }
      }
    );
  };

  const handleLogout = async () => {
    try {
      const pending = await checkLocalPendingOriginState();
      if (
        pending.hasPendingUnsyncedAnswers &&
        typeof window !== 'undefined' &&
        typeof window.confirm === 'function'
      ) {
        const confirmed = window.confirm(
          `Masih ada ${pending.unsyncedAnswerCount} jawaban ujian lokal yang belum tersinkron ke server. Keluar sekarang akan membersihkan cache lokal. Lanjutkan keluar?`
        );
        if (!confirmed) return;
      }
    } catch {
      // Proceed cleanly if IndexedDB check is unavailable
    }
    clearLastNonExamRoute(session?.userId, session?.role);
    logout();
    navigate('/login');
  };

  const openSettings = () => {
    setSettingsOpen(true);
  };

  const toggleGroup = (groupId: string) => {
    setOpenGroups((prev) => ({
      ...prev,
      [groupId]: !(prev[groupId] ?? activeGroupIds.has(groupId)),
    }));
  };

  const accountMenuItems: ActionMenuItem[] = [
    ...(canSwitchStaffRole
      ? [
          {
            id: 'switch-role',
            label: session?.role === 'GURU' ? 'Beralih ke Mode Pengawas' : 'Beralih ke Mode Guru',
            icon: <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />,
            onSelect: () => void handleStaffRoleSwitch(),
          },
        ]
      : []),
    ...(session?.mode === 'INSFORGE_LIVE' && !session?.mustChangePassword
      ? [
          {
            id: 'change-password',
            label: 'Ubah Kata Sandi',
            icon: <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />,
            onSelect: () => setChangePasswordOpen(true),
          },
        ]
      : []),
    {
      id: 'profile', label: 'Profil saya', icon: <User className="h-3.5 w-3.5" />, onSelect: openSettings,
    },
    {
      id: 'help', label: 'Panduan sesuai peran', onSelect: () => setHelpOpen(true),
    },
    {
      id: 'logout',
      label: t.logout,
      icon: <LogOut className="h-3.5 w-3.5" aria-hidden="true" />,
      tone: 'danger',
      onSelect: handleLogout,
    },
  ];

  const renderNavTree = (isRailCollapsed: boolean, inMobileDrawer: boolean) => (
    <nav aria-label="Navigasi utama peran" className="space-y-1.5">
      <ul className="space-y-1">
        {navNodes.map((node) => {
          if (node.type === 'link') {
            const Icon = node.icon;
            const active =
              node.to === '/guru/beranda'
                ? location.pathname === '/guru' || location.pathname === '/guru/beranda'
                : node.to === '/pengawas/ruang'
                  ? location.pathname === '/pengawas' || location.pathname === '/pengawas/ruang'
                  : isLeafPathActive(location.pathname, node);
            return (
              <li key={node.id}>
                <NavLink
                  to={node.to}
                  aria-current={active ? 'page' : undefined}
                  aria-label={isRailCollapsed ? node.label : undefined}
                  title={isRailCollapsed ? node.label : undefined}
                  onClick={() => {
                    if (inMobileDrawer) setMobileNavOpen(false);
                  }}
                  className={cn(
                    'flex min-h-[42px] items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors',
                    isRailCollapsed && !inMobileDrawer ? 'justify-center px-2' : 'justify-start',
                    active
                      ? 'bg-[var(--brand-tint)] font-semibold text-[var(--brand-primary)]'
                      : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]'
                  )}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {(!isRailCollapsed || inMobileDrawer) && (
                    <span className="min-w-0 break-words text-left">{node.label}</span>
                  )}
                </NavLink>
              </li>
            );
          }

          const GroupIcon = node.icon;
          const groupHasActive = node.children.some((c) => isLeafPathActive(location.pathname, c));
          const isGroupOpen = openGroups[node.id] ?? groupHasActive;
          const groupPanelId = `${sidebarId}-${node.id}`;

          if (isRailCollapsed && !inMobileDrawer) {
            return (
              <li key={node.id}>
                <button
                  type="button"
                  aria-label={`${node.label} — buka submenu`}
                  aria-expanded={false}
                  title={node.label}
                  onClick={() => {
                    updateSidebarMode('expanded');
                    setOpenGroups((prev) => ({ ...prev, [node.id]: true }));
                  }}
                  className={cn(
                    'flex min-h-[42px] w-full items-center justify-center rounded-lg px-2 py-2 transition-colors',
                    groupHasActive
                      ? 'bg-[var(--brand-tint)] text-[var(--brand-primary)]'
                      : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]'
                  )}
                >
                  <GroupIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                </button>
              </li>
            );
          }

          return (
            <li key={node.id} className="space-y-0.5">
              <button
                type="button"
                aria-expanded={isGroupOpen}
                aria-controls={groupPanelId}
                onClick={() => toggleGroup(node.id)}
                className={cn(
                  'flex min-h-[42px] w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium transition-colors',
                  groupHasActive
                    ? 'text-[var(--fg-primary)] font-semibold'
                    : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]'
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <GroupIcon
                    className={cn(
                      'h-4 w-4 shrink-0',
                      groupHasActive ? 'text-[var(--brand-primary)]' : 'text-[var(--fg-muted)]'
                    )}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 break-words text-left">{node.label}</span>
                </span>
                {isGroupOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--fg-muted)]" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--fg-muted)]" aria-hidden="true" />
                )}
              </button>

              {isGroupOpen && (
                <ul id={groupPanelId} className="ml-3 space-y-0.5 border-l border-[var(--border-subtle)] pl-2.5">
                  {node.children.map((child) => {
                    const ChildIcon = child.icon;
                    const childActive = isLeafPathActive(location.pathname, child);
                    return (
                      <li key={child.id}>
                        <NavLink
                          to={child.to}
                          aria-current={childActive ? 'page' : undefined}
                          onClick={() => {
                            if (inMobileDrawer) setMobileNavOpen(false);
                          }}
                          className={cn(
                            'flex min-h-[38px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors',
                            childActive
                              ? 'bg-[var(--brand-tint)] font-semibold text-[var(--brand-primary)]'
                              : 'text-[var(--fg-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--fg-primary)]'
                          )}
                        >
                          <ChildIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span className="min-w-0 break-words text-left">{child.label}</span>
                        </NavLink>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );

  const cycleSidebarFromHeader = () => {
    if (sidebarMode === 'hidden') {
      updateSidebarMode('expanded');
    } else if (sidebarMode === 'expanded') {
      updateSidebarMode('collapsed');
    } else {
      updateSidebarMode('expanded');
    }
  };

  return (
    <div className="min-h-[100dvh] bg-[var(--bg-canvas)] text-[var(--fg-primary)]">
      <SkipLink label={t.skipToMain} />

      <div className={cn('flex min-h-[100dvh] w-full', showSidebar ? 'flex-row' : 'flex-col')}>
        {showSidebar && sidebarMode !== 'hidden' && (
          <aside
            id="desktop-app-sidebar"
            data-sidebar-mode={sidebarMode}
            className={cn(
              'no-print hidden shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] md:sticky md:top-0 md:flex md:h-[100dvh] transition-[width] duration-150',
              sidebarMode === 'expanded'
                ? 'w-[var(--mas-sidebar-expanded-width)]'
                : 'w-[var(--mas-sidebar-collapsed-width)]'
            )}
          >
            <div
              className={cn(
                'flex h-[52px] shrink-0 items-center border-b border-[var(--border-subtle)] px-3',
                sidebarMode === 'expanded' ? 'justify-between gap-2' : 'justify-center'
              )}
            >
              {sidebarMode === 'expanded' && (
                <div className="flex min-w-0 items-center gap-2">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
                    <img
                      src="/icons/sman1mlati-logo-original.png"
                      alt="Logo SMA Negeri 1 Mlati"
                      width={28}
                      height={28}
                      className="h-full w-auto object-contain"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="whitespace-nowrap text-xs font-bold leading-tight text-[var(--fg-primary)]">
                      {t.appName}
                    </p>
                    <p className="truncate text-[11px] text-[var(--fg-muted)]">
                      {session ? t.roleLabels[session.role] : ''}
                    </p>
                  </div>
                </div>
              )}

              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={sidebarMode === 'expanded' ? 'Ciutkan sidebar' : 'Perluas sidebar'}
                title={sidebarMode === 'expanded' ? 'Ciutkan sidebar' : 'Perluas sidebar'}
                onClick={() => updateSidebarMode(sidebarMode === 'expanded' ? 'collapsed' : 'expanded')}
              >
                {sidebarMode === 'expanded' ? (
                  <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
                )}
              </Button>
            </div>

            <div className="mas-sidebar-scroll flex-1 overflow-y-auto px-2 py-2.5">
              {renderNavTree(sidebarMode === 'collapsed', false)}
            </div>

            <div className="border-t border-[var(--border-subtle)] p-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Sembunyikan sidebar"
                title="Sembunyikan sidebar"
                onClick={() => updateSidebarMode('hidden')}
                className={cn(
                  'w-full text-xs text-[var(--fg-secondary)]',
                  sidebarMode === 'expanded' ? 'justify-start' : 'justify-center px-2'
                )}
              >
                <PanelLeftClose className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {sidebarMode === 'expanded' && <span>Sembunyikan Sidebar</span>}
              </Button>
            </div>
          </aside>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="no-print sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div
              className={cn(
                'flex min-h-[52px] items-center justify-between gap-2 px-2.5 sm:px-5',
                !showSidebar && 'mx-auto w-full max-w-[1280px]'
              )}
            >
              <div className="flex min-w-0 items-center gap-2">
                {showSidebar && (
                  <>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="min-h-[44px] min-w-[44px] shrink-0 md:hidden"
                      aria-label="Buka menu navigasi"
                      aria-expanded={mobileNavOpen}
                      aria-controls="mobile-nav-drawer"
                      onClick={() => setMobileNavOpen(true)}
                    >
                      <Menu className="h-4 w-4" aria-hidden="true" />
                    </Button>

                    {sidebarMode === 'hidden' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="hidden shrink-0 md:inline-flex"
                        aria-label="Tampilkan sidebar"
                        aria-expanded={false}
                        aria-controls="desktop-app-sidebar"
                        onClick={cycleSidebarFromHeader}
                      >
                        <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
                        <span className="hidden lg:inline">Tampilkan sidebar</span>
                      </Button>
                    )}
                  </>
                )}

                {(!showSidebar || sidebarMode !== 'expanded') && (
                  <div
                    className={cn(
                      'h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 shadow-xs',
                      showSidebar ? 'hidden sm:flex' : 'flex'
                    )}
                  >
                    <img
                      src="/icons/sman1mlati-logo-original.png"
                      alt="Logo SMA Negeri 1 Mlati"
                      width={28}
                      height={28}
                      className="h-full w-auto object-contain"
                    />
                  </div>
                )}

                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold tracking-tight text-[var(--fg-primary)]">
                    {showSidebar ? (
                      <>
                        <span className={sidebarMode === 'expanded' ? 'md:hidden' : undefined}>{t.appName}</span>
                        {sidebarMode === 'expanded' && (
                          <span className="hidden text-xs font-medium text-[var(--fg-secondary)] md:inline">
                            {t.schoolName}
                          </span>
                        )}
                      </>
                    ) : (
                      t.appName
                    )}
                  </p>
                  {!showSidebar && (
                    <p className="hidden truncate text-[11px] text-[var(--fg-muted)] sm:block">
                      {t.schoolName}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
                {quickNavEntries.length > 0 && !isExamWorkspace && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-keyshortcuts="Control+K Meta+K"
                    onClick={() => setQuickNavOpen(true)}
                    className="shrink-0 whitespace-nowrap"
                  >
                    <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="sr-only md:not-sr-only md:inline">Cari Menu</span>
                    <kbd className="hidden rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1 py-0.5 font-mono text-[10px] text-[var(--fg-muted)] lg:inline">
                      Ctrl+K
                    </kbd>
                  </Button>
                )}

                {session && !session.mustChangePassword && !isExamWorkspace && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label="Buka pusat notifikasi"
                      onClick={openNotificationCenter}
                      className="shrink-0 whitespace-nowrap"
                    >
                      <Bell className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="hidden lg:inline">Notifikasi</span>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label="Buka pusat bantuan"
                      onClick={() => setHelpOpen(true)}
                      className="shrink-0 whitespace-nowrap"
                    >
                      <HelpCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="hidden lg:inline">Bantuan</span>
                    </Button>
                  </>
                )}

                {showSidebar && !isExamWorkspace && (
                  <PwaInstallControl variant="compact" className="hidden xl:inline-flex" />
                )}

                <div className="hidden sm:inline-flex">
                  <DataSourceModeBadge
                    source="INSFORGE_LIVE"
                    label={t.liveConnectedBadge}
                    isSyncing={isSyncing}
                    isExpired={!session}
                    authState={authState}
                  />
                </div>

                {canSwitchStaffRole && (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={switchingRole}
                    onClick={() => void handleStaffRoleSwitch()}
                    className="shrink-0 whitespace-nowrap"
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="sm:hidden">
                      {session?.role === 'GURU' ? 'Pengawas' : 'Guru'}
                    </span>
                    <span className="hidden sm:inline">
                      {session?.role === 'GURU' ? 'Mode Pengawas' : 'Mode Guru'}
                    </span>
                  </Button>
                )}

                {session ? (
                  <ActionMenu
                    triggerLabel={`Akun ${session.displayName}`}
                    triggerText={session.displayName}
                    variant="outline"
                    size="sm"
                    className="max-w-[96px] sm:max-w-[220px]"
                    items={accountMenuItems}
                  />
                ) : null}
              </div>
            </div>
          </header>

          {location.pathname === '/siswa' && (session?.role === 'SISWA' || session?.role === 'STUDENT_PORTAL') && (
            <nav
              aria-label="Navigasi siswa"
              className="grid grid-cols-4 border-b border-[var(--border)] bg-white text-center text-xs font-semibold md:hidden"
            >
              <a className="grid min-h-11 place-items-center" href="#main-content">Beranda</a>
              <a className="grid min-h-11 place-items-center" href="#official-exams-heading">Jadwal</a>
              <a className="grid min-h-11 place-items-center" href="#practice-history-heading">Hasil</a>
              <button type="button" className="min-h-11" onClick={openSettings}>Akun</button>
            </nav>
          )}

          <main
            id="main-content"
            className={cn(
              'w-full flex-1 px-3 py-4 sm:px-5 sm:py-5',
              showSidebar ? 'mx-auto max-w-[1440px]' : 'mx-auto max-w-[1280px]'
            )}
          >
            {children}
          </main>
        </div>
      </div>

      {showSidebar && (
        <NativeSheet
          open={mobileNavOpen}
          onOpenChange={setMobileNavOpen}
          side="left"
          title={
            session?.role === 'ADMIN'
              ? 'Menu Administrasi'
              : session?.role === 'GURU'
                ? 'Menu Guru'
                : 'Menu Pengawas'
          }
        >
          <div id="mobile-nav-drawer" className="space-y-4">
            {session && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-xs">
                <div className="min-w-0">
                  <p className="truncate font-semibold text-[var(--fg-primary)]">{session.displayName}</p>
                  <p className="mt-0.5 text-[var(--fg-secondary)]">{session.linkedEntityId}</p>
                </div>
                <DataSourceModeBadge
                  source="INSFORGE_LIVE"
                  label={t.liveConnectedBadge}
                  isSyncing={isSyncing}
                  isExpired={!session}
                  authState={authState}
                />
              </div>
            )}
            {renderNavTree(false, true)}
          </div>
        </NativeSheet>
      )}

      <NativeDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        title="Profil saya"
        closedBy="any"
      >
        {session && (
          <div className="space-y-4">
            <dl className="space-y-2 break-words text-sm">
              <dt className="text-[var(--fg-muted)]">Nama akun</dt><dd className="font-semibold">{session.displayName}</dd>
              <dt>Peran</dt><dd>{t.roleLabels[session.role]}</dd>
              {(session.role === 'SISWA' || session.role === 'STUDENT_PORTAL') && <>
                <dt>NIS</dt><dd>{session.studentNis || 'Belum tersedia'}</dd><dt>Kelas</dt><dd>{session.kelas || 'Belum tersedia'}</dd>
              </>}
              <dt>Sekolah</dt><dd>{t.schoolName}</dd>
            </dl>
            <div className="border-t border-[var(--border-subtle)] pt-3">
              <p className="text-xs font-semibold text-[var(--fg-primary)]">Ukuran Teks Antarmuka (Non-Ujian)</p>
              <p className="mt-0.5 text-[11px] text-[var(--fg-muted)]">
                Disimpan khusus untuk akun Anda di perangkat ini. Layar ujian tetap memakai pengatur huruf A-/A+ tersendiri.
              </p>
              <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Pilih ukuran teks antarmuka">
                <Button
                  type="button"
                  size="sm"
                  variant={textSize === 'normal' ? 'primary' : 'outline'}
                  aria-pressed={textSize === 'normal'}
                  onClick={() => updateTextSize('normal')}
                >
                  Normal (100%)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={textSize === 'large' ? 'primary' : 'outline'}
                  aria-pressed={textSize === 'large'}
                  onClick={() => updateTextSize('large')}
                >
                  Besar (112%)
                </Button>
              </div>
            </div>
          </div>
        )}
      </NativeDialog>
      <NativeDialog
        open={notificationsOpen}
        onOpenChange={setNotificationsOpen}
        title="Pusat Notifikasi Sekolah"
        description="Daftar pengumuman resmi aktif beserta status baca per akun."
        closedBy="any"
      >
        <div className="space-y-3 text-xs">
          {notifLoading ? (
            <p className="text-[var(--fg-secondary)]">Memuat pemberitahuan terbaru…</p>
          ) : notifError ? (
            <p className="text-[var(--status-danger)]">{notifError}</p>
          ) : notifItems.length === 0 ? (
            <p className="text-[var(--fg-secondary)]">Belum ada pengumuman aktif dari panitia sekolah saat ini.</p>
          ) : (
            <ul className="max-h-80 space-y-2 overflow-auto">
              {notifItems.map((item) => {
                const alreadyRead = isNoticeRead(item);
                return (
                  <li key={item.id} className="rounded-lg border border-[var(--border-subtle)] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="font-semibold text-[var(--fg-primary)]">{item.title}</p>
                      <Badge variant={alreadyRead ? 'neutral' : 'info'}>
                        {alreadyRead ? 'Sudah dibaca' : 'Belum dibaca'}
                      </Badge>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-[var(--fg-secondary)]">{item.body_text}</p>
                    <div className="mt-2 flex justify-end">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => setNoticeRead(item, !alreadyRead)}
                      >
                        {alreadyRead ? 'Tampilkan Lagi di Beranda' : 'Tandai Sudah Dibaca'}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </NativeDialog>
      {changePasswordOpen && (
        <Suspense fallback={null}>
          <LazyChangeOwnPasswordDialog open={changePasswordOpen} onOpenChange={setChangePasswordOpen} />
        </Suspense>
      )}
      {quickNavOpen && !isExamWorkspace && quickNavEntries.length > 0 && (
        <Suspense fallback={null}>
          <LazyQuickNavPaletteDialog
            open={quickNavOpen}
            onOpenChange={setQuickNavOpen}
            entries={quickNavEntries}
            userId={session?.userId}
            role={session?.role}
            onNavigate={(to) => navigate(to)}
          />
        </Suspense>
      )}
      {helpOpen && !isExamWorkspace && session && !session.mustChangePassword && (
        <Suspense fallback={null}>
          <LazyRoleHelpSheet open={helpOpen} onOpenChange={setHelpOpen} role={session.role} />
        </Suspense>
      )}
    </div>
  );
};
