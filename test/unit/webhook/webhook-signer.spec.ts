import { newWebhookSecret, signWebhook, webhookKey } from '../../../src/webhook/webhook-signer.js';

// Traducción de webhook/WebhookSignerTest.java.
it('signsAsTheStandardWebhooksConventionSays', () => {
  const key = webhookKey('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
  expect(signWebhook(key, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, Buffer.from('{"test": 2432232314}'))).toBe(
    'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
  );
});

it('signsWithA32ByteKey', () => {
  const key = webhookKey('whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=');
  expect(
    signWebhook(
      key,
      '3f2b0c1e-0d6e-4a57-9c1b-7a3c5d9e8f10',
      1790000000,
      Buffer.from('{"eventType":"document.authorized"}'),
    ),
  ).toBe('v1,NNOva43Ll/DePlhtL06SOqJD6BomR01TtHSXIFlC3TA=');
});

it('theSignatureCoversIdentifierTimeAndBody', () => {
  const key = webhookKey(newWebhookSecret());
  const body = Buffer.from('{}');
  const signature = signWebhook(key, 'a', 1, body);
  expect(signWebhook(key, 'a', 1, body)).toBe(signature);
  expect(signWebhook(key, 'b', 1, body)).not.toBe(signature);
  expect(signWebhook(key, 'a', 2, body)).not.toBe(signature);
  expect(signWebhook(key, 'a', 1, Buffer.from('{ }'))).not.toBe(signature);
  expect(signWebhook(webhookKey(newWebhookSecret()), 'a', 1, body)).not.toBe(signature);
});

it('everySecretIsNewAndHas32RandomBytes', () => {
  const secrets = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const secret = newWebhookSecret();
    expect(secret.startsWith('whsec_')).toBe(true);
    expect(Buffer.from(secret.slice(6), 'base64')).toHaveLength(32);
    expect(webhookKey(secret)).toHaveLength(32);
    secrets.add(secret);
  }
  expect(secrets.size).toBe(100);
});

it('aMalformedSecretIsRefused', () => {
  expect(() => webhookKey('sin-prefijo')).toThrow('El secreto no tiene el formato esperado');
  expect(() => webhookKey('whsec_no es base64')).toThrow();
  expect(() => webhookKey(null)).toThrow('El secreto no tiene el formato esperado');
});
