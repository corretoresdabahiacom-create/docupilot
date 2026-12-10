import type { Permission, Role } from '@docupilot/shared';
import type { FolderAccess } from './access';
import type { Firestore } from './firestore/client';
import type { StorageProvider } from './storage/types';

/** Bindings e segredos do Worker. Tudo opcional é "não configurado" (R4). */
export interface Env {
  STORAGE_BUCKET?: R2Bucket;
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string;
  SUPABASE_S3_ENDPOINT?: string;
  SUPABASE_S3_REGION?: string;
  SUPABASE_S3_ACCESS_KEY_ID?: string;
  SUPABASE_S3_SECRET_ACCESS_KEY?: string;
  SUPABASE_S3_BUCKET?: string;
  TURNSTILE_SECRET?: string;
  ENVIRONMENT?: string;
  ALLOWED_ORIGINS?: string;
  PBKDF2_ITERATIONS?: string;
  PII_ENCRYPTION_KEY?: string;
  /** Firebase/Firestore (Fase 9). ID do projeto, ex.: `docupilor`. */
  FIREBASE_PROJECT_ID?: string;
  /** JSON da service account (segredo): `wrangler secret put FIREBASE_SERVICE_ACCOUNT`. */
  FIREBASE_SERVICE_ACCOUNT?: string;
  /** Só desenvolvimento/testes: `127.0.0.1:8080` aponta para o emulador do Firestore. */
  FIRESTORE_EMULATOR_HOST?: string;
}

/** Configuração efetiva usada pelo app (separada de Env para facilitar testes). */
export interface AppConfig {
  environment: 'development' | 'production' | 'test';
  allowedOrigins: string[];
  turnstileSecret?: string;
  /** Chave AES-GCM (base64, 32 bytes) dos perfis de dados pessoais. Ausente = recurso desligado. */
  piiKey?: string;
  /** Só testes: reduz os limites do motor de workflow (timeout/retry). */
  workflowLimits?: { stepTimeoutMs?: number; totalTimeoutMs?: number; maxRetries?: number };
  /** `false` quando o Worker está sem Firestore configurado (R4). Ausente nos testes = configurado. */
  databaseConfigured?: boolean;
  pbkdf2Iterations: number;
  fetchImpl?: typeof fetch;
}

export interface AppDeps {
  /** Firestore (banco único desde a Fase 9). `null` = não configurado (R4). */
  fs: Firestore | null;
  storage: StorageProvider | null;
  config: AppConfig;
}

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  isPlatformAdmin: boolean;
}

export interface WorkspaceMember {
  workspaceId: string;
  role: Role;
  /** Permissão exigida pela rota (usada na checagem de acesso por pasta). */
  permission?: Permission;
}

export type AppVariables = {
  deps: AppDeps;
  user: AuthUser;
  member: WorkspaceMember;
  folderAccess?: FolderAccess;
};
