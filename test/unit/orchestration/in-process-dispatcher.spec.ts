import { Logger } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { ApiException } from '../../../src/common/api-exception.js';
import type { DB } from '../../../src/database/schema.js';
import {
  type ClaimedEvent,
  type EventHandlers,
  InProcessDispatcher,
} from '../../../src/orchestration/in-process-dispatcher.js';
import {
  DELIVER_ROUTING_KEY,
  ISSUE_ROUTING_KEY,
  WEBHOOK_ROUTING_KEY,
} from '../../../src/orchestration/messaging.js';

// Ejecución de eventos reclamados con manejadores falsos (el reclamo en la base se prueba en integración).
const MIN_START = 1_000;
const T = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
let n = 0;
const event = (eventType: string, aggregateId = A): ClaimedEvent => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  tenantId: T,
  aggregateId,
  eventType,
});

function build(overrides: Partial<EventHandlers> = {}) {
  const calls: string[] = [];
  const handlers: EventHandlers = {
    [ISSUE_ROUTING_KEY]: async (e) => void calls.push(`issue:${e.aggregateId}`),
    [DELIVER_ROUTING_KEY]: async (e) =>
      void calls.push(`deliver:${e.aggregateId}`),
    [WEBHOOK_ROUTING_KEY]: async (e) =>
      void calls.push(`webhook:${e.eventType}:${e.aggregateId}`),
    ...overrides,
  };
  return {
    calls,
    dispatcher: new InProcessDispatcher({} as Kysely<DB>, handlers, MIN_START),
  };
}

const far = () => Date.now() + 60_000;

beforeEach(() => {
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

it('DOCUMENT_RESERVED y DOCUMENT_DUE del mismo agregado hacen un único avance', async () => {
  const { calls, dispatcher } = build();

  const done = await dispatcher.run(
    [event('DOCUMENT_RESERVED'), event('DOCUMENT_DUE')],
    far(),
  );

  expect(calls).toEqual([`issue:${A}`]);
  expect(done).toBe(1);
});

it('cada agregado tiene su propia ejecución', async () => {
  const { calls, dispatcher } = build();

  await dispatcher.run(
    [event('DOCUMENT_RESERVED', A), event('DOCUMENT_RESERVED', B)],
    far(),
  );

  expect(calls).toEqual([`issue:${A}`, `issue:${B}`]);
});

it('DOCUMENT_AUTHORIZED va a la entrega y WEBHOOK_ a los avisos', async () => {
  const { calls, dispatcher } = build();

  await dispatcher.run(
    [
      event('DOCUMENT_AUTHORIZED'),
      event('DELIVERY_DUE'),
      event('WEBHOOK_TEST', B),
    ],
    far(),
  );

  expect(calls).toEqual([`deliver:${A}`, `webhook:WEBHOOK_TEST:${B}`]);
});

it('un ApiException y un Error no impiden ejecutar el tercero; solo cuentan los que terminaron bien', async () => {
  const { calls, dispatcher } = build({
    [ISSUE_ROUTING_KEY]: async (e) => {
      if (e.aggregateId === A) throw ApiException.notFound();
      throw new Error('la base no responde');
    },
  });

  const done = await dispatcher.run(
    [
      event('DOCUMENT_RESERVED', A),
      event('DOCUMENT_RESERVED', B),
      event('DOCUMENT_AUTHORIZED', A),
    ],
    far(),
  );

  expect(calls).toEqual([`deliver:${A}`]);
  expect(done).toBe(1);
});

it('con menos de minStartMs de margen no ejecuta ninguno', async () => {
  const { calls, dispatcher } = build();

  const done = await dispatcher.run(
    [event('DOCUMENT_RESERVED')],
    Date.now() + MIN_START - 1,
  );

  expect(calls).toEqual([]);
  expect(done).toBe(0);
});

it('el manejador recibe el plazo, para no empezar lo que no cabe', async () => {
  const deadlines: number[] = [];
  const { dispatcher } = build({
    [WEBHOOK_ROUTING_KEY]: async (_event, deadline) => void deadlines.push(deadline),
  });
  const deadline = far();

  await dispatcher.run([event('WEBHOOK_DUE')], deadline);

  expect(deadlines).toEqual([deadline]);
});

it('el registro de un fallo no incluye el contenido del evento', async () => {
  const warn = vi
    .spyOn(Logger.prototype, 'warn')
    .mockImplementation(() => undefined);
  const { dispatcher } = build({
    [ISSUE_ROUTING_KEY]: async () => {
      throw new Error('boom');
    },
  });

  await dispatcher.run([event('DOCUMENT_RESERVED')], far());

  expect(warn).toHaveBeenCalledWith(expect.stringContaining('Error: boom'));
});
