import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { QueryableClient } from './isolationGuard.js';

export type MigrationSourceCategory =
  | 'STANDALONE_FOUNDATION'
  | 'HISTORICAL_APPROVED'
  | 'STANDALONE_POST_HARDENING';

export interface ApprovedMigrationEntry {
  readonly seqNo: number;
  readonly migrationName: string;
  readonly relativePath: string;
  readonly sourceCategory: MigrationSourceCategory;
  readonly executionRole: 'postgres' | 'mas_migrator';
  readonly byteSize: number;
  readonly sha256: string;
  readonly approvalClassification: 'APPROVED_STANDALONE' | 'APPROVED_HISTORICAL_REPLAY';
  /** SL9-F1: set ONLY on a production bootstrap variant; names the staging step it supersedes in PRODUCTION_MIGRATION_MANIFEST. */
  readonly productionVariantOf?: string;
}

export interface ExcludedHistoricalMigrationEntry {
  readonly migrationName: string;
  readonly relativePath: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly classification: 'EXCLUDED_INSFORGE_SPECIFIC';
  readonly reason: string;
  readonly standaloneReplacement: string;
}

export class MigrationManifestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MigrationManifestError';
    this.code = code;
  }
}

export const EXCLUDED_HISTORICAL_MIGRATIONS: readonly ExcludedHistoricalMigrationEntry[] = Object.freeze([
  {
    migrationName: '20261127060000_gate-a6-storage-rls-and-rooms-recursion-fix.sql',
    relativePath: 'migrations/20261127060000_gate-a6-storage-rls-and-rooms-recursion-fix.sql',
    byteSize: 4016,
    sha256: 'c8b8e155c32edd56f08b62bc112310c0bb77755a495cb59827eb275a6cff76c5',
    classification: 'EXCLUDED_INSFORGE_SPECIFIC',
    reason:
      'Targets InsForge-managed storage.objects policies and assumes InsForge runtime; Part 1 (rooms RLS recursion fix) is safely ported via 0002_standalone_rooms_rls_and_privilege_hardening.sql while preserving the historical file unchanged on disk.',
    standaloneReplacement: 'apps/server/db/standalone-migrations/0002_standalone_rooms_rls_and_privilege_hardening.sql',
  },
]);

