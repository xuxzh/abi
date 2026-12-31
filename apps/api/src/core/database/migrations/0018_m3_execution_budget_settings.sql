-- M3-15: Execution budget and rate-limit policy settings
-- Reserved migration version 0018 per ticket #34.
-- ADR 0004 Q43, Q44, Q47, Q50.

INSERT INTO abi_system_setting (key, value, version)
VALUES
  ('agent.maxActiveTasksPerUser', '2'::jsonb, 1),
  ('agent.maxActiveTasksGlobal', '8'::jsonb, 1),
  ('agent.taskRateLimitPerUserPerMinute', '20'::jsonb, 1),
  ('agent.maxModelCallsPerTask', '6'::jsonb, 1),
  ('agent.maxModelRetriesPerStep', '2'::jsonb, 1),
  ('agent.maxToolCallsPerTask', '10'::jsonb, 1),
  ('agent.maxInputBytes', '32768'::jsonb, 1),
  ('agent.maxOutputTokens', '4096'::jsonb, 1),
  ('agent.taskTimeoutMs', '180000'::jsonb, 1),
  ('agent.modelRequestTimeoutMs', '90000'::jsonb, 1),
  ('agent.upstreamIdleTimeoutMs', '30000'::jsonb, 1),
  ('agent.cancelGraceMs', '5000'::jsonb, 1)
ON CONFLICT (key) DO NOTHING;
