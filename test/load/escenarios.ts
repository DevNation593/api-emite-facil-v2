import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { scenario } from 'k6/execution';
import http, { type RefinedParams } from 'k6/http';
import type { Options, Scenario } from 'k6/options';

/*
 * Escenarios de k6. Corren dentro de k6, no en Node: no pueden importar nada de npm ni de src. Se eligen con las
 * variables ESCENARIO (lecturas, repartida, concentrada) y PERFIL (smoke, carga); lo normal es usar run.sh.
 */

interface SeededTenant {
  apiKey: string;
  invoice: Record<string, unknown>;
}

const NAMES = ['lecturas', 'repartida', 'concentrada'] as const;
type Name = (typeof NAMES)[number];

const name = __ENV.ESCENARIO as Name;
const profile = __ENV.PERFIL;
const api = `${__ENV.LOAD_BASE_URL}/api/v1`;
if (!NAMES.includes(name)) throw new Error(`ESCENARIO debe ser uno de: ${NAMES.join(', ')}`);
if (profile !== 'smoke' && profile !== 'carga') throw new Error('PERFIL debe ser smoke o carga');

const tenants = new SharedArray<SeededTenant>('empresas', () => JSON.parse(open('./.salida/seed.json')));

/** Iteraciones por segundo: fijas en smoke; en carga, desde cuánto y hasta cuánto suben. */
const RATES: Record<Name, { smoke: number; from: number; to: number }> = {
  lecturas: { smoke: 5, from: 10, to: 150 },
  repartida: { smoke: 3, from: 5, to: 100 },
  concentrada: { smoke: 3, from: 5, to: 50 },
};

// Tasa de llegada y no usuarios fijos: si la API se atasca, k6 sigue mandando y el atasco se ve en la latencia.
function load(): Scenario {
  const rate = RATES[name];
  if (profile === 'smoke') {
    return {
      executor: 'constant-arrival-rate',
      rate: rate.smoke,
      timeUnit: '1s',
      duration: '20s',
      preAllocatedVUs: 20,
      maxVUs: 50,
    };
  }
  return {
    executor: 'ramping-arrival-rate',
    startRate: rate.from,
    timeUnit: '1s',
    preAllocatedVUs: 100,
    maxVUs: 500,
    stages: [
      { target: rate.from, duration: '30s' },
      { target: rate.to, duration: '4m' },
      { target: rate.to, duration: '1m' },
    ],
  };
}

// Lecturas: el objetivo de docs/01-product-requirements.md. La emisión no tiene uno acordado: 2 s es solo el punto en
// que se considera saturada. En carga, pasar el umbral detiene la rampa: ya se encontró el techo.
const latencyLimit = name === 'lecturas' ? 'p(95)<500' : 'p(95)<2000';

export const options: Options = {
  scenarios: { [name]: load() },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
  thresholds: {
    checks: [{ threshold: 'rate>0.99', abortOnFail: profile === 'carga', delayAbortEval: '10s' }],
    http_req_duration: [{ threshold: latencyLimit, abortOnFail: profile === 'carga', delayAbortEval: '30s' }],
  },
};

function params(tenant: SeededTenant, request: string, headers: Record<string, string> = {}): RefinedParams<'text'> {
  // El nombre agrupa las URL con identificadores en una sola serie.
  return { headers: { 'X-Api-Key': tenant.apiKey, ...headers }, tags: { name: request }, responseType: 'text' };
}

function read(tenant: SeededTenant): void {
  const list = http.get(`${api}/documents?page=0&size=20`, params(tenant, 'GET /documents'));
  const listed = check(list, { 'listado de comprobantes 200': (r) => r.status === 200 });
  if (listed) {
    const { items } = list.json() as unknown as { items: Array<{ id: string }> };
    const document = items[scenario.iterationInTest % items.length];
    if (document !== undefined) {
      const detail = http.get(`${api}/documents/${document.id}`, params(tenant, 'GET /documents/{id}'));
      check(detail, { 'detalle del comprobante 200': (r) => r.status === 200 });
    }
  }
  const customers = http.get(`${api}/customers?page=0&size=20`, params(tenant, 'GET /customers'));
  check(customers, { 'listado de clientes 200': (r) => r.status === 200 });
}

function issue(tenant: SeededTenant): void {
  const headers = {
    'Content-Type': 'application/json',
    'Idempotency-Key': `${__ENV.EJECUCION}-${name}-${scenario.iterationInTest}`,
  };
  const response = http.post(`${api}/invoices`, JSON.stringify(tenant.invoice), params(tenant, 'POST /invoices', headers));
  check(response, { 'factura aceptada 202': (r) => r.status === 202 });
}

export default function (): void {
  // Concentrada: siempre la misma empresa, así que todas esperan el mismo contador de secuenciales.
  const index = name === 'concentrada' ? 0 : scenario.iterationInTest % tenants.length;
  const tenant = tenants[index]!;
  if (name === 'lecturas') read(tenant);
  else issue(tenant);
}
