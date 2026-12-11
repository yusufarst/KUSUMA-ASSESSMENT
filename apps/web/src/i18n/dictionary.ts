import type { LocaleCode } from '@/types/domain';

export interface AppDictionary {
  appName: string;
  schoolName: string;
  motto: string;
  skipToMain: string;
  backTo: string;
  home: string;
  logout: string;
  languageLabel: string;
  liveConnectedBadge: string;
  accessDeniedTitle: string;
  accessDeniedDesc: string;
  accessDeniedNext: string;
  roleLabels: {
    SISWA: string;
    STUDENT_PORTAL: string;
    GURU: string;
    PENGAWAS: string;
    ADMIN: string;
  };
  login: {
    title: string;
    subtitle: string;
    studentTab: string;
    staffTab: string;
    modeOfficial: string;
    modeOfficialDesc: string;
    modePractice: string;
    modePracticeDesc: string;
    identifierLabel: string;
    identifierHint: string;
    staffIdentifierLabel: string;
    staffIdentifierHint: string;
    passwordLabel: string;
    passwordHint: string;
    showPassword: string;
    hidePassword: string;
    tokenLabel: string;
    tokenHint: string;
    submitLiveButton: string;
  };
  student: {
    dashboardBreadcrumb: string;
    dashboardTitle: string;
    dashboardDesc: string;
    officialCardTitle: string;
    officialCardDesc: string;
    officialCardCta: string;
    practiceSectionTitle: string;
    practiceHistoryTitle: string;
    prepBreadcrumb: string;
    prepTitle: string;
    prepDesc: string;
    prepBack: string;
    reentryCardTitle: string;
    reentryCardDesc: string;
    reentryInputLabel: string;
    examBreadcrumb: string;
    examExitToPrep: string;
    clearStatementChoice: string;
    markDoubt: string;
    prevQuestion: string;
    nextQuestion: string;
    reviewAndFinish: string;
    openQuestionList: string;
    practiceWarningNotice: string;
    multiTabNotice: string;
    memoryFallbackNotice: string;
  };
  proctor: {
    breadcrumb: string;
    title: string;
    desc: string;
    triageHeading: string;
    triageEmpty: string;
    giveReentryCode: string;
    giveUnblockCode: string;
    resetAttempt: string;
    stopAttempt: string;
    lastActivityLabel: string;
    noActivityYet: string;
    completedLockedLabel: string;
    practiceEmptyTitle: string;
    modeOfficial: string;
    modePractice: string;
  };
  admin: {
    groupPrep: string;
    groupUsers: string;
    groupMaterials: string;
    groupSupervision: string;
    groupResults: string;
    readinessTitle: string;
    prepTabs: {
      roomsSessions: string;
      participants: string;
      students: string;
      proctors: string;
    };
  };
}

