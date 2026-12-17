import { matchesTickSecret } from '../../../src/orchestration/tick-guard.js';

const SECRET = 's'.repeat(40);

describe('matchesTickSecret', () => {
  it('acepta Bearer con el secreto, sin distinguir mayúsculas en el esquema', () => {
    expect(matchesTickSecret(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(matchesTickSecret(`bearer ${SECRET}`, SECRET)).toBe(true);
    expect(matchesTickSecret(`BEARER ${SECRET}`, SECRET)).toBe(true);
  });

  it.each([
    ['sin esquema', SECRET],
    ['otro secreto de la misma longitud', `Bearer ${'t'.repeat(40)}`],
    ['otro secreto más corto', 'Bearer corto'],
    ['otro secreto más largo', `Bearer ${SECRET}${SECRET}`],
    ['sin cabecera', undefined],
    ['Bearer vacío', 'Bearer '],
    ['solo el esquema', 'Bearer'],
    ['otro esquema', `Basic ${SECRET}`],
    ['cadena vacía', ''],
  ])('rechaza %s sin lanzar', (_name, header) => {
    expect(matchesTickSecret(header, SECRET)).toBe(false);
  });
});
