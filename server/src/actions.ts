export const tenantCreateActions = ['create_member', 'create_group', 'create_invite'] as const;
export const tenantAuditActions = ['read_audit'] as const;
export const platformCreateActions = ['create_tenant', 'create_tenant_registration_invitation', 'create_provider', 'create_model', 'create_rate', 'create_agent_release', 'create_desktop_release', 'topup'] as const;

export function tenantActions(role: string) {
  if (role === 'owner') return [...tenantCreateActions, 'update_contract', 'assign_role:admin', 'assign_role:group_admin', 'assign_role:member', ...tenantAuditActions, 'read_commerce_statement'];
  if (role === 'admin') return ['create_group', 'assign_role:member'];
  return [];
}
