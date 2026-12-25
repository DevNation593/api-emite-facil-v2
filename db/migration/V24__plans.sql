-- Los planes pasan del código a la base, para que la administración de la plataforma cambie sus precios y
-- cupos sin un despliegue.

CREATE TABLE plans (
 -- El code identifica el plan en la API y no cambia nunca.
 code varchar(20) PRIMARY KEY CHECK (code ~ '^[A-Z0-9_]+$'),
 -- Para la auditoría, que identifica lo que cambió por uuid.
 id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 name varchar(60) NOT NULL,
 description varchar(200) NOT NULL DEFAULT '',
 -- En dólares y sin IVA. Sin precio anual, el plan solo se paga por mes.
 monthly_price numeric(10,2) NOT NULL CHECK (monthly_price >= 0),
 yearly_price numeric(10,2) CHECK (yearly_price >= 0),
 -- Comprobantes autorizados en producción al mes; null, sin límite.
 document_quota integer CHECK (document_quota > 0),
 -- Si sale en la portada y se puede asignar. Quien ya lo tiene lo conserva aunque deje de ofrecerse.
 offered boolean NOT NULL DEFAULT true,
 featured boolean NOT NULL DEFAULT false,
 position integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 -- Null mientras siga como lo dejó la migración.
 updated_by uuid REFERENCES users(id),
 -- Gratis es el plan de las cuentas nuevas: siempre se ofrece y no cuesta.
 CONSTRAINT plans_free_check CHECK (code <> 'FREE' OR (offered AND monthly_price = 0 AND yearly_price IS NULL))
);
CREATE UNIQUE INDEX plans_name_key ON plans (lower(name));

INSERT INTO plans (code, name, description, monthly_price, yearly_price, document_quota, featured, position) VALUES
 ('FREE', 'Gratis', 'Para facturar de vez en cuando o probar con un cliente real.', 0, NULL, 15, false, 1),
 ('ENTREPRENEUR', 'Emprendedor', 'Profesionales y negocios pequeños que facturan cada semana.', 4, 40, 80, false, 2),
 ('SME', 'Pyme', 'Ventas diarias, o un punto de venta que emite por la API.', 9, 90, 250, true, 3),
 ('ENTERPRISE', 'Empresa', 'Negocios y sistemas con volumen alto.', 19, 190, NULL, false, 4);

-- La clave foránea sustituye a la lista cerrada, y además impide borrar un plan que alguien tiene.
ALTER TABLE account_subscriptions
  DROP CONSTRAINT account_subscriptions_plan_check,
  ADD CONSTRAINT account_subscriptions_plan_fkey FOREIGN KEY (plan) REFERENCES plans(code);
