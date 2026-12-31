import type { AuthUserRole } from '@abi/shared';
import { ApiClientError } from '@/lib/http';

export const USERS_PAGE_SIZE = 20;

export function formatApiError(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.errors && error.errors.length > 0) {
      return `${error.message}: ${error.errors.map((e) => e.message).join('; ')}`;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export function toggleRoleSelection(current: readonly string[], roleId: string): string[] {
  return current.includes(roleId)
    ? current.filter((id) => id !== roleId)
    : [...current, roleId];
}

export function RoleCheckboxes({
  roles,
  selectedRoleIds,
  onToggle,
  prefix,
}: {
  readonly roles: readonly AuthUserRole[];
  readonly selectedRoleIds: readonly string[];
  readonly onToggle: (roleId: string) => void;
  readonly prefix: string;
}) {
  return (
    <div className="flex flex-wrap gap-3">
      {roles.map((role) => {
        const checked = selectedRoleIds.includes(role.id);
        const inputId = `${prefix}-role-${role.id}`;
        return (
          <label
            key={role.id}
            htmlFor={inputId}
            className="flex cursor-pointer items-center gap-1.5 rounded-sm border border-border px-2.5 py-1.5 text-sm"
          >
            <input
              id={inputId}
              type="checkbox"
              checked={checked}
              onChange={() => onToggle(role.id)}
              className="h-3.5 w-3.5 accent-primary"
            />
            <span>{role.name}</span>
          </label>
        );
      })}
    </div>
  );
}
