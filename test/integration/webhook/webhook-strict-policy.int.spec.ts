import { startStack, type StackHandle } from '../../support/containers.js';
import { bearer, newOwner } from '../../support/scenario.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Traducción de webhook/WebhookStrictPolicyIT.java: como en producción, sin los interruptores de desarrollo.
let stack: StackHandle;
let testApp: TestApp;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack, { EINVOICE_WEBHOOKS_ENABLED: 'true' });
}, 300_000);
afterAll(async () => {
  await testApp?.close();
  await stack?.stop();
});

it('anAddressThatIsNotPublicHttpsIsNotRegistered', async () => {
  const { token: owner } = await newOwner(testApp.http);
  const create = (url: string) =>
    testApp.http
      .post('/api/v1/webhooks/subscriptions')
      .set('Authorization', bearer(owner))
      .send({ url, eventTypes: ['document.authorized'] });

  for (const url of [
    'http://93.184.216.34/x',
    'https://localhost/x',
    'https://127.0.0.1/x',
    'https://10.0.0.1/x',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/x',
    'https://192.168.1.10:8443/x',
  ]) {
    const res = await create(url);
    expect(res.status, url).toBe(422);
    expect(res.body.errorCode, url).toBe('WEBHOOK_URL_NOT_ALLOWED');
  }
  await create('https://93.184.216.34/x').expect(201);
  const listed = await testApp.http
    .get('/api/v1/webhooks/subscriptions')
    .set('Authorization', bearer(owner))
    .expect(200);
  expect(listed.body).toHaveLength(1);
});
