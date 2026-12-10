import { AppError } from './errors';
import type { Firestore } from './firestore/client';
import type { AppDeps } from './types';

/** Devolve o Firestore ou responde 503 (R4: nada finge funcionar sem o banco configurado). */
export function requireFirestore(deps: AppDeps): Firestore {
  if (!deps.fs) {
    throw new AppError('SERVICE_NOT_CONFIGURED', 503, 'O Firestore ainda não foi configurado.');
  }
  return deps.fs;
}
