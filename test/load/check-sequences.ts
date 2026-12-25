import pg from 'pg';
import { requireDisposableTarget, requiredEnv } from './guard.js';
import { type SequenceCounter, sequenceProblems } from './sequences.js';

/* Tras la carga: ningún secuencial repetido ni saltado. Informa además en qué estado quedaron los comprobantes. */

const databaseUrl = requiredEnv('DATABASE_URL');
requireDisposableTarget(requiredEnv('LOAD_BASE_URL'), databaseUrl);
const db = new pg.Client({ connectionString: databaseUrl });
await db.connect();
try {
  // Una sola consulta: contadores y comprobantes salen de la misma instantánea.
  const { rows: counters } = await db.query<SequenceCounter>(`
    SELECT s.emission_point_id AS "emissionPointId", count(d.id)::int AS documents,
           count(DISTINCT d.sequence)::int AS "distinct", coalesce(min(d.sequence), 1) AS first,
           coalesce(max(d.sequence), 0) AS last, s.next_value::int AS next
    FROM document_sequences s
    LEFT JOIN fiscal_documents d ON d.emission_point_id = s.emission_point_id
      AND d.environment = s.environment AND d.document_type = s.document_type
    GROUP BY s.emission_point_id, s.environment, s.document_type, s.next_value`);
  const { rows: states } = await db.query<{ state: string; n: number }>(
    'SELECT state, count(*)::int AS n FROM fiscal_documents GROUP BY state ORDER BY state',
  );
  console.log('Comprobantes por estado:', states.map((s) => `${s.state} ${s.n}`).join(', ') || 'ninguno');
  const problems = sequenceProblems(counters);
  if (counters.length === 0) problems.push('No hay ningún secuencial: la prueba no emitió nada');
  for (const problem of problems) console.error(problem);
  if (problems.length > 0) process.exitCode = 1;
  else console.log(`Secuenciales correctos en ${counters.length} puntos de emisión`);
} finally {
  await db.end();
}
