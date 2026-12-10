import { emulatorTokenProvider, serviceAccountTokenProvider, type ServiceAccount } from './auth';
import { Firestore } from './client';
import type { Env } from '../types';

/**
 * Monta o cliente a partir das variáveis do Worker. Sem configuração devolve `null` (R4).
 * Emulador (desenvolvimento): FIRESTORE_EMULATOR_HOST. Produção: FIREBASE_PROJECT_ID + segredo
 * FIREBASE_SERVICE_ACCOUNT (JSON da chave da service account).
 */
export function buildFirestore(env: Env): Firestore | null {
  const projectId = env.FIREBASE_PROJECT_ID;
  if (!projectId) return null;
  if (env.FIRESTORE_EMULATOR_HOST) {
    return new Firestore({
      projectId,
      baseUrl: `http://${env.FIRESTORE_EMULATOR_HOST}`,
      tokenProvider: emulatorTokenProvider,
    });
  }
  if (!env.FIREBASE_SERVICE_ACCOUNT) return null;
  let sa: ServiceAccount;
  try {
    sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT) as ServiceAccount;
  } catch {
    return null;
  }
  if (!sa.client_email || !sa.private_key) return null;
  return new Firestore({ projectId, tokenProvider: serviceAccountTokenProvider(sa) });
}
