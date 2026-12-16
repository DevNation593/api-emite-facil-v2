# Migrador propio en lugar de Flyway

## Intención

Aplicar las migraciones sin Docker ni Java y sin que nadie las corra a mano desde su equipo: un workflow de GitHub
Actions aplica las pendientes al llegar a `main`. Flyway era la única pieza Java del proyecto y obligaba a usar
Docker para migrar, también en las pruebas.

## Objetivos

- Las migraciones siguen siendo los archivos `db/migration/V<n>__<descripción>.sql`, sin cambios.
- Se aplican en orden, cada una en su transacción; si una falla, se deshace y no se registra, y las siguientes no
  se aplican.
- Una migración ya aplicada que cambia se detecta (huella SHA-256) y el migrador se niega a seguir, como hacía
  Flyway con su checksum: respalda la regla de no editar migraciones publicadas.
- Dos ejecuciones a la vez no aplican nada dos veces (bloqueo consultivo de sesión).
- Una base migrada con Flyway se adopta sola: la primera vez se importan sus versiones aplicadas sin volver a
  ejecutarlas. `flyway_schema_history` no se borra.
- Mismas entradas que antes: `DATABASE_URL` (con `currentSchema` y `sslmode`), y `MIGRATE_DB_USER` /
  `MIGRATE_DB_PASSWORD` para migrar con el usuario que es dueño del esquema (`infra/postgres/roles.sql`).
- Nunca se imprime la URL ni la contraseña.

## No objetivos

- Migraciones fuera de transacción (`CREATE INDEX CONCURRENTLY`): ninguna la necesita hoy.
- Deshacer migraciones (no había `undo` con Flyway).
- Esperar a la migración antes de que Vercel despliegue: Vercel despliega `main` en paralelo al workflow. Una
  migración que rompa el código anterior sigue necesitando dividirse en dos versiones (doc 13).

## Enfoques considerados

- **A. Migrador propio en TypeScript con `pg` (elegido).** Sin dependencias nuevas, conserva los `.sql` y la
  comprobación de huellas.
- B. El migrador de Kysely con un proveedor que lea los `.sql`: no comprueba huellas.
- C. Prisma Migrate: exige un `schema.prisma` paralelo al esquema que ya genera Kysely, no expresa los
  disparadores ni las funciones `plpgsql`, añade su CLI y su motor y obliga a reorganizar las migraciones.

## Diseño

- `src/database/migrator.ts`: lee y ordena las migraciones (nombre `V<n>__<descripción>.sql`, versiones únicas;
  la huella se calcula sin BOM y con saltos de línea `\n`, para que no dependa del sistema), y expone
  `runMigrations(options)` con los comandos `migrate`, `validate` e `info`.
- Tabla `schema_migrations` (en el esquema de `currentSchema`, que se crea si no existe): `version` (clave),
  `description`, `checksum`, `applied_at`, `execution_ms`.
- `migrate`: bloqueo, adopción de Flyway si hace falta, comprobación de lo aplicado (huellas, versiones sin
  archivo, versiones locales anteriores a la última aplicada que no se aplicaron) y aplicación de lo pendiente.
- `validate`: la misma comprobación y, además, falla si hay pendientes (una base restaurada debe estar completa).
- `info`: lista aplicadas y pendientes sin cambiar nada.
- `src/database/migrate-cli.ts` y `npm run migrate [-- validate|info]`: compila y ejecuta con el `.env` de la raíz
  si existe. Código de salida 0 o 1.
- `.github/workflows/migrate.yml`: en cada push a `main` y a mano (eligiendo el comando), con el entorno
  `production` de GitHub y sus secrets `DATABASE_URL` (y, si se usan, `MIGRATE_DB_USER` / `MIGRATE_DB_PASSWORD`).
  Sin pendientes no hace nada.
- Se retiran `scripts/migrate.sh`, el servicio `migrate` del compose, la imagen de Flyway de las pruebas (el
  migrador corre en el propio proceso de las pruebas) y las menciones en la documentación; `restore.sh` cuenta las
  migraciones de `schema_migrations`.

## Lo que queda al implementador

Nombres internos, mensajes, y la forma exacta de las pruebas, siempre que cubran: base vacía, `currentSchema`,
credenciales de migración, esquema inválido rechazado sin imprimir la URL, migración editada, migración que falla,
adopción de Flyway, dos migradores a la vez y `validate` con pendientes.
