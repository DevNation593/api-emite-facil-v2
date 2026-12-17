import { PassThrough } from 'node:stream';
import { type AdminCliIo, askPassword, firstLine, main } from '../../../src/identity/admin-cli.js';

const PASSWORD = 'una contraseña larga';
// Nadie escucha en el puerto 1: si el comando llega a conectarse, falla con su mensaje de conexión.
const env = { DATABASE_URL: 'postgresql://app:clave-de-la-base@127.0.0.1:1/einvoice' };

async function run(
  argv: string[],
  options: { password?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ exitCode: number; output: string; asked: number }> {
  const lines: string[] = [];
  let asked = 0;
  const io: AdminCliIo = {
    log: (line) => lines.push(line),
    readPassword: () => {
      asked++;
      return Promise.resolve(options.password ?? PASSWORD);
    },
  };
  const exitCode = await main(argv, options.env ?? env, io);
  return { exitCode, output: lines.join('\n'), asked };
}

describe('admin:create sin llegar a la base', () => {
  it('sin correo explica cómo se usa y no pide la contraseña', async () => {
    const result = await run([]);

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('npm run admin:create -- correo@ejemplo.com');
    expect(result.asked).toBe(0);
  });

  it('no acepta la contraseña como argumento ni la repite', async () => {
    const result = await run(['ana@ejemplo.com', PASSWORD]);

    expect(result.exitCode).toBe(1);
    expect(result.asked).toBe(0);
    expect(result.output).not.toContain(PASSWORD);
  });

  it.each(['sin-arroba', 'ana@', `${'a'.repeat(60)}@${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(60)}`])(
    'rechaza el correo %s',
    async (email) => {
      const result = await run([email]);

      expect(result.exitCode).toBe(1);
      expect(result.output).toContain('correo');
      expect(result.asked).toBe(0);
    },
  );

  it('sin DATABASE_URL lo dice antes de pedir la contraseña', async () => {
    const result = await run(['ana@ejemplo.com'], { env: {} });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('DATABASE_URL');
    expect(result.asked).toBe(0);
  });

  it.each(['corta', 'ANA.PEREZ@ejemplo.com'])('rechaza la contraseña %s con las reglas del registro', async (password) => {
    const result = await run(['ana.perez@ejemplo.com'], { password });

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('La contraseña');
    expect(result.output).not.toContain(password);
  });

  it('si no puede conectarse no muestra la URL ni las contraseñas', async () => {
    const result = await run(['ana@ejemplo.com']);

    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('No se pudo conectar con la base de datos');
    for (const secret of ['clave-de-la-base', '127.0.0.1', PASSWORD]) {
      expect(result.output).not.toContain(secret);
    }
  });
});

describe('firstLine', () => {
  it.each([
    ['clave con espacios \n', 'clave con espacios '],
    ['clave\r\notra línea\r\n', 'clave'],
    ['sin salto', 'sin salto'],
    ['', ''],
  ])('de %j lee %j', async (text, expected) => {
    const input = new PassThrough();
    input.end(text);

    expect(await firstLine(input)).toBe(expected);
  });
});

describe('askPassword', () => {
  /** Una terminal que contesta a cada pregunta cuando aparece. */
  function terminal(...answers: string[]) {
    const input = new PassThrough();
    const raw: boolean[] = [];
    // Lo que readline usa en una terminal real para que el sistema no repita lo tecleado.
    Object.assign(input, { isTTY: true, setRawMode: (mode: boolean) => raw.push(mode) });
    const output = new PassThrough();
    let shown = '';
    output.on('data', (chunk: Buffer) => {
      shown += chunk.toString();
      if (chunk.toString().endsWith(': ')) setImmediate(() => input.write(answers.shift() ?? '\u0003'));
    });
    return { input, output, raw, shown: () => shown };
  }

  it('pide la contraseña dos veces sin mostrarla', async () => {
    const t = terminal(`${PASSWORD}\r`, `${PASSWORD}\r`);

    expect(await askPassword(t.input, t.output)).toBe(PASSWORD);
    expect(t.shown()).toBe('Contraseña (12 a 128 caracteres, no se muestra): \nRepite la contraseña: \n');
    // Sin eco mientras se escribe y con la terminal como estaba al acabar.
    expect(t.raw).toEqual([true, false, true, false]);
  });

  it('respeta las correcciones con retroceso', async () => {
    const t = terminal(`${PASSWORD}x\u007f\r`, `${PASSWORD}\r`);

    expect(await askPassword(t.input, t.output)).toBe(PASSWORD);
  });

  it('si las dos no coinciden, no sigue', async () => {
    const t = terminal(`${PASSWORD}\r`, 'otra contraseña\r');

    await expect(askPassword(t.input, t.output)).rejects.toThrow('no coinciden');
  });

  it('Ctrl+C cancela y devuelve la terminal a su estado', async () => {
    const t = terminal('\u0003');

    await expect(askPassword(t.input, t.output)).rejects.toThrow('Cancelado');
    expect(t.raw).toEqual([true, false]);
  });
});
