CREATE TABLE IF NOT EXISTS abi_instance_meta (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  schema_baseline TEXT NOT NULL,
  initialized_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO abi_instance_meta (id, schema_baseline)
VALUES (1, 'm0')
ON CONFLICT (id) DO NOTHING;
