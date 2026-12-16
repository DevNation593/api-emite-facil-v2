#!/usr/bin/env node
// Escribe cases/e6.json, los casos de sondeo de E6: suscripciones a avisos, su historial y reintento, la
// preparación y activación de producción y el endpoint Prometheus. Uso: node tools/java-probe/make-cases-e6.mjs
// Parten del escenario con `hooks.seedWebhookDeliveries` (ver `runScenario`): `{subscriptionId}` con los avisos
// sembrados (`{webhookSentId}`, `{webhookFailedId}`, `{webhookTestFailedId}`, `{webhookPendingId}`,
// `{webhookSendingId}`), `{disabledSubscriptionId}` apagada con `{disabledWebhookFailedId}`, `{otherSubscriptionId}`
// y `{otherTaxpayerId}` de otra empresa, `{taxpayerId}` con certificado y factura autorizada en pruebas y
// `{bareTaxpayerId}` sin nada. Java arranca con los avisos encendidos y sin los interruptores de desarrollo.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { METRICS_TOKEN } from './probe.mjs';

const out = fileURLToPath(new URL('./cases/e6.json', import.meta.url));
const cases = [];
const UNKNOWN = '00000000-0000-4000-8000-000000000000';
const SUBSCRIPTIONS = '/api/v1/webhooks/subscriptions';
const RETRY = (id) => `/api/v1/webhooks/deliveries/${id}/retry`;
const PUBLIC = 'https://93.184.216.34';

const add = (name, method, path, extra = {}) => cases.push({ name, method, path, auth: 'owner', ...extra });
const create = (name, body, extra = {}) => add(`alta ${name}`, 'POST', SUBSCRIPTIONS, { body, ...extra });
const raw = (text, type = 'application/json') => ({ rawBody: text, headers: { 'content-type': type } });
const valid = (url = `${PUBLIC}/x`) => ({ url, eventTypes: ['document.authorized'] });
const put = (name, id, body, extra = {}) => add(`cambio ${name}`, 'PUT', `${SUBSCRIPTIONS}/${id}`, { body, ...extra });
const unread = { rawBody: '{', headers: { 'content-type': 'application/json', 'content-length': '1' } };

// Lista inicial: las dos del escenario, en orden de alta.
add('lista inicial', 'GET', SUBSCRIPTIONS);
add('lista con Accept json y charset', 'GET', SUBSCRIPTIONS, { headers: { accept: 'application/json;charset=UTF-8' } });
add('lista con Accept con q inválido', 'GET', SUBSCRIPTIONS, { headers: { accept: 'application/json;q=abc' } });
add('lista con Accept text/html', 'GET', SUBSCRIPTIONS, { headers: { accept: 'text/html' } });
add('lista con rol BILLER', 'GET', SUBSCRIPTIONS, { auth: 'biller' });
add('lista con rol AUDITOR', 'GET', SUBSCRIPTIONS, { auth: 'auditor' });
add('lista sin membresía', 'GET', SUBSCRIPTIONS, { auth: 'stranger' });
add('lista sin autenticación', 'GET', SUBSCRIPTIONS, { auth: 'none' });
add('lista con barra final', 'GET', `${SUBSCRIPTIONS}/`);
add('lista con PATCH', 'PATCH', SUBSCRIPTIONS, { body: {} });
add('lista con OPTIONS', 'OPTIONS', SUBSCRIPTIONS);
add('lista con cuerpo ilegible', 'GET', SUBSCRIPTIONS, unread);

// Altas válidas.
create('válida', { ...valid(), description: 'Mi ERP' }, { capture: 'createdSubscriptionId' });
create('con tipos repetidos', {
  url: `${PUBLIC}/repetidos`,
  eventTypes: ['document.received', 'document.received', 'document.delivered'],
});
create('con IPv6 global', { url: 'https://[2606:4700:4700::1111]/aviso', eventTypes: ['document.rejected'] });
create('con descripción en blanco', { ...valid(`${PUBLIC}/blanco`), description: '   ' });
create('con descripción con espacios', { ...valid(`${PUBLIC}/espacios`), description: '  ERP  ' });

