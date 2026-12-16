import { negotiateJson, UNPARSEABLE_ACCEPT } from '../../../src/common/json-response.interceptor.js';

// Tipo de una respuesta JSON según Accept, como Jackson en Spring MVC (application/json y application/*+json).
it.each([
  [undefined, 'application/json'],
  ['', 'application/json'],
  ['application/json', 'application/json'],
  ['*/*', 'application/json'],
  ['application/*', 'application/json'],
  ['application/problem+json', 'application/problem+json'],
  ['text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'application/json'],
  ['application/json;q=0.5, application/problem+json', 'application/problem+json'],
  ['application/xml', null],
  ['text/plain, application/json;q=0', null],
  // El tipo aceptado es más concreto que el producible: Spring responde con él y sus parámetros, sin la calidad.
  ['application/json;charset=UTF-8', 'application/json;charset=UTF-8'],
  ['Application/JSON; charset=UTF-8; q=0.9', 'application/json;charset=UTF-8'],
  ['application/problem+json;v=2', 'application/problem+json;v=2'],
  ['application/*;charset=UTF-8', 'application/json'],
  // Una calidad que no es un número entre 0 y 1 hace ilegible la cabecera entera.
  ['application/json;q=abc', UNPARSEABLE_ACCEPT],
  ['*/*;q=2', UNPARSEABLE_ACCEPT],
])('Accept %j da %j', (accept, expected) => {
  expect(negotiateJson(accept)).toBe(expected);
});
