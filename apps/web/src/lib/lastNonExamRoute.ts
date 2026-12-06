import type { UserRole } from '@/types/domain';

const KEY_PREFIX = 'mas-v4-last-route-v1:';
const EXCLUDED_EXACT = new Set(['/', '/login', '/ubah-sandi-awal', '/akses-ditolak', '/siswa/ujian']);

export function getDefaultHomeRoute(role: UserRole): string {
  if (role === 'ADMIN') return '/admin/beranda';
  if (role === 'GURU') return '/guru';
  if (role === 'PENGAWAS') return '/pengawas/ruang';
  return '/siswa';
}

export function isAllowedLastNonExamRoute(role: UserRole, rawPath: string): boolean {
  const path = rawPath.split('?')[0]?.trim() ?? '';
  if (!path || !path.startsWith('/') || path.startsWith('//')) return false;
  if (EXCLUDED_EXACT.has(path) || path.startsWith('/siswa/ujian')) return false;

  if (role === 'SISWA' || role === 'STUDENT_PORTAL') {
    return path === '/siswa' || path === '/siswa/persiapan';
  }
  if (role === 'GURU') {
    return path === '/guru' || path.startsWith('/guru/');
  }
  if (role === 'PENGAWAS') {
    return path === '/pengawas' || path.startsWith('/pengawas/');
  }
  if (role === 'ADMIN') {
    return path.startsWith('/admin/') || path === '/pengawas' || path.startsWith('/pengawas/');
  }
  return false;
}

function makeKey(userId: string, role: UserRole): string {
  return `${KEY_PREFIX}${userId}:${role}`;
}

export function recordLastNonExamRoute(userId: string | undefined, role: UserRole | undefined, fullPath: string): void {
  if (!userId || !role || typeof window === 'undefined') return;
  if (!isAllowedLastNonExamRoute(role, fullPath)) return;
  try {
    window.sessionStorage?.setItem(makeKey(userId, role), fullPath);
  } catch {
    // ignore storage quota errors
  }
}

export function getLastNonExamRoute(userId: string | undefined, role: UserRole | undefined): string | null {
  if (!userId || !role || typeof window === 'undefined') return null;
  try {
    const saved = window.sessionStorage?.getItem(makeKey(userId, role));
    if (saved && isAllowedLastNonExamRoute(role, saved)) {
      return saved;
    }
  } catch {
    // ignore storage restriction
  }
  return null;
}

export function clearLastNonExamRoute(userId: string | undefined, role: UserRole | undefined): void {
  if (!userId || !role || typeof window === 'undefined') return;
  try {
    window.sessionStorage?.removeItem(makeKey(userId, role));
  } catch {
    // ignore storage restriction
  }
}

export function resolvePostLoginDestination(
  role: UserRole,
  mustChangePassword: boolean,
  userId?: string
): string {
  if (mustChangePassword) return '/ubah-sandi-awal';
  const saved = getLastNonExamRoute(userId, role);
  if (saved) return saved;
  return getDefaultHomeRoute(role);
}
