import { X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import { serialNumberFrom } from '../../support/test-certificates.js';

// Los certificados de prueba se crean con un número de serie al azar. Debe ser un INTEGER de DER positivo y mínimo
// sea cual sea el primer byte aleatorio: con 00 delante Node rechaza el certificado y fallan, 1 de cada 256 veces,
// todas las pruebas que suben ese .p12.
it.each([0x00, 0x01, 0x7f, 0x80, 0xff])('con el primer byte aleatorio %i el número de serie es válido', (first) => {
  const random = Buffer.alloc(8, 0xab);
  random[0] = first;

  const serial = serialNumberFrom(random);

  expect(serial).toMatch(/^([0-9a-f]{2})+$/);
  const lead = parseInt(serial.slice(0, 2), 16);
  expect(lead).toBeGreaterThan(0);
  expect(lead).toBeLessThan(0x80);
  const keys = forge.pki.rsa.generateKeyPair({ bits: 512, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial;
  cert.setSubject([{ name: 'commonName', value: 'x' }]);
  cert.setIssuer([{ name: 'commonName', value: 'x' }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  expect(new X509Certificate(forge.pki.certificateToPem(cert)).serialNumber).toBe(serial.toUpperCase());
});