export const DICTIONARY: Record<LocaleCode, AppDictionary> = {
  id: {
    appName: 'KUSUMA ASSESSMENT',
    schoolName: 'SMA Negeri 1 Mlati',
    motto: 'Berakhlak Mulia, Unggul dalam Prestasi, dan Berdaya Juang Tinggi',
    skipToMain: 'Langsung ke isi utama',
    backTo: 'Kembali ke',
    home: 'Beranda',
    logout: 'Keluar',
    languageLabel: 'Bahasa Tampilan',
    liveConnectedBadge: 'Tersinkron',
    accessDeniedTitle: 'Halaman Ini Khusus untuk Peran Lain',
    accessDeniedDesc:
      'Akun Anda saat ini tidak memiliki izin untuk membuka halaman ini. Silakan kembali ke beranda peran Anda agar data ujian tetap aman.',
    accessDeniedNext: 'Kembali ke Beranda Peran Saya',
    roleLabels: {
      SISWA: 'Siswa — Ujian Resmi',
      STUDENT_PORTAL: 'Siswa — Latihan Mandiri',
      GURU: 'Guru Pengampu & Bank Soal',
      PENGAWAS: 'Pengawas Ruang',
      ADMIN: 'Administrator Sekolah',
    },
    login: {
      title: 'Masuk ke KUSUMA ASSESSMENT',
      subtitle: 'Pilih peran Anda, lalu masuk menggunakan identitas sekolah.',
      studentTab: 'Siswa',
      staffTab: 'Staf Sekolah',
      modeOfficial: 'Ujian Resmi Sekolah',
      modeOfficialDesc: 'Masuk ruang ujian dengan kode sesi.',
      modePractice: 'Latihan Mandiri',
      modePracticeDesc: 'Berlatih paket soal di luar jadwal resmi.',
      identifierLabel: 'NIS atau Nama Pengguna Siswa',
      identifierHint: 'Gunakan NIS atau username siswa yang terdaftar di sekolah.',
      staffIdentifierLabel: 'Nama Pengguna atau Kode Staf',
      staffIdentifierHint: 'Gunakan username/kode guru atau pengawas (mis. nama.pengguna) atau ID/email administrator resmi.',
      passwordLabel: 'Kata Sandi / PIN',
      passwordHint: 'Minimal 8 karakter dengan kombinasi angka.',
      showPassword: 'Tampilkan kata sandi',
      hidePassword: 'Sembunyikan kata sandi',
      tokenLabel: 'Kode Masuk Ujian (Dari Pengawas)',
      tokenHint: 'Ketik kode persis seperti yang diberikan pengawas ruang (huruf besar atau kecil sama saja).',
      submitLiveButton: 'Masuk',
    },
    student: {
      dashboardBreadcrumb: 'Beranda Siswa',
      dashboardTitle: 'Pilih Kegiatan Belajar atau Ujian Anda',
      dashboardDesc:
        'Periksa jadwal Ujian Resmi yang aktif atau kerjakan paket Latihan Mandiri yang ditugaskan guru.',
      officialCardTitle: 'Ujian Resmi Sekolah — Informatika XII',
      officialCardDesc:
        'Pastikan Anda duduk di ruang ujian yang sesuai dan telah menerima kode masuk dari pengawas.',
      officialCardCta: 'Buka Petunjuk & Periksa Kesiapan Ujian',
      practiceSectionTitle: 'Daftar Paket Latihan Mandiri Anda',
      practiceHistoryTitle: 'Riwayat Nilai Latihan Sebelumnya',
      prepBreadcrumb: 'Beranda Siswa › Persiapan Ujian',
      prepTitle: 'Periksa Data Diri & Aturan Sebelum Mulai',
      prepDesc:
        'Pastikan identitas, mata pelajaran, dan aturan ujian di bawah sudah sesuai sebelum memulai.',
      prepBack: 'Kembali ke Beranda Siswa',
      reentryCardTitle: 'Lanjutkan Ujian Tertunda (Minta Kode Masuk Lagi)',
      reentryCardDesc:
        'Jawaban yang sudah tersimpan tetap tercatat. Gunakan Kode Masuk Lagi dari Pengawas saat membuka kembali ujian di perangkat yang sama. Untuk pindah perangkat saat ujian, hubungi Admin Sekolah.',
      reentryInputLabel: 'Kode Masuk Lagi 6 Angka dari Pengawas',
      examBreadcrumb: 'Ruang Pengerjaan Ujian',
      examExitToPrep: 'Keluar ke Persiapan',
      clearStatementChoice: 'Hapus Pilihan (Kosongkan)',
      markDoubt: 'Tandai Ragu-ragu',
      prevQuestion: 'Sebelumnya',
      nextQuestion: 'Berikutnya',
      reviewAndFinish: 'Tinjau & Kumpulkan',
      openQuestionList: 'Daftar Soal',
      practiceWarningNotice:
        'Pengingat fokus latihan: Anda sempat meninggalkan layar soal. Lanjutkan latihan dengan tenang (tidak memblokir atau memotong nilai).',
      multiTabNotice:
        'Terdeteksi jendela atau tab ujian lain yang terbuka bersamaan. Gunakan satu tab saja agar jawaban Anda tetap selaras.',
      memoryFallbackNotice:
        'Penyimpanan cadangan perangkat sedang dibatasi peramban; pastikan jaringan tetap terhubung hingga selesai mengumpulkan.',
    },
    proctor: {
      breadcrumb: 'Beranda Pengawas Ruang',
      title: 'Pantau Ruang Ujian & Bantu Peserta',
      desc: 'Peserta yang membutuhkan bantuan pengawas otomatis ditempatkan di urutan paling atas.',
      triageHeading: 'Butuh Bantuan Pengawas Segera',
      triageEmpty: 'Seluruh peserta di ruang ini sedang mengerjakan dengan tertib.',
      giveReentryCode: 'Beri Kode Masuk Lagi',
      giveUnblockCode: 'Beri Kode Buka Blokir',
      resetAttempt: 'Ulangi dari Awal (Reset)',
      stopAttempt: 'Hentikan',
      lastActivityLabel: 'Aktivitas Terakhir',
      noActivityYet: 'Belum ada aktivitas tercatat',
      completedLockedLabel: 'Selesai (Reset hanya Admin)',
      practiceEmptyTitle: 'Belum ada peserta Latihan Mandiri pada penugasan ini',
      modeOfficial: 'Pantau Ujian Resmi',
      modePractice: 'Pantau Latihan Mandiri',
    },
    admin: {
      groupPrep: 'Persiapan',
      groupUsers: 'Pengguna',
      groupMaterials: 'Bank Soal',
      groupSupervision: 'Pelaksanaan',
      groupResults: 'Hasil',
      readinessTitle: 'Alur Kesiapan Ujian Sekolah',
      prepTabs: {
        roomsSessions: 'Ruang & Sesi',
        participants: 'Peserta & Kelas',
        students: 'Data Siswa',
        proctors: 'Pengawas Ruang',
      },
    },
  },
  en: {
    appName: 'KUSUMA ASSESSMENT',
    schoolName: 'SMA Negeri 1 Mlati',
    motto: 'Rooted in Tradition, Harvesting Achievement',
    skipToMain: 'Skip to main content',
    backTo: 'Back to',
    home: 'Home',
    logout: 'Sign Out',
    languageLabel: 'Display Language',
    liveConnectedBadge: 'Live Synced',
    accessDeniedTitle: 'This Page Belongs to Another Role',
    accessDeniedDesc:
      'Your current account does not have permission to view this page. Return safely to your role home page.',
    accessDeniedNext: 'Return to My Role Home',
    roleLabels: {
      SISWA: 'Student — Official Exam',
      STUDENT_PORTAL: 'Student — Self Practice',
      GURU: 'Subject Teacher & Question Bank',
      PENGAWAS: 'Room Proctor',
      ADMIN: 'School Administrator',
    },
    login: {
      title: 'Sign In to KUSUMA ASSESSMENT',
      subtitle: 'Select your role, then sign in with your school credentials.',
      studentTab: 'Student',
      staffTab: 'School Staff',
      modeOfficial: 'Official School Exam',
      modeOfficialDesc: 'In-room exam with proctor session code.',
      modePractice: 'Self Practice',
      modePracticeDesc: 'Practice assigned packages outside exam rooms.',
      identifierLabel: 'Student ID (NIS) or Username',
      identifierHint: 'Use your registered student ID (NIS) or username.',
      staffIdentifierLabel: 'Staff Username or Entity Code',
      staffIdentifierHint: 'Use your proctor username/code or official administrator ID/email.',
      passwordLabel: 'Password / PIN',
      passwordHint: 'At least 8 characters including a digit.',
      showPassword: 'Show password',
      hidePassword: 'Hide password',
      tokenLabel: 'Exam Entry Code (From Proctor)',
      tokenHint: 'Enter the code exactly as given by your room proctor (upper or lower case both work).',
      submitLiveButton: 'Sign In',
    },
    student: {
      dashboardBreadcrumb: 'Student Home',
      dashboardTitle: 'Choose Your Exam or Practice Activity',
      dashboardDesc:
        'Here you can review your scheduled Official Exam readiness or open teacher-assigned Self Practice packages.',
      officialCardTitle: 'Official School Exam — Informatics XII',
      officialCardDesc:
        'Make sure you are seated in your assigned room and have the entry code from your proctor.',
      officialCardCta: 'Open Exam Instructions & Readiness Check',
      practiceSectionTitle: 'Your Assigned Practice Packages',
      practiceHistoryTitle: 'Previous Practice Results',
      prepBreadcrumb: 'Student Home › Exam Preparation',
      prepTitle: 'Check Your Details & Rules Before Starting',
      prepDesc: 'Verify your details, subject, and exam rules below before starting.',
      prepBack: 'Back to Student Home',
      reentryCardTitle: 'Resume Paused Exam (Request Re-Entry Code)',
      reentryCardDesc:
        'Your previously selected answers remain safely saved. If you switched devices or closed the tab, ask your Proctor for a 6-digit Re-Entry Code (this never reduces violation unblock allowance).',
      reentryInputLabel: '6-Digit Re-Entry Code from Proctor',
      examBreadcrumb: 'Exam Workspace',
      examExitToPrep: 'Back to Instructions',
      clearStatementChoice: 'Clear Choice (Leave Blank)',
      markDoubt: 'Mark for Review',
      prevQuestion: 'Previous',
      nextQuestion: 'Next',
      reviewAndFinish: 'Review & Submit',
      openQuestionList: 'Question List',
      practiceWarningNotice:
        'Practice focus reminder: You briefly left the exam screen. Continue calmly — practice mode does not block or deduct points.',
      multiTabNotice:
        'Another exam tab was detected on this device. Keep only one active tab open so your answers stay synchronized.',
      memoryFallbackNotice:
        'Device backup storage is restricted by the browser; stay connected to the network until you finish submitting.',
    },
    proctor: {
      breadcrumb: 'Proctor Home',
      title: 'Monitor Exam Room & Assist Students',
      desc: 'Students requiring immediate assistance always appear at the top. Use the single recommended action button on each student card.',
      triageHeading: 'Students Requiring Immediate Assistance',
      triageEmpty: 'All participants in this room are working steadily without active blocks.',
      giveReentryCode: 'Issue Re-Entry Code',
      giveUnblockCode: 'Issue Unblock Code',
      resetAttempt: 'Reset Attempt',
      stopAttempt: 'Stop Exam',
      lastActivityLabel: 'Last Verified Activity',
      noActivityYet: 'No activity recorded',
      completedLockedLabel: 'Completed (Admin-only reset)',
      practiceEmptyTitle: 'No Self Practice participants in this assignment',
      modeOfficial: 'Official Room Supervision',
      modePractice: 'Self Practice Monitoring',
    },
    admin: {
      groupPrep: 'Preparation',
      groupUsers: 'Users',
      groupMaterials: 'Question Bank',
      groupSupervision: 'Execution',
      groupResults: 'Results',
      readinessTitle: 'School Exam Readiness Guide',
      prepTabs: {
        roomsSessions: 'Rooms & Sessions',
        participants: 'Participants & Classes',
        students: 'Students Directory',
        proctors: 'Room Proctors',
      },
    },
  },
};
