-- El plan pasa de la empresa a la cuenta de su propietario, como lo vende la portada: cada plan fija
-- cuántos comprobantes autorizados en producción entran al mes y cuántas empresas lleva la cuenta. Los
-- submódulos siguen por empresa. V21 queda para los archivos en el bucket (PR aparte).

CREATE TABLE account_subscriptions (
 user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 plan varchar(20) NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE','ENTREPRENEUR','SME','ENTERPRISE')),
 -- Gratis es para siempre: una cuenta nueva queda activa, no en prueba.
 status varchar(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('TRIAL','ACTIVE','SUSPENDED','CANCELLED')),
 -- Último día (fecha de Ecuador) en que la cuenta puede emitir; null, sin vencimiento.
 valid_until date,
 updated_at timestamptz NOT NULL DEFAULT now(),
 -- Quién la cambió por última vez; null mientras siga la que se creó con la primera empresa.
 updated_by uuid REFERENCES users(id)
);

-- La cuenta que paga la empresa: la de quien la creó por la API. Null en una empresa creada por otro
-- camino y sin propietario: no tiene plan y no emite.
ALTER TABLE tenant_subscriptions ADD COLUMN account_user_id uuid REFERENCES users(id);
CREATE INDEX idx_tenant_subscriptions_account ON tenant_subscriptions (account_user_id);

UPDATE tenant_subscriptions s
   SET account_user_id = (
     SELECT m.user_id FROM memberships m
      WHERE m.tenant_id = s.tenant_id AND m.role = 'OWNER'
      ORDER BY (m.status = 'ACTIVE') DESC, m.created_at, m.id
      LIMIT 1);

-- Cada cuenta se queda con el plan más alto de sus empresas. Las que seguían como se crearon (en prueba,
-- sin que nadie las cambiara) quedan activas, como una cuenta nueva.
INSERT INTO account_subscriptions (user_id, plan, status, valid_until, updated_at, updated_by)
SELECT DISTINCT ON (s.account_user_id)
       s.account_user_id,
       s.plan,
       CASE WHEN s.status = 'TRIAL' AND s.updated_by IS NULL THEN 'ACTIVE' ELSE s.status END,
       s.valid_until,
       s.updated_at,
       s.updated_by
  FROM tenant_subscriptions s
 WHERE s.account_user_id IS NOT NULL
 ORDER BY s.account_user_id,
          array_position(ARRAY['ENTERPRISE','SME','ENTREPRENEUR','FREE']::varchar[], s.plan),
          s.updated_at DESC;

ALTER TABLE tenant_subscriptions
  DROP COLUMN plan,
  DROP COLUMN status,
  DROP COLUMN valid_until;

-- El cupo cuenta los comprobantes de producción autorizados en el mes y los que siguen en trámite.
CREATE INDEX idx_fiscal_documents_production_authorized ON fiscal_documents (tenant_id, authorized_at)
 WHERE environment = '2' AND state = 'AUTHORIZED';
CREATE INDEX idx_fiscal_documents_production_in_progress ON fiscal_documents (tenant_id)
 WHERE environment = '2' AND state NOT IN ('AUTHORIZED','RETURNED','NOT_AUTHORIZED','XSD_INVALID');
