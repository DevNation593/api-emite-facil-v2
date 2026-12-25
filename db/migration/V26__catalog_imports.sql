-- Historial de cargas masivas de clientes y productos: quién cargó qué archivo y con qué resultado. El archivo no
-- se guarda: tiene datos personales.
CREATE TABLE catalog_imports (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant_id uuid NOT NULL REFERENCES tenants(id),
 kind varchar(20) NOT NULL CHECK (kind IN ('CUSTOMERS','PRODUCTS')),
 file_name varchar(255) NOT NULL,
 file_sha256 varchar(64) NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
 row_count integer NOT NULL CHECK (row_count > 0),
 created_count integer NOT NULL CHECK (created_count >= 0),
 updated_count integer NOT NULL CHECK (updated_count >= 0),
 unchanged_count integer NOT NULL CHECK (unchanged_count >= 0),
 created_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 CHECK (row_count = created_count + updated_count + unchanged_count)
);
CREATE INDEX idx_catalog_imports_tenant ON catalog_imports (tenant_id, created_at DESC, id);
CREATE TRIGGER catalog_imports_append_only BEFORE UPDATE OR DELETE ON catalog_imports
 FOR EACH ROW EXECUTE FUNCTION reject_change_to_append_only();
CREATE TRIGGER catalog_imports_no_truncate BEFORE TRUNCATE ON catalog_imports
 FOR EACH STATEMENT EXECUTE FUNCTION reject_change_to_append_only();
