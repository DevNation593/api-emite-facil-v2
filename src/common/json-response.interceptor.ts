import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import type { Request, Response } from 'express';
import { map, type Observable } from 'rxjs';
import { ApiException } from './api-exception.js';

const JSON_TYPE = 'application/json';
const SUFFIX_JSON = /^application\/[^*/\s]+\+json$/;

/** Lo que negotiateJson devuelve para un Accept que Spring no sabe leer: responde 406 sin cuerpo. */
export const UNPARSEABLE_ACCEPT = Symbol('UNPARSEABLE_ACCEPT');

/** El 406 sin cuerpo ni Content-Type de Spring ante un Accept ilegible: ni el error puede negociarse. */
export class UnparseableAcceptException extends Error {}

/**
 * El Content-Type de una respuesta JSON según Accept, como el conversor de Jackson en Spring MVC,
 * que escribe application/json y application/*+json: el primer tipo aceptado (por calidad) que sea
 * compatible. Si es más concreto que el producible (sin comodines), se responde con él y sus parámetros, sin la
 * calidad, como `getMostSpecificMediaType`. null si ninguno es compatible (406); UNPARSEABLE_ACCEPT si una
 * calidad no es un número entre 0 y 1.
 */
export function negotiateJson(accept: string | undefined): string | null | typeof UNPARSEABLE_ACCEPT {
  if (accept === undefined || accept.trim() === '') return JSON_TYPE;
  const ranges = [];
  for (const [index, part] of accept.split(',').entries()) {
    const [rawType = '', ...rawParams] = part.split(';').map((p) => p.trim());
    const params = rawParams.filter((p) => p !== '');
    const q = params.find((p) => p.toLowerCase().startsWith('q='));
    const quality = q === undefined ? 1 : Number(q.slice(2));
    if (q !== undefined && (q.slice(2).trim() === '' || !(quality >= 0 && quality <= 1))) return UNPARSEABLE_ACCEPT;
    const rest = params.filter((p) => p !== q);
    ranges.push({ type: rawType.toLowerCase(), params: rest, quality, index });
  }
  const ordered = ranges
    .filter((range) => range.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.index - b.index);
  for (const { type, params } of ordered) {
    const concrete = type === JSON_TYPE || SUFFIX_JSON.test(type);
    if (concrete) return [type, ...params].join(';');
    if (type === '*/*' || type === 'application/*') return JSON_TYPE;
  }
  return null;
}

/**
 * Las respuestas JSON llevan el tipo negociado y sin `; charset=utf-8`, como Spring (Express lo
 * añade a todo texto). Un Accept que no admite JSON da 406, después de ejecutar el handler, igual
 * que en Spring. Las respuestas sin cuerpo y las que escribe el handler con @Res() no pasan por aquí.
 */
@Injectable()
export class JsonResponseInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    return next.handle().pipe(
      map((body: unknown) => {
        if (body === undefined || body === null) return body;
        const type = negotiateJson(req.headers.accept);
        if (type === UNPARSEABLE_ACCEPT) throw new UnparseableAcceptException();
        if (type === null) {
          throw new ApiException(406, 'REQUEST_REJECTED', 'La petición no se pudo procesar');
        }
        res.setHeader('Content-Type', type);
        // Un Buffer no recibe el charset que res.send añade a los textos.
        res.json = (value: unknown) => res.send(Buffer.from(JSON.stringify(value), 'utf8'));
        return body;
      }),
    );
  }
}