export const APPROVED_MIGRATION_MANIFEST: readonly ApprovedMigrationEntry[] = Object.freeze([
  {
    seqNo: 1,
    migrationName: '0001_standalone_foundation_roles_and_schemas.sql',
    relativePath: 'apps/server/db/standalone-migrations/0001_standalone_foundation_roles_and_schemas.sql',
    sourceCategory: 'STANDALONE_FOUNDATION',
    executionRole: 'postgres',
    byteSize: 11222,
    sha256: 'd96059aad52173df2b0465b187607d45789d59470424c7066365188db8d21c08',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 2,
    migrationName: '20261118181847_core-schema-and-tables.sql',
    relativePath: 'migrations/20261118181847_core-schema-and-tables.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 30268,
    sha256: 'd1a9a4b89bdfd7c27ef06b95079e1428875ad490f0eda0edc1244f15b0d04b39',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 3,
    migrationName: '20261118181932_rls-and-column-security.sql',
    relativePath: 'migrations/20261118181932_rls-and-column-security.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 27114,
    sha256: 'ab43c063efff17a76929f9dcfef921c0d4c2bb45ea1d766630ce20de20eee22c',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 4,
    migrationName: '20261118182012_transactional-exam-rpcs.sql',
    relativePath: 'migrations/20261118182012_transactional-exam-rpcs.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 73026,
    sha256: '4761a37db068cf79a96f5fe91a85c6f9136ba73f7e0082ec877b6ba44b4017a1',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 5,
    migrationName: '20261119130500_phase1b-auth-storage-realtime.sql',
    relativePath: 'migrations/20261119130500_phase1b-auth-storage-realtime.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 55941,
    sha256: 'b8f48b78599daa9e7e45454ca96dcea03b9d69df815a881fd2cf12e082f19daf',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 6,
    migrationName: '20261121220000_phase5b2a-admin-security-hardening.sql',
    relativePath: 'migrations/20261121220000_phase5b2a-admin-security-hardening.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 17746,
    sha256: '2ffcd20563a1b3a3160426c9908166a7bc338c51368e050be841be1df96857d4',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 7,
    migrationName: '20261122210000_phase6-advisor-security-and-performance-hardening.sql',
    relativePath: 'migrations/20261122210000_phase6-advisor-security-and-performance-hardening.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 18353,
    sha256: '67f7a73ecdb57f896461ce7bbbe410fcef0c16d5ad6f29a81c5a27ca589eafde',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 8,
    migrationName: '20261123010000_phase7-exam-media-variants-and-rpc-scale-optimization.sql',
    relativePath: 'migrations/20261123010000_phase7-exam-media-variants-and-rpc-scale-optimization.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 9922,
    sha256: '21ab59268ae4bd0cffe5b5f7d911d6584651088930d98585f25898e5c1497716',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 9,
    migrationName: '20261123040000_phase8-media-auth-single-pass-optimization.sql',
    relativePath: 'migrations/20261123040000_phase8-media-auth-single-pass-optimization.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 9036,
    sha256: '56a8e5bfc7890523d56fc7178fdaafa1a7a2db383503d2e25acad22f071187cc',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 10,
    migrationName: '20261124150000_unified-teacher-proctor-and-account-governance.sql',
    relativePath: 'migrations/20261124150000_unified-teacher-proctor-and-account-governance.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 56046,
    sha256: 'b9b5fb2155cdea0766bf5b4b2030093fe1f17194de8632052e4d215bdd4f6b98',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 11,
    migrationName: '20261124180000_non-destructive-archival-and-capability-enforcement.sql',
    relativePath: 'migrations/20261124180000_non-destructive-archival-and-capability-enforcement.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 58554,
    sha256: '9aa91430a803e32e89d5c59c10cba08e944bd5fe0d240bb082e07a1e2b17a0a7',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 12,
    migrationName: '20261124200000_immutable-archived-operational-rows-guard.sql',
    relativePath: 'migrations/20261124200000_immutable-archived-operational-rows-guard.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 27682,
    sha256: 'e540617028a85a84a705dde049f0c52b8c0dcf4da1656b817923aa8b3653df26',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 13,
    migrationName: '20261124220000_advisor-remediation-and-rls-single-pass-hardening.sql',
    relativePath: 'migrations/20261124220000_advisor-remediation-and-rls-single-pass-hardening.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 23392,
    sha256: 'f974912b53f9c21d381ba1f83b6e00e155577e287f2ddf3061e16dc16a73f5a9',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 14,
    migrationName: '20261125040150_phase4-exam-periods-grade-metadata-and-readiness.sql',
    relativePath: 'migrations/20261125040150_phase4-exam-periods-grade-metadata-and-readiness.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 87630,
    sha256: '98c204b4a4a02167c55929788ffef37d07975af36535a0d3709f4cc7e8e24648',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 15,
    migrationName: '20261125041030_fix-default-period-trigger-record-fields.sql',
    relativePath: 'migrations/20261125041030_fix-default-period-trigger-record-fields.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 2967,
    sha256: 'e8df3b7ab1e750452a0ec5b897a5e9d6dea721042c32af9d051a5eef6a7d7b70',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 16,
    migrationName: '20261125043000_fix-readiness-rpc-jsonb-and-date-agg.sql',
    relativePath: 'migrations/20261125043000_fix-readiness-rpc-jsonb-and-date-agg.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 66671,
    sha256: '7835771604aee6aa486195e17392a52a37abfcca6ba334dfa60534ab0be3d6b8',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 17,
    migrationName: '20261125050000_phase4b-dynamic-room-capacity-and-readiness.sql',
    relativePath: 'migrations/20261125050000_phase4b-dynamic-room-capacity-and-readiness.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 88645,
    sha256: 'e1c346f0e558702bfb3d1e7a7ce4f50b047703fe763ca14722661c08d598bde2',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 18,
    migrationName: '20261125060000_phase5-physical-rooms-placement-groups-and-proctor-scope.sql',
    relativePath: 'migrations/20261125060000_phase5-physical-rooms-placement-groups-and-proctor-scope.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 142710,
    sha256: '632e748f60c2ce524a1549a5be903ab7d22b1e79a56a2c1a678a467c8e81159d',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 19,
    migrationName: '20261125171500_phase6b1b-backend-advisor-security-hardening.sql',
    relativePath: 'migrations/20261125171500_phase6b1b-backend-advisor-security-hardening.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 72285,
    sha256: 'fa1c91e9479cf826e89473ae29614086641ad17ab841ef7d552d74cfe5519998',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 20,
    migrationName: '20261126010000_emergency-session-resolution-timing-and-participant-editor.sql',
    relativePath: 'migrations/20261126010000_emergency-session-resolution-timing-and-participant-editor.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 58784,
    sha256: 'd34b693a95bbbf50a929739c44b1f9b44f2c8fd681fa9722f9dd8161670d68a0',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 21,
    migrationName: '20261127010000_gate-a0-p0-optimizations.sql',
    relativePath: 'migrations/20261127010000_gate-a0-p0-optimizations.sql',
    sourceCategory: 'HISTORICAL_APPROVED',
    executionRole: 'mas_migrator',
    byteSize: 47861,
    sha256: 'c222b18fa553d68a759aae7e8594a0701f7e027ea66bf383dab958aa6278aaff',
    approvalClassification: 'APPROVED_HISTORICAL_REPLAY',
  },
  {
    seqNo: 22,
    migrationName: '0002_standalone_rooms_rls_and_privilege_hardening.sql',
    relativePath: 'apps/server/db/standalone-migrations/0002_standalone_rooms_rls_and_privilege_hardening.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 5445,
    sha256: 'e46e5c158893a4c30cd454ac23fe35b8058a292889ee04238a963fea1d11710e',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 23,
    migrationName: '0003_standalone_default_privileges_and_isolation_marker.sql',
    relativePath: 'apps/server/db/standalone-migrations/0003_standalone_default_privileges_and_isolation_marker.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 9239,
    sha256: 'a6dcc1d9a78a0a9be9d41d02ede2680ef22cf21d6f3ffcd4f7be8f5002bbea37',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 24,
    migrationName: '0004_sl3_auth_sessions_tokens_rbac_security.sql',
    relativePath: 'apps/server/db/standalone-migrations/0004_sl3_auth_sessions_tokens_rbac_security.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 159683,
    sha256: 'b4a9c4dc114a8d610e291d705562982b3dbcddb7d99ccb55d3c26c73894a69e6',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 25,
    migrationName: '0005_sl3_supervised_room_scope.sql',
    relativePath: 'apps/server/db/standalone-migrations/0005_sl3_supervised_room_scope.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 59879,
    sha256: '48c457ccd3be819ec1c19fbd16939550d211fc8e2b7488942cafc25ff7fa22e9',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 26,
    migrationName: '0006_sl3_refresh_rotation_atomic_order.sql',
    relativePath: 'apps/server/db/standalone-migrations/0006_sl3_refresh_rotation_atomic_order.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 16972,
    sha256: '62060e6d65147691f615093dd5bbb79d6e10a5b49cf3cdde6d69e002cfeb59fb',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 27,
    migrationName: '0007_sl4_exam_engine_integrity_and_gateway_contracts.sql',
    relativePath: 'apps/server/db/standalone-migrations/0007_sl4_exam_engine_integrity_and_gateway_contracts.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 90152,
    sha256: '66e5d4d40d344b2a0863bb251a60dc0e7c973e4e9074a61cf7a48504f4211b1f',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 28,
    migrationName: '0008_sl4_recovery_grants_and_acx_closure.sql',
    relativePath: 'apps/server/db/standalone-migrations/0008_sl4_recovery_grants_and_acx_closure.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 32217,
    sha256: '8262351a78bd0907aa099bb13159d44c386df3b2e20c24319c13df6e1f9d756f',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 29,
    migrationName: '0009_sl5_media_storage_and_realtime_contracts.sql',
    relativePath: 'apps/server/db/standalone-migrations/0009_sl5_media_storage_and_realtime_contracts.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 87495,
    sha256: '31b0d261a271a896ce5ca00fee28d99ad76018a82574d9b0b30872fc44dfa571',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 30,
    migrationName: '0010_sl5_f30_f33_notices_scoring_bonus_and_bank_soal_scope.sql',
    relativePath: 'apps/server/db/standalone-migrations/0010_sl5_f30_f33_notices_scoring_bonus_and_bank_soal_scope.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 128604,
    sha256: '2e6a82255ff943cf2c0aedbfe8ebab154567e210b4fd176c470558fbc1450a65',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 31,
    migrationName: '0011_sl6_unlock_qr_revision_history_publication_and_period.sql',
    relativePath: 'apps/server/db/standalone-migrations/0011_sl6_unlock_qr_revision_history_publication_and_period.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 46682,
    sha256: '87d6cf7ec2cbb05a42d335d25451c5107c23706457a5e77b7841b9738ebacdde',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 32,
    migrationName: '0012_sl6_f39_explicit_rpc_role_guards.sql',
    relativePath: 'apps/server/db/standalone-migrations/0012_sl6_f39_explicit_rpc_role_guards.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 4461,
    sha256: '1f1e1c4a0e6a911e8f4e3d9af3d3f4384ea176a7080f0c6072ecc86715e25a0f',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 33,
    migrationName: '0013_sl8_f1_cap_official_deadline_at_session_end.sql',
    relativePath: 'apps/server/db/standalone-migrations/0013_sl8_f1_cap_official_deadline_at_session_end.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 12690,
    sha256: 'f77c2181554e76d38e4e8e3fee2284ab1b4a27b44c678ba4e88e2324b6e45aed',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 34,
    migrationName: '0014_sl8_f2_owner_approved_archived_result_rls_and_published_score_guard.sql',
    relativePath: 'apps/server/db/standalone-migrations/0014_sl8_f2_owner_approved_archived_result_rls_and_published_score_guard.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 8981,
    sha256: '8a85152ef8abc4dc844b6059ed1a2b4f801993de66f61be7b545602eb293d8c3',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 35,
    migrationName: '0015_sl9_database_enforced_production_environment_identity.sql',
    relativePath: 'apps/server/db/standalone-migrations/0015_sl9_database_enforced_production_environment_identity.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 7534,
    sha256: 'f9e5569ba9000f35b30cdf05f2a31631a4c103fc238fde3ada9a2ce183b8fe8d',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 36,
    migrationName: '0016_sl9_emergency_query_perf_indexes_and_set_based_teacher_rls.sql',
    relativePath: 'apps/server/db/standalone-migrations/0016_sl9_emergency_query_perf_indexes_and_set_based_teacher_rls.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 11594,
    sha256: '392257f950a35a58cb7e6c1fed7c2165ae51711b3e74c475bf3699c9d360dd05',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 37,
    migrationName: '0017_sl9_zero_recursion_rls_helpers_for_questions_and_exam_state.sql',
    relativePath: 'apps/server/db/standalone-migrations/0017_sl9_zero_recursion_rls_helpers_for_questions_and_exam_state.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 12924,
    sha256: 'd9ba91ac53c1a6103a88fc4a515bdd74b0189d02d55bc9599a6a010196bd8a6a',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 38,
    migrationName: '0018_sl9_proctor_snapshot_and_autosave_perf.sql',
    relativePath: 'apps/server/db/standalone-migrations/0018_sl9_proctor_snapshot_and_autosave_perf.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 20589,
    sha256: '9d541f50d1fa4c4ba3d7d98c49cbf5fd122972bceb6610509d1372ea2f1773e2',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 39,
    migrationName: '0019_sl9_proctor_snapshot_and_scale_perf.sql',
    relativePath: 'apps/server/db/standalone-migrations/0019_sl9_proctor_snapshot_and_scale_perf.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 18636,
    sha256: 'af3fd7e253570ffbdea0d03149abfcc3de622dfca58697667467b6e0f1c13ab3',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 40,
    migrationName: '0020_sl9_refinement_student_sas_admission_and_dynamic_ops.sql',
    relativePath: 'apps/server/db/standalone-migrations/0020_sl9_refinement_student_sas_admission_and_dynamic_ops.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 349559,
    sha256: '44fbf04042583e35f05445e1bfff43df954b14bcb27e4f7f021288adf9e0b0d2',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 41,
    migrationName: '0021_sl9_owner_approved_features_and_hardening.sql',
    relativePath: 'apps/server/db/standalone-migrations/0021_sl9_owner_approved_features_and_hardening.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 125876,
    sha256: 'afeecb747c72a08fd5480d19ac272b338b82481d122bb23c5150170022dbaa08',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 42,
    migrationName: '0022_sl9_staff_session_authorization.sql',
    relativePath: 'apps/server/db/standalone-migrations/0022_sl9_staff_session_authorization.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 1292,
    sha256: 'e94779810181915cb5ed3a509deb67271f971f764ee3d0c793410486879eb419',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 43,
    migrationName: '0023_sl9_exam_maintenance_coordination.sql',
    relativePath: 'apps/server/db/standalone-migrations/0023_sl9_exam_maintenance_coordination.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 12734,
    sha256: '7325538da66a6939fd6e358f7baba81dfc32823d64702ca426184a38377263f0',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 44,
    migrationName: '0024_sl9_media_maintenance_fence_recovery.sql',
    relativePath: 'apps/server/db/standalone-migrations/0024_sl9_media_maintenance_fence_recovery.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 6564,
    sha256: '21f2392a31aaf452af5ffb75c78e1b1e68431631b5f61513f7acb2f4ef72f89e',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 45,
    migrationName: '0025_sl10_wp01_wp03_authoritative_answer_incident_integrity.sql',
    relativePath: 'apps/server/db/standalone-migrations/0025_sl10_wp01_wp03_authoritative_answer_incident_integrity.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 268701,
    sha256: 'f25c66c45afec47e685b3881a8969c3f782ed2a871c309e07a68f4952c286b66',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 46,
    migrationName: '0026_sl10_wp05_wp06_wp08_proctoring_governance_disclosure.sql',
    relativePath: 'apps/server/db/standalone-migrations/0026_sl10_wp05_wp06_wp08_proctoring_governance_disclosure.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 137219,
    sha256: 'b485d487f303a17548df22335609dfeb6f29cd7d5bcb03ad1c3c24d93710e1e4',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 47,
    migrationName: '0027_sl10_wp07_deterministic_question_option_stimulus_order.sql',
    relativePath: 'apps/server/db/standalone-migrations/0027_sl10_wp07_deterministic_question_option_stimulus_order.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 30787,
    sha256: '208db64013ee2157c1eaf6c2143ffefa4b34a14f2b5e1f47c6919328d71b2102',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 48,
    migrationName: '0028_sl10_wp09_post_exam_review_analytics_and_forensics.sql',
    relativePath: 'apps/server/db/standalone-migrations/0028_sl10_wp09_post_exam_review_analytics_and_forensics.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 46568,
    sha256: '88603fee36dbe1394e82f9d1b72a6d48d819b12bacd56e9f1283c7ebd4863bb0',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 49,
    migrationName: '0029_sl11_rc11_unified_monitoring_projections.sql',
    relativePath: 'apps/server/db/standalone-migrations/0029_sl11_rc11_unified_monitoring_projections.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 44074,
    sha256: '890c28e47197fd2dc181c32709f7f150cabbbcf73db9a980ffcedc4f58109556',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 50,
    migrationName: '0030_rc11_successor_scoped_admin_reads_and_session_guards.sql',
    relativePath: 'apps/server/db/standalone-migrations/0030_rc11_successor_scoped_admin_reads_and_session_guards.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 14086,
    sha256: 'f4ae9a2a65d15b9b156aa2090ca6f9d3211d98160aa459e129024612a5907ce3',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 51,
    migrationName: '0031_rc11_successor_student_execution_ownership.sql',
    relativePath: 'apps/server/db/standalone-migrations/0031_rc11_successor_student_execution_ownership.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 33397,
    sha256: '5d30bf05fe7e67d24d2c378ef4c45be279ddcc345269dd03448fcba3303b4d89',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 52,
    migrationName: '0032_rc11_successor_period_and_audit_guards.sql',
    relativePath: 'apps/server/db/standalone-migrations/0032_rc11_successor_period_and_audit_guards.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 24327,
    sha256: 'a367e98fd6615ff699b55b68aa2a35f6761f991cc79a265421fcff8fc6a97818',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 53,
    migrationName: '0033_rc11_successor_exam_publication_checks.sql',
    relativePath: 'apps/server/db/standalone-migrations/0033_rc11_successor_exam_publication_checks.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 11560,
    sha256: '166f1062e88eaaf08c06b3056d1b4868c62a538770a8449794fa13e08b4601e0',
    approvalClassification: 'APPROVED_STANDALONE',
  },
  {
    seqNo: 54,
    migrationName: '0034_rc11_successor_selected_exam_operations.sql',
    relativePath: 'apps/server/db/standalone-migrations/0034_rc11_successor_selected_exam_operations.sql',
    sourceCategory: 'STANDALONE_POST_HARDENING',
    executionRole: 'mas_migrator',
    byteSize: 39469,
    sha256: 'dce66167a4231a6bae343d53fab3922000a855746533fdc0481736e5fc69de25',
    approvalClassification: 'APPROVED_STANDALONE',
  },
]);

