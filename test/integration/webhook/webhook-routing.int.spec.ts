import { randomUUID } from 'node:crypto';
import { connect, type Channel, type ChannelModel } from 'amqplib';
import pg from 'pg';
import {
  declareTopology,
  DELIVER_QUEUE,
  ISSUE_QUEUE,
  WEBHOOK_DEAD_LETTER_QUEUE,
  WEBHOOK_QUEUE,
} from '../../../src/orchestration/messaging.js';
import { OutboxRelay } from '../../../src/orchestration/outbox-relay.js';
import { startStack, type StackHandle } from '../../support/containers.js';
import { newOwner } from '../../support/scenario.js';
import { startTestApp, type TestApp } from '../../support/test-app.js';

// Traducción de webhook/WebhookRoutingIT.java: los avisos tienen su propia cola, así que un receptor lento no retrasa
// al SRI ni al correo. Con el worker apagado nadie consume.
let stack: StackHandle;
let testApp: TestApp;
let db: pg.Client;
let amqp: ChannelModel;
let channel: Channel;
let relay: OutboxRelay;
let tenant: string;

beforeAll(async () => {
  stack = await startStack();
  testApp = await startTestApp(stack);
  db = new pg.Client({ connectionString: stack.databaseUrl });
  await db.connect();
  amqp = await connect(stack.rabbitUrl);
  channel = await amqp.createChannel();
  await declareTopology(channel);
  relay = testApp.app.get(OutboxRelay);
}, 300_000);
afterAll(async () => {
  await amqp?.close().catch(() => undefined);
  await db?.end();
  await testApp?.close();
  await stack?.stop();
});

async function publishAll(): Promise<void> {
  while ((await relay.publishPending()) > 0);
}

/** Vacía la cola y devuelve los agregados de los mensajes que tenía. */
async function drain(queue: string): Promise<string[]> {
  const documents: string[] = [];
  for (let empty = 0; empty < 3;) {
    const message = await channel.get(queue, { noAck: true });
    if (message === false) {
      empty++;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } else {
      documents.push((JSON.parse(message.content.toString('utf8')) as { documentId: string }).documentId);
    }
  }
  return documents;
}

beforeEach(async () => {
  tenant = (await newOwner(testApp.http)).tenant;
  // Lo que dejaron otras pruebas se publica antes de vaciar las colas.
  await publishAll();
  for (const queue of [ISSUE_QUEUE, DELIVER_QUEUE, WEBHOOK_QUEUE, WEBHOOK_DEAD_LETTER_QUEUE]) {
    await channel.purgeQueue(queue);
  }
});

async function event(type: string): Promise<string> {
  const aggregate = randomUUID();
  await db.query("INSERT INTO outbox_events (tenant_id, aggregate_id, event_type, payload) VALUES ($1, $2, $3, '{}')", [
    tenant,
    aggregate,
    type,
  ]);
  return aggregate;
}

it('dueNotificationsGoToTheirOwnQueue', async () => {
  const due = await event('WEBHOOK_DUE');
  const test = await event('WEBHOOK_TEST');
  const authorized = await event('DOCUMENT_AUTHORIZED');
  const reserved = await event('INVOICE_RESERVED');

  await publishAll();

  expect((await drain(WEBHOOK_QUEUE)).sort()).toEqual([due, test].sort());
  expect(await drain(DELIVER_QUEUE)).toEqual([authorized]);
  expect(await drain(ISSUE_QUEUE)).toEqual([reserved]);
});

it('aRejectedMessageGoesToItsOwnDeadLetterQueue', async () => {
  const due = await event('WEBHOOK_DUE');
  await publishAll();

  const message = await vi.waitFor(async () => {
    const got = await channel.get(WEBHOOK_QUEUE);
    if (got === false) throw new Error('aún no llegó');
    return got;
  });
  channel.reject(message, false);

  expect(await drain(WEBHOOK_DEAD_LETTER_QUEUE)).toEqual([due]);
  expect(await drain(WEBHOOK_QUEUE)).toEqual([]);
});
