/** Lo guardado de un contador: un punto de emisión, un ambiente y un tipo de comprobante. */
export interface SequenceCounter {
  emissionPointId: string;
  documents: number;
  distinct: number;
  first: number;
  last: number;
  next: number;
}

/** Qué está mal en la numeración; vacío si cada contador va de 1 a su último número sin repetir ni saltar. */
export function sequenceProblems(counters: readonly SequenceCounter[]): string[] {
  const problems: string[] = [];
  for (const c of counters) {
    const point = `Punto ${c.emissionPointId}`;
    if (c.distinct !== c.documents) problems.push(`${point}: ${c.documents - c.distinct} secuenciales repetidos`);
    if (c.first !== 1 || c.last !== c.distinct) {
      problems.push(`${point}: ${c.distinct} números entre ${c.first} y ${c.last}, hay saltos`);
    }
    if (c.next !== c.last + 1) problems.push(`${point}: el contador sigue en ${c.next} y el último es ${c.last}`);
  }
  return problems;
}