// Cuerpo.
create('sin cuerpo', undefined, { headers: { 'content-type': 'application/json' } });
create('con objeto vacío', {});
create('con null', null);
create('con lista', []);
create('con JSON ilegible', undefined, raw('{'));
create('con texto plano', undefined, raw('hola', 'text/plain'));
create('con propiedad desconocida', { ...valid(`${PUBLIC}/desconocida`), otra: 1 });

// Dirección.
create('sin url', { eventTypes: ['document.authorized'] });
create('con url vacía', { url: '', eventTypes: ['document.authorized'] });
create('con url en blanco', { url: '   ', eventTypes: ['document.authorized'] });
create('con url numérica', { url: 123, eventTypes: ['document.authorized'] });
create('con url de 2049', valid(`${PUBLIC}/${'a'.repeat(2049 - PUBLIC.length - 1)}`));
for (const url of [
  'http://93.184.216.34/x',
  'https://localhost/x',
  'https://127.0.0.1/x',
  'https://10.0.0.1/x',
  'https://169.254.169.254/latest/meta-data',
  'https://[::1]/x',
  'https://192.168.1.10:8443/x',
  'ftp://93.184.216.34/x',
  'https://usuario:clave@93.184.216.34/x',
  'https://93.184.216.34/x#fragmento',
  'https://93.184.216.34:0/x',
  'https://93.184.216.34:65536/x',
  'https://ejemplo.example./x',
  'https://93.184.216.34/canción',
  'https://93.184.216.34/a b',
  'https://mi_servidor.example/x',
  'https://[2001:db8::1]/x',
  'https://[::ffff:10.0.0.1]/x',
  'https://100.64.0.1/x',
  'https://nombre-que-no-existe.invalid/x',
  'https:///x',
  'https://93.184.216.34/%zz',
  'https://[::1/x',
  'mailto:alguien@example.test',
  '/relativa',
]) {
  create(`con url ${url}`, valid(url));
}

// Tipos de evento.
create('sin tipos', { url: `${PUBLIC}/x` });
create('con tipos vacíos', { url: `${PUBLIC}/x`, eventTypes: [] });
create('con nueve tipos', { url: `${PUBLIC}/x`, eventTypes: Array(9).fill('document.received') });
create('con tipo nulo', { url: `${PUBLIC}/x`, eventTypes: [null] });
create('con tipo desconocido', { url: `${PUBLIC}/x`, eventTypes: ['document.other'] });
create('con tipo en mayúsculas', { url: `${PUBLIC}/x`, eventTypes: ['DOCUMENT.RECEIVED'] });
create('con tipo como texto', { url: `${PUBLIC}/x`, eventTypes: 'document.received' });
create('con tipo numérico', { url: `${PUBLIC}/x`, eventTypes: [1] });
create('con descripción de 201', { ...valid(), description: 'd'.repeat(201) });
create('con descripción numérica', { ...valid(`${PUBLIC}/numerica`), description: 5 });
create('con varios errores', { url: '', eventTypes: [], description: 'd'.repeat(201) });

// Acceso.
create('con rol BILLER', valid(), { auth: 'biller' });
create('con rol AUDITOR', valid(), { auth: 'auditor' });
create('sin membresía', valid(), { auth: 'stranger' });
create('sin autenticación', valid(), { auth: 'none' });
create('con rol BILLER y JSON ilegible', undefined, { auth: 'biller', ...raw('{') });

// Tope de 10 suscripciones por empresa: las que pasen de diez responden 409.
for (let n = 1; n <= 6; n++) create(`de relleno ${n}`, valid(`${PUBLIC}/relleno-${n}`));
create('por encima del tope con dirección no admitida', valid('https://10.0.0.1/x'));
add('lista completa', 'GET', SUBSCRIPTIONS);

