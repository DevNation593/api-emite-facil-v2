import { artifactKey, certificateKey, sriResponseKey } from '../../../src/storage/object-keys.js';

const T = '11111111-1111-4111-8111-111111111111';
const D = '22222222-2222-4222-8222-222222222222';
const X = '33333333-3333-4333-8333-333333333333';
const H = 'a'.repeat(64);

it('arma las claves con la empresa delante y la huella al final', () => {
  expect(artifactKey(T, D, 'XML_SIGNED', H)).toBe(`tenants/${T}/documents/${D}/XML_SIGNED/${H}`);
  expect(certificateKey(T, D, X, H)).toBe(`tenants/${T}/taxpayers/${D}/certificates/${X}/${H}`);
  expect(sriResponseKey(T, D, X, H)).toBe(`tenants/${T}/documents/${D}/sri-attempts/${X}/${H}`);
});

it('rechaza identificadores o huellas que no son lo que dicen ser', () => {
  expect(() => artifactKey('../otra', D, 'XML_SIGNED', H)).toThrow();
  expect(() => artifactKey(T, `${D}/x`, 'XML_SIGNED', H)).toThrow();
  expect(() => artifactKey(T, D, 'XML_SIGNED', 'A'.repeat(64))).toThrow();
  expect(() => certificateKey(T, D, X, 'a'.repeat(63))).toThrow();
  expect(() => sriResponseKey(T, D, '', H)).toThrow();
});
