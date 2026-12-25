-- Los pagos de las suscripciones, que la administración registra a mano. Cada uno pone el plan y la
-- vigencia de la cuenta; aquí queda qué se pagó, qué cubre y cómo estaba la cuenta antes, para anularlo.

CREATE TABLE subscription_payments (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 -- El orden en que se registraron: se asigna con la cuenta bloqueada. created_at es el comienzo de la
 -- transacción y no sirve para saber cuál fue el último.
 number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
 account_user_id uuid NOT NULL REFERENCES users(id),
 plan varchar(20) NOT NULL REFERENCES plans(code),
 period varchar(10) NOT NULL CHECK (period IN ('MONTHLY','YEARLY')),
 -- Lo recibido, en dólares: puede llevar IVA o descuento y no coincidir con el precio del plan.
 amount numeric(10,2) NOT NULL CHECK (amount > 0),
 paid_on date NOT NULL,
 method varchar(10) NOT NULL CHECK (method IN ('TRANSFER','DEPOSIT','CASH','CARD','OTHER')),
 reference varchar(100),
 note varchar(500),
 -- Primer y último día (fecha de Ecuador) que cubre.
 covers_from date NOT NULL,
 covers_to date NOT NULL,
 -- Cómo estaba la cuenta antes del pago.
 previous_plan varchar(20) NOT NULL REFERENCES plans(code),
 previous_status varchar(20) NOT NULL,
 previous_valid_until date,
 -- Repetir el envío con la misma clave devuelve el mismo pago.
 idempotency_key varchar(100) NOT NULL,
 request_hash char(64) NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 created_by uuid NOT NULL REFERENCES users(id),
 voided_at timestamptz,
 voided_by uuid REFERENCES users(id),
 void_reason varchar(300),
 CONSTRAINT subscription_payments_covers_check CHECK (covers_to >= covers_from),
 CONSTRAINT subscription_payments_void_check CHECK (num_nonnulls(voided_at, voided_by, void_reason) IN (0, 3)),
 CONSTRAINT subscription_payments_idempotency_key UNIQUE (account_user_id, idempotency_key)
);
CREATE INDEX idx_subscription_payments_account ON subscription_payments (account_user_id, number DESC);

-- Un pago no se borra ni se altera: lo único que admite es anularse, una vez.
CREATE FUNCTION protect_subscription_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'UPDATE' THEN
  IF OLD.voided_at IS NULL AND NEW.voided_at IS NOT NULL
     AND to_jsonb(OLD) - ARRAY['voided_at','voided_by','void_reason']
       = to_jsonb(NEW) - ARRAY['voided_at','voided_by','void_reason'] THEN
   RETURN NEW;
  END IF;
 END IF;
 RAISE EXCEPTION 'Un pago registrado solo se puede anular' USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER subscription_payments_protected BEFORE UPDATE OR DELETE ON subscription_payments
 FOR EACH ROW EXECUTE FUNCTION protect_subscription_payment();
CREATE TRIGGER subscription_payments_no_truncate BEFORE TRUNCATE ON subscription_payments
 FOR EACH STATEMENT EXECUTE FUNCTION protect_subscription_payment();