// Cambios.
put('válido', '{createdSubscriptionId}', {
  url: `${PUBLIC}/cambiada`,
  eventTypes: ['document.delivered', 'document.authorized'],
  description: 'Cambiada',
  enabled: true,
});
put('apagando', '{createdSubscriptionId}', { ...valid(`${PUBLIC}/cambiada`), enabled: false });
put('apagada con dirección no admitida', '{createdSubscriptionId}', { ...valid('https://10.0.0.1/x'), enabled: false });
put('apagada otra vez', '{createdSubscriptionId}', { ...valid(`${PUBLIC}/cambiada`), description: ' ', enabled: false });
put('encendiendo', '{createdSubscriptionId}', { ...valid(`${PUBLIC}/cambiada`), enabled: true });
put('sin enabled', '{createdSubscriptionId}', valid());
put('con enabled nulo', '{createdSubscriptionId}', { ...valid(), enabled: null });
put('con enabled texto', '{createdSubscriptionId}', { ...valid(), enabled: 'true' });
put('con enabled numérico', '{createdSubscriptionId}', { ...valid(), enabled: 1 });
put('con url no admitida', '{createdSubscriptionId}', { ...valid('https://127.0.0.1/x'), enabled: true });
put('con tipos vacíos', '{createdSubscriptionId}', { url: `${PUBLIC}/x`, eventTypes: [], enabled: true });
put('sin cuerpo', '{createdSubscriptionId}', undefined, { headers: { 'content-type': 'application/json' } });
put('con JSON ilegible', '{createdSubscriptionId}', undefined, raw('{'));
put('encendiendo la apagada', '{disabledSubscriptionId}', {
  url: `${PUBLIC}/apagada`,
  eventTypes: ['document.rejected'],
  enabled: true,
});
put('apagando la del escenario otra vez', '{disabledSubscriptionId}', {
  url: `${PUBLIC}/apagada`,
  eventTypes: ['document.rejected'],
  enabled: false,
});
put('de otra empresa', '{otherSubscriptionId}', { ...valid(), enabled: true });
put('desconocida', UNKNOWN, { ...valid(), enabled: true });
put('con id mal formado', 'no-es-un-uuid', { ...valid(), enabled: true });
put('con id en mayúsculas', '{createdSubscriptionIdUpper}', { ...valid(`${PUBLIC}/cambiada`), enabled: true });
put('con rol BILLER', '{createdSubscriptionId}', { ...valid(), enabled: true }, { auth: 'biller' });
put('sin autenticación', '{createdSubscriptionId}', { ...valid(), enabled: true }, { auth: 'none' });
add('cambio con PATCH', 'PATCH', `${SUBSCRIPTIONS}/{createdSubscriptionId}`, { body: {} });
add('cambio con barra final', 'PUT', `${SUBSCRIPTIONS}/{createdSubscriptionId}/`, { body: { ...valid(), enabled: true } });

// Historial de avisos.
const history = (name, id, extra = {}) => add(`historial ${name}`, 'GET', `${SUBSCRIPTIONS}/${id}/deliveries`, extra);
history('sembrado', '{subscriptionId}');
history('página 1 de 2', '{subscriptionId}', { query: 'page=1&size=2' });
history('con size 100', '{subscriptionId}', { query: 'size=100' });
history('con size 101', '{subscriptionId}', { query: 'size=101' });
history('con size 0', '{subscriptionId}', { query: 'size=0' });
history('con page negativa', '{subscriptionId}', { query: 'page=-1' });
history('con size texto', '{subscriptionId}', { query: 'size=abc' });
history('con page enorme', '{subscriptionId}', { query: 'page=100001' });
history('vacío', '{createdSubscriptionId}');
history('de la apagada', '{disabledSubscriptionId}');
history('de otra empresa', '{otherSubscriptionId}');
history('desconocida', UNKNOWN);
history('con id mal formado', 'no-es-un-uuid');
history('con rol BILLER', '{subscriptionId}', { auth: 'biller' });
history('con rol AUDITOR', '{subscriptionId}', { auth: 'auditor' });
history('sin autenticación', '{subscriptionId}', { auth: 'none' });
history('con cuerpo ilegible', '{subscriptionId}', unread);
history('con POST', '{subscriptionId}', { method: 'POST', body: {} });

