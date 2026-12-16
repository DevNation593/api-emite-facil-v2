import { readFileSync } from 'node:fs';
import { newWebhookSecret, signWebhook, webhookKey } from '../../src/webhook/webhook-signer.js';
import {
  javaInetLiteral,
  type Resolver,
  WebhookUrlException,
  WebhookUrlPolicy,
} from '../../src/webhook/webhook-url-policy.js';

// Lo que los avisos deciden sin red ni base, generado con el código Java (tools/golden-generator, familia webhooks).
// Los cuerpos (`bodies`) los comprueba test/unit/webhook/webhook-body.spec.ts.
type Parsed = {
  scheme: string;
  host: string | null;
  port: number;
  rawPath: string | null;
  rawQuery: string | null;
};
type ParseResult = Parsed | { error: string };
type VetResult = { address: string } | { error: string; temporary: boolean };
const golden = JSON.parse(readFileSync(new URL('./webhooks.json', import.meta.url), 'utf8')) as {
  names: Record<string, string[]>;
  urls: Array<{
    url: string;
    strict: ParseResult;
    insecure: ParseResult;
    vetStrict: VetResult | null;
    vetLax: VetResult | null;
  }>;
  addresses: Array<{
    literal: string;
    address: string | null;
    isPublic: boolean | null;
  }>;
  signatures: {
    signed: Array<{
      secret: string;
      id: string;
      timestamp: number;
      body: string;
      signature: string;
    }>;
    keys: Array<{ secret: string; key?: string; error?: string }>;
    newSecret: string;
  };
};

/** Los nombres de mentira del generador; cualquier otro no existe. */
const resolver: Resolver = async (host) => {
  const known = golden.names[host];
  if (known === undefined)
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
      code: 'ENOTFOUND',
    });
  return known;
};

function parsed(policy: WebhookUrlPolicy, url: string): ParseResult {
  try {
    const { scheme, host, port, rawPath, rawQuery } = policy.parse(url);
    return { scheme, host, port, rawPath, rawQuery };
  } catch (error) {
    if (error instanceof WebhookUrlException) return { error: error.message };
    throw error;
  }
}

async function vetted(policy: WebhookUrlPolicy, url: string): Promise<VetResult | null> {
  let target;
  try {
    target = policy.parse(url);
  } catch {
    return null;
  }
  try {
    return { address: await policy.vet(target) };
  } catch (error) {
    if (error instanceof WebhookUrlException) return { error: error.message, temporary: error.temporary };
    throw error;
  }
}

describe('direcciones de los avisos', () => {
  const strict = new WebhookUrlPolicy(false, false, resolver);
  const insecure = new WebhookUrlPolicy(true, false, resolver);
  const lax = new WebhookUrlPolicy(true, true, resolver);

  it.each(golden.urls.map((item) => [JSON.stringify(item.url).slice(0, 80), item] as const))(
    '%s',
    async (_name, item) => {
      expect(parsed(strict, item.url)).toEqual(item.strict);
      expect(parsed(insecure, item.url)).toEqual(item.insecure);
      expect(await vetted(strict, item.url)).toEqual(item.vetStrict);
      expect(await vetted(lax, item.url)).toEqual(item.vetLax);
    },
  );
});

describe('direcciones IP', () => {
  it.each(golden.addresses.map((item) => [item.literal, item] as const))('%s', (_literal, item) => {
    const address = javaInetLiteral(item.literal);
    expect(address).toBe(item.address);
    if (address !== null) expect(WebhookUrlPolicy.isPublic(address)).toBe(item.isPublic);
  });
});

describe('firma de los avisos', () => {
  it.each(golden.signatures.signed.map((item) => [item.id, item] as const))('firma %s', (_id, item) => {
    expect(signWebhook(webhookKey(item.secret), item.id, item.timestamp, Buffer.from(item.body, 'utf8'))).toBe(
      item.signature,
    );
  });

  it.each(golden.signatures.keys.map((item) => [JSON.stringify(item.secret), item] as const))(
    'clave de %s',
    (_s, item) => {
      if (item.error === undefined) {
        expect(webhookKey(item.secret).toString('base64')).toBe(item.key);
      } else {
        expect(() => webhookKey(item.secret)).toThrow(item.error);
      }
    },
  );

  it('un secreto nuevo tiene la forma de los de Java', () => {
    expect(newWebhookSecret().replace(/[A-Za-z0-9+/=]/g, 'x')).toBe(golden.signatures.newSecret);
  });
});
