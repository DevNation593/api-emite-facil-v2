import type { Response } from 'express';
import {
  CatalogImportController,
  CatalogImportFileDto,
  ConfirmCatalogImportDto,
  ImportKindPipe,
} from '../../../src/catalog/catalog-import.controller.js';
import type { CatalogImportService } from '../../../src/catalog/catalog-import.service.js';
import { TenantAccess } from '../../../src/tenancy/tenant-access.js';

const ACCESS = new TenantAccess('user', 'tenant', 'OWNER');
const REVIEW = 'a'.repeat(64);
const upload = (content: string) => Object.assign(new CatalogImportFileDto(), { fileName: 'a.xlsx', content });

function setup() {
  const service = {
    template: vi.fn(async () => Buffer.from('xlsx')),
    preview: vi.fn(async () => ({})),
    confirm: vi.fn(async () => ({})),
  };
  return { service, controller: new CatalogImportController(service as unknown as CatalogImportService) };
}

it('entrega al servicio el archivo decodificado', async () => {
  const { service, controller } = setup();
  const content = Buffer.from('hola').toString('base64');
  await controller.preview(ACCESS, 'CUSTOMERS', upload(content));
  await controller.confirm(ACCESS, 'PRODUCTS', Object.assign(new ConfirmCatalogImportDto(), upload(content), { review: REVIEW }));
  expect(service.preview).toHaveBeenCalledWith(ACCESS, 'CUSTOMERS', Buffer.from('hola'));
  expect(service.confirm).toHaveBeenCalledWith(ACCESS, 'PRODUCTS', 'a.xlsx', Buffer.from('hola'), REVIEW);
});

it('un content que no es Base64 es 400', () => {
  const { service, controller } = setup();
  expect(() => controller.preview(ACCESS, 'CUSTOMERS', upload('¡no!'))).toThrow(
    expect.objectContaining({ status: 400, errorCode: 'MALFORMED_REQUEST' }),
  );
  expect(service.preview).not.toHaveBeenCalled();
});

it('admite 700 KB justos y rechaza un byte más', async () => {
  const { service, controller } = setup();
  const content = (size: number) => Buffer.alloc(size).toString('base64');
  await controller.preview(ACCESS, 'CUSTOMERS', upload(content(716_800)));
  expect(service.preview).toHaveBeenCalledTimes(1);
  expect(() => controller.preview(ACCESS, 'CUSTOMERS', upload(content(716_801)))).toThrow(
    expect.objectContaining({ status: 422, errorCode: 'CATALOG_IMPORT_FILE_INVALID' }),
  );
});

it('el tipo de la ruta es customers o products; otro es 404', () => {
  const pipe = new ImportKindPipe();
  expect([pipe.transform('customers'), pipe.transform('products')]).toEqual(['CUSTOMERS', 'PRODUCTS']);
  for (const kind of ['CUSTOMERS', 'otros', 'constructor', '']) {
    expect(() => pipe.transform(kind)).toThrow(expect.objectContaining({ status: 404 }));
  }
});

it('volcar el cuerpo no enseña el contenido', () => {
  const body = upload('U0VDUkVUTw==');
  expect(body.toString() + JSON.stringify(body)).not.toContain('U0VDUkVUTw==');
});

it('la plantilla se descarga como adjunto con su nombre', async () => {
  const { controller } = setup();
  const headers: Record<string, unknown> = {};
  const res = { status: vi.fn(), setHeader: (name: string, value: unknown) => void (headers[name] = value), end: vi.fn() };
  await controller.template('PRODUCTS', res as unknown as Response);
  expect(headers).toEqual({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="plantilla-productos.xlsx"',
    'Content-Length': 4,
  });
  expect(res.end).toHaveBeenCalledWith(Buffer.from('xlsx'));
});