// Reintento de un aviso.
const retry = (name, id, extra = {}) => add(`reintento ${name}`, 'POST', RETRY(id), extra);
retry('de uno fallido', '{webhookFailedId}');
retry('del mismo, ya pendiente', '{webhookFailedId}');
retry('de uno de prueba', '{webhookTestFailedId}');
retry('de uno entregado', '{webhookSentId}');
retry('de uno pendiente', '{webhookPendingId}');
retry('de uno enviándose', '{webhookSendingId}');
retry('de uno de una suscripción apagada', '{disabledWebhookFailedId}');
retry('desconocido', UNKNOWN);
retry('con id mal formado', 'no-es-un-uuid');
retry('con rol BILLER', '{webhookPendingId}', { auth: 'biller' });
retry('sin autenticación', '{webhookPendingId}', { auth: 'none' });
retry('con cuerpo ilegible', '{webhookPendingId}', { rawBody: '{', headers: { 'content-type': 'application/json' } });
retry('con GET', '{webhookPendingId}', { method: 'GET' });
history('tras el reintento', '{subscriptionId}');

// Aviso de prueba.
const test = (name, id, extra = {}) => add(`prueba ${name}`, 'POST', `${SUBSCRIPTIONS}/${id}/test`, extra);
test('de una activa', '{subscriptionId}');
test('con otra pendiente', '{subscriptionId}');
test('de una apagada', '{disabledSubscriptionId}');
test('de otra empresa', '{otherSubscriptionId}');
test('desconocida', UNKNOWN);
test('con id mal formado', 'no-es-un-uuid');
test('con rol BILLER', '{createdSubscriptionId}', { auth: 'biller' });
test('sin autenticación', '{createdSubscriptionId}', { auth: 'none' });
test('con cuerpo ilegible', '{createdSubscriptionId}', { rawBody: '{', headers: { 'content-type': 'application/json' } });
test('con GET', '{createdSubscriptionId}', { method: 'GET' });
history('tras la prueba', '{subscriptionId}', { query: 'size=1' });

// Rotación del secreto.
const rotate = (name, id, extra = {}) => add(`rotación ${name}`, 'POST', `${SUBSCRIPTIONS}/${id}/secret`, extra);
rotate('válida', '{subscriptionId}');
rotate('de una apagada', '{disabledSubscriptionId}');
rotate('con cuerpo ilegible', '{createdSubscriptionId}', { rawBody: '{', headers: { 'content-type': 'application/json' } });
rotate('de otra empresa', '{otherSubscriptionId}');
rotate('desconocida', UNKNOWN);
rotate('con id mal formado', 'no-es-un-uuid');
rotate('con rol BILLER', '{subscriptionId}', { auth: 'biller' });
rotate('sin autenticación', '{subscriptionId}', { auth: 'none' });
rotate('con PUT', '{subscriptionId}', { method: 'PUT', body: {} });
add('lista tras rotar', 'GET', SUBSCRIPTIONS);

// Borrado.
const remove = (name, id, extra = {}) => add(`borrado ${name}`, 'DELETE', `${SUBSCRIPTIONS}/${id}`, extra);
remove('de otra empresa', '{otherSubscriptionId}');
remove('desconocida', UNKNOWN);
remove('con id mal formado', 'no-es-un-uuid');
remove('con rol BILLER', '{createdSubscriptionId}', { auth: 'biller' });
remove('sin autenticación', '{createdSubscriptionId}', { auth: 'none' });
remove('con cuerpo ilegible', '{createdSubscriptionId}', unread);
remove('repetido', '{createdSubscriptionId}');
history('de una borrada', '{createdSubscriptionId}');
create('tras liberar sitio', valid(`${PUBLIC}/liberada`));

// Preparación para producción.
const readiness = (name, id, extra = {}) =>
  add(`preparación ${name}`, 'GET', `/api/v1/taxpayers/${id}/production-readiness`, extra);
const activate = (name, id, extra = {}) =>
  add(`activación ${name}`, 'POST', `/api/v1/taxpayers/${id}/production-activation`, extra);
