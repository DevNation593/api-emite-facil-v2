# Pruebas de carga con k6

```bash
test/load/run.sh todos smoke        # corta: comprueba que todo funciona
test/load/run.sh concentrada carga  # rampa hasta que se degrade
```

`run.sh` levanta la infraestructura (proyecto de Docker `einvoice-load`), compila, migra, arranca un SRI simulado, la API y un worker aparte, crea las empresas, corre k6, comprueba los secuenciales y lo borra todo, volúmenes incluidos. Necesita `npm ci`, Docker y k6 (en Linux, sin k6 usa su imagen). Usa los mismos puertos que la infraestructura de desarrollo: hay que detenerla antes (`docker compose --env-file .env -f infra/docker-compose.yml stop`).

Nunca toca otra base ni el SRI real: `env.sh` manda sobre las variables exportadas, y la siembra se niega si la API o la base no son locales o si el nombre de la base no termina en `_load`.

**No lanzarla contra Vercel**: solo permite pruebas de carga en planes Enterprise y con aprobación previa.

## Escenarios

| Escenario | Qué hace | Qué mide |
|---|---|---|
| `lecturas` | Listado y detalle de comprobantes, listado de clientes | p95 < 500 ms (doc 01) |
| `repartida` | Emite facturas rotando entre todas las empresas | Techo de emisión de una instancia: validación XSD, CPU y conexiones |
| `concentrada` | Emite siempre en el mismo punto de emisión | Espera por el contador del secuencial, bloqueado mientras se valida el XML |

| Perfil | Carga |
|---|---|
| `smoke` | Tasa baja y fija, 20 s por escenario |
| `carga` | Rampa de unos 5 minutos; se detiene al pasar el umbral de latencia o de errores |

La emisión no tiene un objetivo acordado: sus 2 s de p95 solo marcan cuándo se considera saturada.

## Leer el resultado

- La salida queda en `test/load/.salida/`: un resumen JSON por escenario y los registros de la API, el worker y el SRI simulado.
- Si `dropped_iterations` aparece, k6 no pudo mantener la tasa: la API ya estaba saturada.
- `run.sh` termina con error si k6 no cumple un umbral (código 99), algo que en `carga` puede ser justo lo que se buscaba, o si hay secuenciales repetidos o saltados, que siempre es un defecto.
- k6, la API y la base comparten máquina: los números sirven para comparar dos versiones en la misma máquina, no como capacidad de producción. Con `todos`, además, el worker sigue procesando lo que dejó el escenario anterior; para comparar, correr uno solo.

## Ajustes

Variables que se pueden fijar al llamar a `run.sh`: `DB_POOL_SIZE` (5), `EINVOICE_WORKER_MAX_CONSUMERS` (4), `LOAD_WORKER` (`true`), `LOAD_SRI_DELAY_MS` (200), `LOAD_TENANTS` (20), `LOAD_INVOICES_PER_TENANT` (25), `EINVOICE_RATE_LIMIT_REQUESTS` y `EINVOICE_RATE_LIMIT_WRITES` (sin límite efectivo).

```bash
DB_POOL_SIZE=20 LOAD_WORKER=false test/load/run.sh repartida carga
```

## En GitHub

`.github/workflows/load.yml` corre el perfil `smoke` cuando un pull request toca `test/load/`, y cualquiera a mano (Actions → carga → Run workflow; GitHub muestra ese botón cuando el archivo ya está en la rama por defecto).
