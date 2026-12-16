import type { ArtifactKind } from './artifact-kind.js';

/*
 * Claves de los objetos del bucket. La empresa va delante, para que todo lo suyo quede bajo un mismo prefijo, y la
 * huella al final: una clave siempre corresponde a los mismos bytes. Las partes se validan para que un valor raro no
 * pueda salirse de su prefijo.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const KIND = /^[A-Z_]+$/;

function check(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new Error(`Valor no válido para la clave de un objeto: ${what}`);
  return value;
}

/** Todo lo de una empresa en el bucket cuelga de este prefijo. */
export const TENANTS_PREFIX = 'tenants/';

export function artifactKey(tenantId: string, documentId: string, kind: ArtifactKind, sha256: string): string {
  return (
    `${TENANTS_PREFIX}${check(tenantId, UUID, 'empresa')}/documents/${check(documentId, UUID, 'comprobante')}/` +
    `${check(kind, KIND, 'tipo')}/${check(sha256, SHA256, 'huella')}`
  );
}

export function certificateKey(tenantId: string, taxpayerId: string, certificateId: string, sha256: string): string {
  return (
    `${TENANTS_PREFIX}${check(tenantId, UUID, 'empresa')}/taxpayers/${check(taxpayerId, UUID, 'emisor')}/` +
    `certificates/${check(certificateId, UUID, 'certificado')}/${check(sha256, SHA256, 'huella')}`
  );
}

export function sriResponseKey(tenantId: string, documentId: string, attemptId: string, sha256: string): string {
  return (
    `${TENANTS_PREFIX}${check(tenantId, UUID, 'empresa')}/documents/${check(documentId, UUID, 'comprobante')}/` +
    `sri-attempts/${check(attemptId, UUID, 'intento')}/${check(sha256, SHA256, 'huella')}`
  );
}
