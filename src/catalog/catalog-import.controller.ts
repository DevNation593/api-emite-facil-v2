import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Param,
  type PipeTransform,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiException } from '../common/api-exception.js';
import { JsonString, NoControlChars, NotBlank, NotNull, Pattern, Size } from '../common/constraints.js';
import type { PageResponse } from '../common/pagination.js';
import { IntQueryPipe } from '../common/query-params.js';
import { decodeStrictBase64 } from '../common/strict-base64.js';
import { CurrentUserGuard } from '../identity/current-user.guard.js';
import { TenantAccessGuard } from '../tenancy/tenant-access.guard.js';
import { Tenant, type TenantAccess } from '../tenancy/tenant-access.js';
import { type ImportKind, SHEET_NAMES } from './catalog-import-columns.js';
import { type CatalogImport, type CatalogImportPreview, CatalogImportService } from './catalog-import.service.js';

/** 700 KB: en Base64 cabe en el megabyte que admite el proxy de la aplicación web. */
const MAX_FILE_BYTES = 716_800;
/** Algo más que ese tamaño en Base64, para que pasarse por poco dé el error que lo explica. */
const MAX_BASE64_LENGTH = 960_000;

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export class CatalogImportFileDto {
  @JsonString()
  @NotBlank()
  @Size({ max: 255 })
  @NoControlChars()
  fileName!: string;

  /** El .xlsx en Base64. */
  @JsonString()
  @NotBlank()
  @Size({ max: MAX_BASE64_LENGTH })
  content!: string;

  /** El archivo trae datos personales: no debe acabar en un log por un volcado accidental. */
  toString(): string {
    return 'CatalogImportFile';
  }

  toJSON(): object {
    return {};
  }
}

export class ConfirmCatalogImportDto extends CatalogImportFileDto {
  @JsonString()
  @NotNull()
  @Pattern('[0-9a-f]{64}')
  review!: string;
}

/** `customers` o `products` en la ruta; otro valor es una ruta que no existe. */
@Injectable()
export class ImportKindPipe implements PipeTransform<string, ImportKind> {
  transform(value: string): ImportKind {
    if (value === 'customers') return 'CUSTOMERS';
    if (value === 'products') return 'PRODUCTS';
    throw ApiException.notFound();
  }
}

function decode(content: string): Buffer {
  const file = decodeStrictBase64(content);
  if (file === null) throw new ApiException(400, 'MALFORMED_REQUEST', 'El campo content debe venir en Base64');
  if (file.length > MAX_FILE_BYTES) {
    throw new ApiException(422, 'CATALOG_IMPORT_FILE_INVALID', 'El archivo pasa de 700 KB: divídalo en varios');
  }
  return file;
}

/** Carga masiva de clientes y productos desde Excel. Solo personas: un sistema externo los registra por la API. */
@Controller('catalog-imports')
@UseGuards(CurrentUserGuard, TenantAccessGuard)
export class CatalogImportController {
  constructor(private readonly service: CatalogImportService) {}

  @Get()
  history(
    @Tenant() access: TenantAccess,
    @Query('page', new IntQueryPipe(0)) page: number,
    @Query('size', new IntQueryPipe(20)) size: number,
  ): Promise<PageResponse<CatalogImport>> {
    return this.service.history(access, page, size);
  }

  @Get('templates/:kind')
  async template(@Param('kind', ImportKindPipe) kind: ImportKind, @Res() res: Response): Promise<void> {
    const file = await this.service.template(kind);
    // res.end y no res.send, como en las demás descargas: el tipo va tal cual.
    res.status(200);
    res.setHeader('Content-Type', XLSX_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="plantilla-${SHEET_NAMES[kind].toLowerCase()}.xlsx"`);
    res.setHeader('Content-Length', file.length);
    res.end(file);
  }

  @Post(':kind/preview')
  @HttpCode(200)
  preview(
    @Tenant() access: TenantAccess,
    @Param('kind', ImportKindPipe) kind: ImportKind,
    @Body() request: CatalogImportFileDto,
  ): Promise<CatalogImportPreview> {
    return this.service.preview(access, kind, decode(request.content));
  }

  @Post(':kind')
  @HttpCode(201)
  confirm(
    @Tenant() access: TenantAccess,
    @Param('kind', ImportKindPipe) kind: ImportKind,
    @Body() request: ConfirmCatalogImportDto,
  ): Promise<CatalogImport> {
    return this.service.confirm(access, kind, request.fileName, decode(request.content), request.review);
  }
}
