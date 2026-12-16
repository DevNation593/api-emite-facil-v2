-- Suscripciones de las empresas y administración de la plataforma (panel de administración de la web).
-- Cada empresa tiene una suscripción con su plan, su estado, su vigencia y los submódulos de comprobantes
-- que puede usar. Solo una cuenta con platform_admin la cambia; no hay endpoint que conceda esa marca: se
-- pone a mano en la base (docs/10-security.md).

ALTER TABLE users ADD COLUMN platform_admin boolean NOT NULL DEFAULT false;

CREATE TABLE tenant_subscriptions (
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 plan varchar(20) NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE','ENTREPRENEUR','SME','ENTERPRISE')),
 status varchar(20) NOT NULL DEFAULT 'TRIAL' CHECK (status IN ('TRIAL','ACTIVE','SUSPENDED','CANCELLED')),
 -- Último día (fecha de Ecuador) en que la empresa puede emitir; null, sin vencimiento.
 valid_until date,
 modules varchar(30)[] NOT NULL DEFAULT ARRAY['INVOICE','CREDIT_NOTE','DEBIT_NOTE']::varchar(30)[]
   CHECK (modules <@ ARRAY['INVOICE','DEBIT_NOTE','CREDIT_NOTE','DELIVERY_GUIDE','PURCHASE_SETTLEMENT','WITHHOLDING']::varchar(30)[]),
 updated_at timestamptz NOT NULL DEFAULT now(),
 -- Quién la cambió por última vez; null mientras siga la que se creó con la empresa.
 updated_by uuid REFERENCES users(id)
);

-- Toda empresa tiene su suscripción desde que existe, se cree por la API o por otro camino: una empresa
-- nueva queda en prueba, sin vencimiento, con los comprobantes que la API emite.
CREATE FUNCTION create_tenant_subscription() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO tenant_subscriptions (tenant_id) VALUES (NEW.id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER tenants_create_subscription AFTER INSERT ON tenants
 FOR EACH ROW EXECUTE FUNCTION create_tenant_subscription();

-- Las empresas que ya existían siguen emitiendo como hasta ahora: activas, sin vencimiento y con los
-- comprobantes que la API emite.
INSERT INTO tenant_subscriptions (tenant_id, status)
SELECT id, 'ACTIVE' FROM tenants;