export const HISTORICAL_SL2_BASELINE_COUNT = 23;
export const HISTORICAL_SL2_BASELINE_MANIFEST: readonly ApprovedMigrationEntry[] = Object.freeze(
  APPROVED_MIGRATION_MANIFEST.slice(0, HISTORICAL_SL2_BASELINE_COUNT)
);

export const HISTORICAL_SL3_BASELINE_COUNT = 26;
export const HISTORICAL_SL3_BASELINE_MANIFEST: readonly ApprovedMigrationEntry[] = Object.freeze(
  APPROVED_MIGRATION_MANIFEST.slice(0, HISTORICAL_SL3_BASELINE_COUNT)
);

function assertBaselineSlicePinned(
  manifest: readonly ApprovedMigrationEntry[],
  baselineManifest: readonly ApprovedMigrationEntry[],
  label: string
): void {
  const baselineCount = baselineManifest.length;
  if (manifest.length < baselineCount) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan minimal ${baselineCount} langkah historis ${label}, ditemukan ${manifest.length}.`
    );
  }
  for (let i = 0; i < baselineCount; i += 1) {
    const actual = manifest[i]!;
    const expected = baselineManifest[i]!;
    if (
      actual.seqNo !== expected.seqNo ||
      actual.migrationName !== expected.migrationName ||
      actual.relativePath !== expected.relativePath ||
      actual.sourceCategory !== expected.sourceCategory ||
      actual.executionRole !== expected.executionRole ||
      actual.byteSize !== expected.byteSize ||
      actual.sha256 !== expected.sha256 ||
      actual.approvalClassification !== expected.approvalClassification
    ) {
      throw new MigrationManifestError(
        'HISTORICAL_BASELINE_MODIFIED',
        `Langkah historis baseline ${label} [${expected.seqNo} ${expected.migrationName}] mengalami modifikasi yang dilarang.`
      );
    }
  }
}

export function assertHistoricalBaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  assertBaselineSlicePinned(manifest, HISTORICAL_SL2_BASELINE_MANIFEST, 'SL2');
}

export function assertSl3BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  assertBaselineSlicePinned(manifest, HISTORICAL_SL3_BASELINE_MANIFEST, 'SL3');
}

/**
 * SL4 actual-host-accepted baseline (F29, 30 Nov 2026): the first 28 steps are immutable. The digest is pinned
 * EXTERNALLY (not derived from the manifest itself) so any byte/metadata change to steps 1..28 fails closed.
 *   - `string_agg` convention (no terminal newline): SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL
 *   - psql ordered pipe-delimited output WITH terminal newline: SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
 * Line format per step: `seq_no|migration_name|source_category|sha256_hex|byte_size`, ordered by seq_no.
 */
export const HISTORICAL_SL4_BASELINE_COUNT = 28;
export const SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  '5633b9b715a2636563a71cf680cc68a49654cf568b1025246c99dfffa4d61771';
export const SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  'c05a8e148c760c5efd22319506960cdf43e9b9f6bc973ea154bfd9de0e3c5346';
export const HISTORICAL_SL4_BASELINE_MANIFEST: readonly ApprovedMigrationEntry[] = Object.freeze(
  APPROVED_MIGRATION_MANIFEST.slice(0, HISTORICAL_SL4_BASELINE_COUNT)
);

export function renderLedgerPrefixLines(
  manifest: readonly ApprovedMigrationEntry[],
  count: number
): string[] {
  return manifest
    .slice(0, count)
    .map((e) => `${e.seqNo}|${e.migrationName}|${e.sourceCategory}|${e.sha256}|${e.byteSize}`);
}

export function computeLedgerPrefixDigest(
  manifest: readonly ApprovedMigrationEntry[],
  count: number,
  convention: 'SQL_STRING_AGG' | 'PSQL_TERMINAL_NEWLINE'
): string {
  const joined = renderLedgerPrefixLines(manifest, count).join('\n');
  const payload = convention === 'PSQL_TERMINAL_NEWLINE' ? `${joined}\n` : joined;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function assertSl4BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL4_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL4_BASELINE_COUNT} langkah SL4 yang diterima, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL4_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL4_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL4_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 28 langkah migrasi SL4 yang telah diterima host aktual mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL6 backend actual-host-accepted baseline (30 Nov 2026, host log sl2e-stage06-20261130T114441Z-302786.log): the
 * first 30 steps are immutable. Digests are pinned EXTERNALLY from the operator's host acceptance evidence, so any
 * byte/metadata change to steps 1..30 fails closed while append-only step 31+ remains possible.
 */
export const HISTORICAL_SL6_BASELINE_COUNT = 30;
export const SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  '615b41c47f93961f3456c9e044961eeea48c0b9dd229e75aad1a20d42fcfa729';
export const SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  'b2b8c7695996c3c631dde86676879dbb468e1c235938d3ce0744405292f54f7a';

export function assertSl6BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL6_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL6_BASELINE_COUNT} langkah SL6 yang diterima, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL6_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL6_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL6_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 30 langkah migrasi SL6 yang telah diterima host aktual mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL6 final (step 31, migration 0011) actual-host-applied baseline (F39 host inspection, both staging databases):
 * the first 31 steps are immutable. Digests are pinned EXTERNALLY from the operator's read-only ledger inspection.
 */
export const HISTORICAL_SL6_FINAL_BASELINE_COUNT = 31;
export const SL6_FINAL_APPLIED_LEDGER_PREFIX_DIGEST_SQL =
  '5eceab876a97d434b96d76f26f0a273ba2e2dc93f38ee613d5b8f5e387cb23d9';
export const SL6_FINAL_APPLIED_LEDGER_PREFIX_DIGEST_PSQL =
  '27bf100c5a869b52f780937c9fefc56f0d521237d4cd0fa79e68a73ba56acf98';

export function assertSl6FinalBaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL6_FINAL_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL6_FINAL_BASELINE_COUNT} langkah yang sudah diterapkan di host, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL6_FINAL_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL6_FINAL_APPLIED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL6_FINAL_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL6_FINAL_APPLIED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 31 langkah migrasi yang sudah diterapkan di host mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL6 F39 actual-host-accepted baseline (step 32 / 0012, host acceptance 2026-11-30, archive 385096262e52...): the first 32
 * steps are immutable. Digests are pinned EXTERNALLY from the accepted ledger-32 freeze record, so any byte/metadata change
 * to steps 1..32 fails closed while the append-only step 33+ (SL8 F1, 0013) remains possible.
 */
export const HISTORICAL_SL6_F39_BASELINE_COUNT = 32;
export const SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  '0c828b3bb179a7e4a0a552204ba205a1af4792d46a1a86b264da9ade608aacb1';
export const SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  '81b666ba69e4b4e8d1ebe0eae3ce9c4687b44c57f3166abffe739d5ed3da2229';

export function assertSl6F39BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL6_F39_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL6_F39_BASELINE_COUNT} langkah yang diterima host (F39), ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL6_F39_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL6_F39_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL6_F39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 32 langkah migrasi F39 yang telah diterima host aktual mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL8 F1 actual-host-accepted baseline (step 33 / 0013, Stage 06 run 20261201T093358Z-2d1033 on both staging databases, 148/148 tests,
 * candidate archive 25e74062...): the first 33 steps are immutable. Digests are pinned EXTERNALLY from the accepted successor record
 * (SL8-F1-SUCCESSOR-CANDIDATE.json), so any byte/metadata change to steps 1..33 fails closed while append-only step 34+ (SL8 F2, 0014) remains possible.
 */
export const HISTORICAL_SL8_F1_BASELINE_COUNT = 33;
export const SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  'c57a436cb9b0b160a6ece2b1ac4ae08f3d656313075fa4d6f6d9f8c4c5ae451b';
export const SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  'fc593f872be19834f0d713c04c7308be53f59e1448afebe1be419daca32380d1';

export function assertSl8F1BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL8_F1_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL8_F1_BASELINE_COUNT} langkah yang diterima host (SL8 F1), ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL8_F1_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL8_F1_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL8_F1_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 33 langkah migrasi SL8 F1 yang telah diterima host aktual mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL9 successor (ledger 35): the 34 steps accepted on the actual host (SL8 F2 - combined acceptance, run 20261202T084702Z-eaaf7a,
 * candidate archive 44840dee...) are immutable. Digests are pinned EXTERNALLY from the accepted record (SL8-F2-SUCCESSOR-CANDIDATE.json:
 * ledger34.sql / ledger34.psql), so any byte/metadata change to steps 1..34 fails closed while append-only step 35+ remains possible.
 */
export const HISTORICAL_SL8_F2_BASELINE_COUNT = 34;
export const SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  'c9a3d2a7c67a689b2c6e5e4a8d78a38823ec16280b8cbff49a09bb3d1aca0d23';
export const SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  'f3a50ff2277192106528df788a76667b9163ea982275c12919f3723ab15b36bd';

export function assertSl8F2BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL8_F2_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL8_F2_BASELINE_COUNT} langkah yang diterima host (SL8 F2), ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL8_F2_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL8_F2_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL8_F2_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 34 langkah migrasi SL8 F2 yang telah diterima host aktual mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL9 L35P accepted baseline (step 35 / 0015): steps 1..35 are immutable once deployed on production (L35P release
 * 86c3f846...). Step 36+ is append-only (L36P). Digests match SL9-SUCCESSOR35P-CANDIDATE.json / stagingLedger35.
 */
export const HISTORICAL_SL9_L35_BASELINE_COUNT = 35;
export const SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  '6814316c37a78e9a0974817aa822b674e50be6f75525928271d155255b1cd0cc';
export const SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  'e00ed66ae71e507867216c495b59ae3ff84d85b19fa86034fb23988f8f4aab09';

export function assertSl9L35BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL9_L35_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL9_L35_BASELINE_COUNT} langkah SL9 L35P yang diterima host, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L35_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L35_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL9_L35_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 35 langkah migrasi SL9 L35P yang telah diterima host aktual mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL9 L36P accepted prefix (steps 1..36 / including 0016): steps 1..36 are immutable once published in L36P
 * (667f128b...). Step 37+ is append-only (L37P). Digests match SL9-SUCCESSOR36P-CANDIDATE.json / stagingLedger36.
 */
export const HISTORICAL_SL9_L36_BASELINE_COUNT = 36;
export const SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  '0657bcad07e0f1441545cf8d1dead0a874568c4987d6ec82f7bb5abc0d208761';
export const SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  '837e5f5ddadfa07ceeb7abf40e798c2e67fa53fc6b3f871120555993ecc8c7c5';

export function assertSl9L36BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL9_L36_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL9_L36_BASELINE_COUNT} langkah SL9 L36P yang dipin, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L36_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L36_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL9_L36_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 36 langkah migrasi SL9 L36P mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL9 L37P-R2 accepted baseline (steps 1..37 / including 0017): immutable once deployed on production
 * (bcd88d67...). Step 38+ (L38P, 0018) is append-only.
 */
export const HISTORICAL_SL9_L37_BASELINE_COUNT = 37;
export const SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  'e241d4d30c9aa8117c236e8e6c7e38c9df509c67c1c02e446db1725dd720c348';
export const SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  '0e38402591cc9e1942d37f3a2dfc2a8ae94889fc27dda57fb7a914fb14cde6fb';

export function assertSl9L37BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL9_L37_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL9_L37_BASELINE_COUNT} langkah SL9 L37P-R2 yang diterima host, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L37_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L37_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL9_L37_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 37 langkah migrasi SL9 L37P-R2 yang telah diterima produksi mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL9 L38P accepted prefix (steps 1..38 / including 0018): immutable once staged in L38P
 * (bc131003...). Step 39+ (L39P, 0019) is append-only.
 */
export const HISTORICAL_SL9_L38_BASELINE_COUNT = 38;
export const SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  '6d65e3e763c1fe854c3c34ca9f5bf6b0831c349367b09b0efc6aec6019175fbb';
export const SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  'd65df070d2f33fdeb0ee70293c120eacca9ffae350d34e7df428dfaad4140ed0';

export function assertSl9L38BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL9_L38_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL9_L38_BASELINE_COUNT} langkah SL9 L38P yang dipin, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L38_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L38_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL9_L38_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 38 langkah migrasi SL9 L38P mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL9 L39P accepted prefix (steps 1..39 / including 0019): immutable once staged in L39P
 * (620de45d...). Step 40+ (L40P, 0020) is append-only.
 */
export const HISTORICAL_SL9_L39_BASELINE_COUNT = 39;
export const SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  '1a2941ec6737ac4e034150a2449ca01c9cb57f32f4a09592ec90d31815c1493d';
export const SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  '85bca78a4ef23bbd53038603840766536fd32c2206e19fd964d98c8127b25c1f';

export function assertSl9L39BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL9_L39_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL9_L39_BASELINE_COUNT} langkah SL9 L39P yang dipin, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L39_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L39_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL9_L39_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 39 langkah migrasi SL9 L39P mengalami modifikasi yang dilarang.'
    );
  }
}

/**
 * SL9 L40P candidate baseline (steps 1..40 / including 0020): immutable once packaged in L40P
 * (167e745d...). Step 41+ (L41P, 0021) is strictly append-only.
 */
export const HISTORICAL_SL9_L40_BASELINE_COUNT = 40;
export const SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL =
  'fc83651611323b94d42d28fdef8c795aee52ef6280fc69bf27d9efbf09962302';
export const SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL =
  '0de8697406a24cf910159509673f5c59d35e6b086caab3bddfcae3366e63abb3';

export function assertSl9L40BaselinePinned(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  if (manifest.length < HISTORICAL_SL9_L40_BASELINE_COUNT) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_TRUNCATED',
      `Manifest harus mempertahankan ${HISTORICAL_SL9_L40_BASELINE_COUNT} langkah SL9 L40P yang dipin, ditemukan ${manifest.length}.`
    );
  }
  if (
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L40_BASELINE_COUNT, 'SQL_STRING_AGG') !==
      SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_SQL ||
    computeLedgerPrefixDigest(manifest, HISTORICAL_SL9_L40_BASELINE_COUNT, 'PSQL_TERMINAL_NEWLINE') !==
      SL9_L40_ACCEPTED_LEDGER_PREFIX_DIGEST_PSQL
  ) {
    throw new MigrationManifestError(
      'HISTORICAL_BASELINE_MODIFIED',
      'Prefix 40 langkah migrasi SL9 L40P mengalami modifikasi yang dilarang.'
    );
  }
}

export interface LoadedManifestMigration {
  entry: ApprovedMigrationEntry;
  absPath: string;
  sql: string;
}

export interface AppliedLedgerRow {
  seq_no: number;
  migration_name: string;
  source_category: string;
  sha256_hex: string;
  byte_size: number;
}

export function validateManifestStructure(
  manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST
): void {
  const seenNames = new Set<string>();
  const seenPaths = new Set<string>();
  for (let i = 0; i < manifest.length; i += 1) {
    const entry = manifest[i]!;
    const expectedSeq = i + 1;
    if (entry.seqNo !== expectedSeq) {
      throw new MigrationManifestError(
        'MANIFEST_SEQUENCE_CONFLICT',
        `Manifest sequence tidak berurutan pada indeks ${i}: mengharapkan seqNo=${expectedSeq}, ditemukan ${entry.seqNo} (${entry.migrationName}).`
      );
    }
    if (seenNames.has(entry.migrationName)) {
      throw new MigrationManifestError(
        'MANIFEST_DUPLICATE_NAME',
        `Duplikasi migrationName di manifest: ${entry.migrationName}`
      );
    }
    if (seenPaths.has(entry.relativePath)) {
      throw new MigrationManifestError(
        'MANIFEST_DUPLICATE_PATH',
        `Duplikasi relativePath di manifest: ${entry.relativePath}`
      );
    }
    seenNames.add(entry.migrationName);
    seenPaths.add(entry.relativePath);
  }
}

export function verifyFilesystemMigrationsAgainstManifest(options: {
  migrationsDir: string;
  standaloneMigrationsDir: string;
  /** SL9-F1: required ONLY for a manifest that carries production bootstrap variants (PRODUCTION_MIGRATION_MANIFEST). */
  productionMigrationsDir?: string;
  manifest?: readonly ApprovedMigrationEntry[];
  excludedHistorical?: readonly ExcludedHistoricalMigrationEntry[];
}): LoadedManifestMigration[] {
  const manifest = options.manifest ?? APPROVED_MIGRATION_MANIFEST;
  const excluded = options.excludedHistorical ?? EXCLUDED_HISTORICAL_MIGRATIONS;
  validateManifestStructure(manifest);
  const variants = manifest.filter((m) => typeof m.productionVariantOf === 'string');
  if (variants.length > 0) assertProductionManifestContract(manifest);

  if (!fs.existsSync(options.migrationsDir)) {
    throw new MigrationManifestError(
      'MIGRATIONS_DIR_MISSING',
      `Direktori migrasi historis tidak ditemukan: ${options.migrationsDir}`
    );
  }
  if (!fs.existsSync(options.standaloneMigrationsDir)) {
    throw new MigrationManifestError(
      'STANDALONE_MIGRATIONS_DIR_MISSING',
      `Direktori migrasi mandiri tidak ditemukan: ${options.standaloneMigrationsDir}`
    );
  }
  if (variants.length > 0) verifyProductionVariantFiles(options.standaloneMigrationsDir, options.productionMigrationsDir, variants);

  const allowedHistNames = new Set(
    manifest.filter((m) => m.sourceCategory === 'HISTORICAL_APPROVED').map((m) => m.migrationName)
  );
  const excludedHistMap = new Map(excluded.map((e) => [e.migrationName, e]));
  const allowedStandaloneNames = new Set(
    manifest
      .filter((m) => m.sourceCategory !== 'HISTORICAL_APPROVED' && typeof m.productionVariantOf !== 'string')
      .map((m) => m.migrationName)
  );
  // production manifest: the superseded staging original stays on disk (verified byte-identical above) and is never executed
  for (const v of variants) allowedStandaloneNames.add(v.productionVariantOf!);

  // Reject any unexpected SQL file in migrations/ or standalone-migrations/
  for (const fname of fs.readdirSync(options.migrationsDir).sort()) {
    if (!fname.endsWith('.sql')) {
      throw new MigrationManifestError(
        'UNEXPECTED_FILE_IN_MIGRATIONS',
        `Berkas non-SQL tak terduga di migrations/: ${fname}`
      );
    }
    const excl = excludedHistMap.get(fname);
    if (excl) {
      const buf = fs.readFileSync(path.join(options.migrationsDir, fname));
      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      if (buf.length !== excl.byteSize || actualSha !== excl.sha256) {
        throw new MigrationManifestError(
          'EXCLUDED_MIGRATION_MODIFIED',
          `Berkas historis eksklusif InsForge termodifikasi (${fname}): expected sha256=${excl.sha256}, actual=${actualSha}.`
        );
      }
      continue;
    }
    if (!allowedHistNames.has(fname)) {
      throw new MigrationManifestError(
        'UNAPPROVED_MIGRATION_FILE',
        `Berkas migrasi tak terdaftar dalam APPROVED_MIGRATION_MANIFEST ditemukan di migrations/: ${fname}`
      );
    }
  }

  for (const fname of fs.readdirSync(options.standaloneMigrationsDir).sort()) {
    if (!fname.endsWith('.sql')) {
      throw new MigrationManifestError(
        'UNEXPECTED_FILE_IN_STANDALONE_MIGRATIONS',
        `Berkas non-SQL tak terduga di standalone-migrations/: ${fname}`
      );
    }
    if (!allowedStandaloneNames.has(fname)) {
      throw new MigrationManifestError(
        'UNAPPROVED_STANDALONE_MIGRATION_FILE',
        `Berkas migrasi tak terdaftar dalam APPROVED_MIGRATION_MANIFEST ditemukan di standalone-migrations/: ${fname}`
      );
    }
  }

  const loaded: LoadedManifestMigration[] = [];
  for (const entry of manifest) {
    const absPath =
      typeof entry.productionVariantOf === 'string'
        ? path.join(options.productionMigrationsDir!, entry.migrationName)
        : entry.sourceCategory === 'HISTORICAL_APPROVED'
          ? path.join(options.migrationsDir, entry.migrationName)
          : path.join(options.standaloneMigrationsDir, entry.migrationName);

    if (!fs.existsSync(absPath)) {
      throw new MigrationManifestError(
        'MANIFEST_FILE_MISSING',
        `Berkas migrasi yang diwajibkan manifest tidak ditemukan [${entry.seqNo}]: ${entry.migrationName}`
      );
    }

    const buf = fs.readFileSync(absPath);
    const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
    if (buf.length !== entry.byteSize || actualSha !== entry.sha256) {
      throw new MigrationManifestError(
        'MANIFEST_CHECKSUM_MISMATCH',
        `Checksum/ukuran berkas migrasi [${entry.seqNo} ${entry.migrationName}] menyimpang dari manifest (expected ${entry.byteSize}B/${entry.sha256}, got ${buf.length}B/${actualSha}).`
      );
    }

    loaded.push({
      entry,
      absPath,
      sql: buf.toString('utf8'),
    });
  }

  return loaded;
}

export async function verifyDatabaseLedgerAgainstManifest(
  client: QueryableClient,
  options?: {
    requireComplete?: boolean;
    manifest?: readonly ApprovedMigrationEntry[];
    schemaName?: string;
  }
): Promise<{ appliedCount: number; rows: AppliedLedgerRow[] }> {
  const manifest = options?.manifest ?? APPROVED_MIGRATION_MANIFEST;
  validateManifestStructure(manifest);

  const schemaName = options?.schemaName ?? 'mas_meta';
  if (!/^[a-z_][a-z0-9_]*$/.test(schemaName)) {
    throw new MigrationManifestError('INVALID_LEDGER_SCHEMA', `Schema ledger tidak valid: ${schemaName}`);
  }

  const regRes = await client.query<{ tbl: string | null }>(
    `SELECT to_regclass($1)::text AS tbl;`,
    [`${schemaName}.schema_migrations`]
  );
  if (!regRes.rows[0]?.tbl) {
    if (options?.requireComplete) {
      throw new MigrationManifestError(
        'MIGRATION_LEDGER_MISSING',
        `Tabel ledger migrasi ${schemaName}.schema_migrations tidak ditemukan.`
      );
    }
    return { appliedCount: 0, rows: [] };
  }

  const rowsRes = await client.query<AppliedLedgerRow>(`
    SELECT seq_no, migration_name, source_category, sha256_hex, byte_size
    FROM ${schemaName}.schema_migrations
    ORDER BY seq_no ASC;
  `);

  const rows = rowsRes.rows;
  if (rows.length > manifest.length) {
    throw new MigrationManifestError(
      'UNEXPECTED_LEDGER_ENTRIES',
      `Ledger berisi ${rows.length} baris melebihi batas manifest (${manifest.length}).`
    );
  }

  for (let i = 0; i < rows.length; i += 1) {
    const actual = rows[i]!;
    const expected = manifest[i]!;
    if (actual.seq_no !== expected.seqNo) {
      throw new MigrationManifestError(
        'LEDGER_SEQUENCE_GAP_OR_CONFLICT',
        `Celah/konflik urutan ledger pada posisi ${i + 1}: mengharapkan seq_no=${expected.seqNo}, ditemukan ${actual.seq_no} (${actual.migration_name}).`
      );
    }
    if (actual.migration_name !== expected.migrationName) {
      throw new MigrationManifestError(
        'LEDGER_NAME_MISMATCH',
        `Nama migrasi pada seq_no=${expected.seqNo} tidak cocok: expected=${expected.migrationName}, actual=${actual.migration_name}.`
      );
    }
    if (actual.source_category !== expected.sourceCategory) {
      throw new MigrationManifestError(
        'LEDGER_CATEGORY_MISMATCH',
        `Kategori migrasi [${expected.seqNo} ${expected.migrationName}] tidak cocok: expected=${expected.sourceCategory}, actual=${actual.source_category}.`
      );
    }
    if (actual.sha256_hex !== expected.sha256 || actual.byte_size !== expected.byteSize) {
      throw new MigrationManifestError(
        'LEDGER_CHECKSUM_MISMATCH',
        `Checksum/ukuran ledger [${expected.seqNo} ${expected.migrationName}] menyimpang dari manifest (expected ${expected.byteSize}B/${expected.sha256}, actual ${actual.byte_size}B/${actual.sha256_hex}).`
      );
    }
  }

  if (options?.requireComplete && rows.length !== manifest.length) {
    throw new MigrationManifestError(
      'MIGRATIONS_INCOMPLETE',
      `Migrasi database belum lengkap: terpasang ${rows.length}/${manifest.length} langkah manifest.`
    );
  }

  return { appliedCount: rows.length, rows };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// SL9-F1 (D-SL9-10 local preparation, 2026-12-02): PRODUCTION BOOTSTRAP MANIFEST.
// The historical staging step 23 (0003, sha256 a6dcc1d9...) refuses every database except mas_v4_sl2_dev / mas_v4_sl2_test*, so a fresh
// mas_v4_prod can never reach ledger 35 with APPROVED_MIGRATION_MANIFEST. The production manifest equals the staging manifest in every entry
// EXCEPT seq 23, which is the separately pinned production bootstrap variant 0003p (apps/server/db/production-migrations/). Staging keeps the
// original manifest and files byte-for-byte; the variant is never byte-identical to 0003 and never claims to be. Cross-use is refused:
// the production provider runs ONLY this manifest, every other provider refuses it, and production readiness verifies the ledger against it.
// ---------------------------------------------------------------------------------------------------------------------------------------
export const PRODUCTION_BOOTSTRAP_VARIANT_STEP23: ApprovedMigrationEntry = Object.freeze({
  seqNo: 23,
  migrationName: '0003p_production_bootstrap_default_privileges_and_isolation_marker.sql',
  relativePath: 'apps/server/db/production-migrations/0003p_production_bootstrap_default_privileges_and_isolation_marker.sql',
  sourceCategory: 'STANDALONE_POST_HARDENING',
  executionRole: 'mas_migrator',
  byteSize: 10516,
  sha256: '85c1465d744cf45bb35b1d89d2d48f86641cf099bb979c34d95095cbbc714a52',
  approvalClassification: 'APPROVED_STANDALONE',
  productionVariantOf: '0003_standalone_default_privileges_and_isolation_marker.sql',
});

export const PRODUCTION_MIGRATION_MANIFEST: readonly ApprovedMigrationEntry[] = Object.freeze(
  APPROVED_MIGRATION_MANIFEST.map((e) => (e.seqNo === PRODUCTION_BOOTSTRAP_VARIANT_STEP23.seqNo ? PRODUCTION_BOOTSTRAP_VARIANT_STEP23 : e))
);

const MANIFEST_ENTRY_FIELDS = ['seqNo', 'migrationName', 'relativePath', 'sourceCategory', 'executionRole', 'byteSize', 'sha256', 'approvalClassification', 'productionVariantOf'] as const;
function sameManifestEntry(a: ApprovedMigrationEntry, b: ApprovedMigrationEntry): boolean {
  return MANIFEST_ENTRY_FIELDS.every((k) => a[k] === b[k]);
}

/** True when the manifest carries a production bootstrap variant (it may then be used ONLY by the production provider). */
export function isProductionBootstrapManifest(manifest: readonly ApprovedMigrationEntry[]): boolean {
  return manifest.some((m) => typeof m.productionVariantOf === 'string');
}

/**
 * The production manifest contract: same length and identical entries as APPROVED_MIGRATION_MANIFEST, except seq 23, which must be EXACTLY the
 * pinned variant (identity, path, size, SHA-256, superseded step). Any other difference fails closed.
 */
export function assertProductionManifestContract(manifest: readonly ApprovedMigrationEntry[] = PRODUCTION_MIGRATION_MANIFEST): void {
  if (manifest.length !== APPROVED_MIGRATION_MANIFEST.length) {
    throw new MigrationManifestError('PRODUCTION_MANIFEST_CONTRACT', `Manifest produksi harus ${APPROVED_MIGRATION_MANIFEST.length} langkah, ditemukan ${manifest.length}.`);
  }
  const original = APPROVED_MIGRATION_MANIFEST[PRODUCTION_BOOTSTRAP_VARIANT_STEP23.seqNo - 1]!;
  if (original.migrationName !== PRODUCTION_BOOTSTRAP_VARIANT_STEP23.productionVariantOf || original.sha256 !== 'a6dcc1d9a78a0a9be9d41d02ede2680ef22cf21d6f3ffcd4f7be8f5002bbea37') {
    throw new MigrationManifestError('PRODUCTION_MANIFEST_CONTRACT', 'Langkah 23 staging yang digantikan varian produksi tidak sesuai identitas yang dipin.');
  }
  for (let i = 0; i < manifest.length; i += 1) {
    const p = manifest[i]!;
    const expected = p.seqNo === PRODUCTION_BOOTSTRAP_VARIANT_STEP23.seqNo ? PRODUCTION_BOOTSTRAP_VARIANT_STEP23 : APPROVED_MIGRATION_MANIFEST[i]!;
    if (!sameManifestEntry(p, expected)) {
      throw new MigrationManifestError('PRODUCTION_MANIFEST_CONTRACT', `Manifest produksi menyimpang dari kontrak pada seq_no=${i + 1} (${p.migrationName}).`);
    }
  }
}

/** Staging manifests never carry a production variant (cross-use guard). */
export function assertStagingManifestContract(manifest: readonly ApprovedMigrationEntry[] = APPROVED_MIGRATION_MANIFEST): void {
  if (isProductionBootstrapManifest(manifest)) {
    throw new MigrationManifestError('PRODUCTION_MANIFEST_OUTSIDE_PRODUCTION', 'Manifest dengan varian bootstrap produksi tidak boleh dipakai di luar target produksi.');
  }
}

function verifyProductionVariantFiles(standaloneDir: string, productionDir: string | undefined, variants: readonly ApprovedMigrationEntry[]): void {
  if (!productionDir || !fs.existsSync(productionDir)) {
    throw new MigrationManifestError('PRODUCTION_MIGRATIONS_DIR_MISSING', `Direktori migrasi produksi tidak ditemukan: ${String(productionDir)}`);
  }
  const listed = new Set(variants.map((v) => v.migrationName));
  for (const fname of fs.readdirSync(productionDir).sort()) {
    if (!fname.endsWith('.sql') || !listed.has(fname)) {
      throw new MigrationManifestError('UNAPPROVED_PRODUCTION_MIGRATION_FILE', `Berkas tak terdaftar di production-migrations/: ${fname}`);
    }
  }
  for (const v of variants) {
    const original = APPROVED_MIGRATION_MANIFEST.find((a) => a.migrationName === v.productionVariantOf);
    const p = path.join(standaloneDir, String(v.productionVariantOf));
    if (!original || !fs.existsSync(p)) {
      throw new MigrationManifestError('SUPERSEDED_ORIGINAL_MISSING', `Langkah staging asli yang digantikan tidak ditemukan: ${String(v.productionVariantOf)}`);
    }
    const buf = fs.readFileSync(p);
    if (buf.length !== original.byteSize || crypto.createHash('sha256').update(buf).digest('hex') !== original.sha256) {
      throw new MigrationManifestError('SUPERSEDED_ORIGINAL_MODIFIED', `Langkah staging asli ${original.migrationName} termodifikasi (harus tetap byte-identik).`);
    }
  }
}
