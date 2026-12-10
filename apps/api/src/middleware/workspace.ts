import type { MiddlewareHandler } from 'hono';
import { can, isRole, type Permission } from '@docupilot/shared';
import { forbidden, notFound } from '../errors';
import { requireFirestore } from '../firestoreDeps';
import { getMemberRole } from '../store/identity';
import type { AppVariables } from '../types';

/**
 * user → workspace → permissão. Quem não é membro recebe 404 (não revela a existência do
 * workspace); quem é membro sem a permissão recebe 403. Custo: 1 leitura no Firestore.
 */
export function requireWorkspacePermission(
  permission: Permission,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    const workspaceId = c.req.param('workspaceId');
    if (!workspaceId) throw notFound();
    const user = c.get('user');
    const role = await getMemberRole(requireFirestore(c.get('deps')), workspaceId, user.id);
    if (!role || !isRole(role)) throw notFound();
    if (!can(role, permission)) throw forbidden();
    c.set('member', { workspaceId, role, permission });
    return next();
  };
}
