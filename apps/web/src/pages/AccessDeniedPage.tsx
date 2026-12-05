import React, { useEffect } from 'react';
import { ArrowLeft, ShieldAlert } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { RoleShell } from '@/components/layout/RoleShell';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useAuth } from '@/features/auth/AuthContext';
import { useI18n } from '@/i18n/I18nContext';

export const AccessDeniedPage: React.FC = () => {
  const { session } = useAuth();
  const { t } = useI18n();
  const navigate = useNavigate();

  useEffect(() => {
    document.title = `${t.accessDeniedTitle} | ${t.appName}`;
  }, [t.accessDeniedTitle, t.appName]);

  const homePath =
    session?.role === 'ADMIN'
      ? '/admin/beranda'
      : session?.role === 'GURU'
        ? '/guru'
        : session?.role === 'PENGAWAS'
          ? '/pengawas/ruang'
          : session
            ? '/siswa'
            : '/login';

  return (
    <RoleShell>
      <div className="mx-auto max-w-[460px] py-6 sm:py-10">
        <Card className="overflow-hidden border-t-[3px] border-t-[var(--status-warning)] shadow-sm">
          <CardContent className="space-y-4 p-6 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] text-[var(--status-warning)]">
              <ShieldAlert className="h-6 w-6" aria-hidden="true" />
            </div>

            <div className="flex justify-center">
              <Badge variant="neutral">
                {session ? t.roleLabels[session.role] : 'Belum Masuk'}
              </Badge>
            </div>

            <div className="space-y-1.5">
              <h1
                id="page-header-heading"
                tabIndex={-1}
                className="text-lg font-semibold tracking-tight text-[var(--fg-primary)]"
              >
                {t.accessDeniedTitle}
              </h1>
              <p className="text-xs leading-relaxed text-[var(--fg-secondary)] sm:text-[13px]">
                {t.accessDeniedDesc}
              </p>
            </div>

            <Button size="lg" className="w-full" onClick={() => navigate(homePath)}>
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>{t.accessDeniedNext}</span>
            </Button>
          </CardContent>
        </Card>
      </div>
    </RoleShell>
  );
};