readiness('con evidencia', '{taxpayerId}');
readiness('sin evidencia', '{bareTaxpayerId}');
readiness('con rol AUDITOR', '{taxpayerId}', { auth: 'auditor' });
readiness('con rol BILLER', '{bareTaxpayerId}', { auth: 'biller' });
readiness('sin membresía', '{taxpayerId}', { auth: 'stranger' });
readiness('sin autenticación', '{taxpayerId}', { auth: 'none' });
readiness('de otra empresa', '{otherTaxpayerId}');
readiness('desconocido', UNKNOWN);
readiness('con id mal formado', 'no-es-un-uuid');
readiness('con cuerpo ilegible', '{taxpayerId}', unread);
readiness('con PUT', '{taxpayerId}', { method: 'PUT', body: {} });
activate('sin cuerpo', '{bareTaxpayerId}', { headers: { 'content-type': 'application/json' } });
activate('con objeto vacío', '{bareTaxpayerId}', { body: {} });
activate('con null', '{bareTaxpayerId}', { body: null });
activate('con JSON ilegible', '{bareTaxpayerId}', raw('{'));
activate('con texto plano', '{bareTaxpayerId}', raw('hola', 'text/plain'));
activate('con declaración falsa', '{bareTaxpayerId}', { body: { sriProductionAuthorized: false } });
activate('con declaración nula', '{bareTaxpayerId}', { body: { sriProductionAuthorized: null } });
activate('con declaración texto', '{bareTaxpayerId}', { body: { sriProductionAuthorized: 'yes' } });
activate('con declaración "true"', '{bareTaxpayerId}', { body: { sriProductionAuthorized: 'true' } });
activate('con declaración numérica', '{bareTaxpayerId}', { body: { sriProductionAuthorized: 1 } });
activate('con propiedad desconocida', '{bareTaxpayerId}', { body: { sriProductionAuthorized: true, otra: 1 } });
activate('sin evidencia con declaración', '{bareTaxpayerId}', { body: { sriProductionAuthorized: true } });
activate('con evidencia sin declaración', '{taxpayerId}', { body: {} });
activate('con rol BILLER', '{taxpayerId}', { auth: 'biller', body: { sriProductionAuthorized: true } });
activate('con rol AUDITOR', '{taxpayerId}', { auth: 'auditor', body: { sriProductionAuthorized: true } });
activate('sin autenticación', '{taxpayerId}', { auth: 'none', body: { sriProductionAuthorized: true } });
activate('de otra empresa', '{otherTaxpayerId}', { body: { sriProductionAuthorized: true } });
activate('desconocido', UNKNOWN, { body: { sriProductionAuthorized: true } });
activate('con id mal formado', 'no-es-un-uuid', { body: { sriProductionAuthorized: true } });
activate('con GET', '{taxpayerId}', { method: 'GET' });
activate('con evidencia y declaración', '{taxpayerId}', { body: { sriProductionAuthorized: true } });
activate('repetida, ya activado', '{taxpayerId}', { body: { sriProductionAuthorized: false } });
readiness('tras activar', '{taxpayerId}');
add('emisor tras activar', 'GET', '/api/v1/taxpayers/{taxpayerId}');

// Métricas.
const SCRAPE = ['www-authenticate', 'cache-control', 'x-content-type-options'];
const prometheus = (name, extra = {}) =>
  add(`prometheus ${name}`, 'GET', '/actuator/prometheus', { auth: 'none', checkHeaders: SCRAPE, ...extra });
prometheus('sin cabecera');
prometheus('con ficha incorrecta', { headers: { authorization: 'Bearer otra-ficha-que-alguien-prueba-0000' } });
prometheus('con la ficha sin Bearer', { headers: { authorization: METRICS_TOKEN } });
prometheus('con bearer en minúsculas', { headers: { authorization: `bearer ${METRICS_TOKEN}` } });
prometheus('con token de usuario', { auth: 'owner' });
prometheus('con la ficha', { headers: { authorization: `Bearer ${METRICS_TOKEN}` }, metrics: true });
prometheus('con la ficha y POST', { method: 'POST', headers: { authorization: `Bearer ${METRICS_TOKEN}` } });

writeFileSync(out, `${JSON.stringify(cases, null, 2)}\n`);
console.log(`[make-cases-e6] ${cases.length} casos en ${out}`);
