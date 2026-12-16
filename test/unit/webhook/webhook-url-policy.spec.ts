import { type Resolver, WebhookUrlException, WebhookUrlPolicy } from '../../../src/webhook/webhook-url-policy.js';

// Traducción de webhook/WebhookUrlPolicyTest.java.
const NAMES: Record<string, string[]> = {
  'hooks.example.com': ['93.184.216.34'],
  'interno.example.com': ['10.0.0.7'],
  'mixto.example.com': ['93.184.216.34', '127.0.0.1'],
  'seis.example.com': ['2606:4700::1111'],
};

const resolve: Resolver = async (host) => {
  const known = NAMES[host];
  if (known === undefined)
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
      code: 'ENOTFOUND',
    });
  return known;
};

const strict = new WebhookUrlPolicy(false, false, resolve);

it('acceptsAnHttpsAddressOnAPublicHost', async () => {
  const url = strict.parse('https://hooks.example.com/facturas?ficha=abc');
  expect(await strict.vet(url)).toBe('93.184.216.34');
  expect(await strict.vet(strict.parse('https://hooks.example.com:8443/x'))).toBe('93.184.216.34');
  expect(await strict.vet(strict.parse('https://seis.example.com/x'))).toMatch(/^2606:4700/);
});

it('rejectsWhatIsNotAPlainHttpsAddress', () => {
  for (const url of [
    'http://hooks.example.com/x',
    'ftp://hooks.example.com/x',
    'hooks.example.com/x',
    'https://usuario:clave@hooks.example.com/x',
    'https://usuario@hooks.example.com/x',
    'https://hooks.example.com/x#parte',
    'https:///solo-ruta',
    'https://hooks.example.com:0/x',
    'https://hooks.example.com:70000/x',
    'https://hooks.example.com/con espacio',
    '',
    `https://hooks.example.com/${'a'.repeat(2048)}`,
  ]) {
    expect(() => strict.parse(url), url).toThrow(WebhookUrlException);
  }
});

it('theReasonNeverRepeatsTheAddress', () => {
  expect(() => strict.parse('https://usuario:clave-secreta@hooks.example.com/x')).toThrow(
    expect.objectContaining({
      message: expect.not.stringMatching(/clave-secreta|hooks\.example\.com/),
    }),
  );
});

it('plainHttpIsOnlyForDevelopment', () => {
  const lax = new WebhookUrlPolicy(true, false, resolve);
  expect(lax.parse('http://hooks.example.com/x').scheme).toBe('http');
  expect(() => lax.parse('ftp://hooks.example.com/x')).toThrow(WebhookUrlException);
});

it('aNameMustResolveOnlyToPublicAddresses', async () => {
  for (const url of [
    'https://interno.example.com/x',
    'https://mixto.example.com/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://169.254.169.254/latest/meta-data',
    'https://[::ffff:10.0.0.1]/x',
  ]) {
    await expect(strict.vet(strict.parse(url)), url).rejects.toThrow(WebhookUrlException);
  }
  await expect(strict.vet(strict.parse('https://no-existe.example.com/x'))).rejects.toMatchObject({ temporary: true });
});

it('aNameThatResolvesToAPrivateAddressIsNotTemporary', async () => {
  const both: Resolver = async () => ['93.184.216.34', '10.0.0.1'];
  await expect(
    new WebhookUrlPolicy(false, false, both).vet(strict.parse('https://hooks.example.com/x')),
  ).rejects.toMatchObject({
    temporary: false,
    message: 'La dirección debe ser de un servidor público de internet, no de una red local o privada',
  });
});

it('aResolverThatAnswersNothingMeansTheNameWasNotFound', async () => {
  const none: Resolver = async () => [];
  await expect(
    new WebhookUrlPolicy(false, false, none).vet(strict.parse('https://hooks.example.com/x')),
  ).rejects.toMatchObject({
    temporary: true,
    message: 'No se encontró el servidor de la dirección',
  });
});

it('aMappedAddressFromTheResolverIsCheckedAsIPv4', async () => {
  const mapped: Resolver = async () => ['::ffff:127.0.0.1'];
  await expect(
    new WebhookUrlPolicy(false, false, mapped).vet(strict.parse('https://hooks.example.com/x')),
  ).rejects.toThrow(WebhookUrlException);
});

it('theLocalMachineWrittenInAnOddWayIsStillTheLocalMachine', async () => {
  await expect(strict.vet(strict.parse('https://2130706433/x'))).rejects.toThrow('público');
  for (const url of ['https://0x7f.0.0.1/x', 'https://127.1/x']) {
    expect(() => strict.parse(url), url).toThrow(WebhookUrlException);
  }
});

it('rejectsAnAddressItCouldNotSendToFaithfully', () => {
  for (const url of [
    'https://hooks.example.com/facturación/avisos',
    'https://hooks.example.com/x?cliente=peña',
    'https://hooks.example.com./x',
  ]) {
    expect(() => strict.parse(url), url).toThrow(WebhookUrlException);
  }
  expect(strict.parse('https://hooks.example.com/facturaci%C3%B3n/avisos').rawPath).toBe('/facturaci%C3%B3n/avisos');
  expect(strict.parse('HTTPS://Hooks.Example.COM/x').host).toBe('Hooks.Example.COM');
});

it('privateAddressesAreOnlyForDevelopment', async () => {
  const lax = new WebhookUrlPolicy(true, true, resolve);
  expect(await lax.vet(lax.parse('http://127.0.0.1:8080/x'))).toBe('127.0.0.1');
  expect(await lax.vet(lax.parse('https://interno.example.com/x'))).toBe('10.0.0.7');
});
