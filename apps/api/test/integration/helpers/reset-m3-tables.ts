import type { Pool } from 'pg';

export interface ResetTablesOptions {
  readonly resetInstanceMeta?: boolean;
  readonly resetSystemSettings?: boolean;
  readonly preserveBuiltinRoles?: boolean;
}

/**
 * FK-ordered cleanup covering all M1/M2/M3 platform tables so tests sharing an
 * ephemeral PostgreSQL 18 instance never leak rows into subsequent spec files.
 * By default, preserves builtin roles (`is_builtin = true`) and their permissions
 * as seeded by the platform migrations.
 */
export async function resetPlatformTables(
  pool: Pool,
  options: ResetTablesOptions = {},
): Promise<void> {
  const {
    resetInstanceMeta = true,
    resetSystemSettings = false,
    preserveBuiltinRoles = true,
  } = options;

  if (resetInstanceMeta) {
    await pool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
  }

  // Child / leaf tables first (strict FK order)
  await pool.query('DELETE FROM abi_exploration_clarification');
  await pool.query('DELETE FROM abi_exploration_presentation');
  await pool.query('DELETE FROM abi_exploration_query_result');
  await pool.query('DELETE FROM abi_agent_task_event');
  await pool.query('DELETE FROM abi_agent_message');
  await pool.query('DELETE FROM abi_model_usage');
  await pool.query('DELETE FROM abi_agent_task');
  await pool.query('DELETE FROM abi_agent_request_seal');
  await pool.query('DELETE FROM abi_agent_conversation');
  await pool.query('DELETE FROM abi_agent_rate_bucket');
  await pool.query('DELETE FROM abi_resource_grant');
  await pool.query('DELETE FROM abi_model');
  await pool.query('DELETE FROM abi_model_provider_secret');
  await pool.query('DELETE FROM abi_model_provider');
  await pool.query('DELETE FROM abi_data_source_approved_column');
  await pool.query('DELETE FROM abi_data_source_schema_snapshot');
  await pool.query('DELETE FROM abi_data_source_secret');
  await pool.query('DELETE FROM abi_data_source');
  await pool.query('DELETE FROM abi_operation_audit_log');
  await pool.query('DELETE FROM abi_access_log');
  await pool.query('DELETE FROM abi_user_session_refresh_history');
  await pool.query('DELETE FROM abi_user_session');
  await pool.query('DELETE FROM abi_user_invitation');
  await pool.query('DELETE FROM abi_role_member');
  if (preserveBuiltinRoles) {
    await pool.query(
      'DELETE FROM abi_role_permission WHERE role_id IN (SELECT id FROM abi_role WHERE is_builtin = false)',
    );
    await pool.query('DELETE FROM abi_role WHERE is_builtin = false');
  } else {
    await pool.query('DELETE FROM abi_role_permission');
    await pool.query('DELETE FROM abi_role');
  }
  await pool.query('DELETE FROM abi_user');

  if (resetSystemSettings) {
    await pool.query('DELETE FROM abi_system_setting');
  }
}
