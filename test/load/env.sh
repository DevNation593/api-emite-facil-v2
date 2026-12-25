# Entorno de las pruebas de carga: todo local, desechable y sin secretos reales. Lo carga run.sh con `.`, y manda
# sobre lo que haya exportado en la consola: así una DATABASE_URL de otra base nunca llega a la prueba.

DATABASE_URL=postgresql://carga:carga@localhost:5432/einvoice_load
RABBITMQ_URL=amqp://carga:carga@localhost:5672
REDIS_URL=redis://:carga@localhost:6379
S3_BUCKET=einvoice-load
S3_ENDPOINT=http://localhost:9090
S3_REGION=auto
S3_ACCESS_KEY_ID=carga
S3_SECRET_ACCESS_KEY=carga
S3_FORCE_PATH_STYLE=true

EINVOICE_JWT_SECRET=clave-solo-para-pruebas-de-carga-local
# 32 bytes (0x01 repetido) en Base64, como en las pruebas de integración.
EINVOICE_MASTER_KEY=AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=
EINVOICE_WEB_URL=http://localhost:3000
LOGGING_STRUCTURED_FORMAT_CONSOLE=ecs
DELIVERY_EMAIL_ENABLED=false
EINVOICE_WEBHOOKS_ENABLED=false

# Puertos propios: no chocan con una API de desarrollo en el 8080.
LOAD_API_PORT=18080
LOAD_WORKER_PORT=18081
LOAD_SRI_PORT=18099
LOAD_BASE_URL=http://127.0.0.1:$LOAD_API_PORT

# El SRI es siempre el simulado, en los dos ambientes.
SRI_ENABLED_ENVIRONMENTS=1
EINVOICE_SRI_ALLOW_CUSTOM_ENDPOINTS=true
EINVOICE_SRI_TEST_RECEPTION=http://127.0.0.1:$LOAD_SRI_PORT/recepcion
EINVOICE_SRI_TEST_AUTHORIZATION=http://127.0.0.1:$LOAD_SRI_PORT/autorizacion
EINVOICE_SRI_PRODUCTION_RECEPTION=$EINVOICE_SRI_TEST_RECEPTION
EINVOICE_SRI_PRODUCTION_AUTHORIZATION=$EINVOICE_SRI_TEST_AUTHORIZATION

# Lo que sí se puede cambiar desde fuera para comparar ejecuciones.
DB_POOL_SIZE=${DB_POOL_SIZE:-5}
EINVOICE_WORKER_MAX_CONSUMERS=${EINVOICE_WORKER_MAX_CONSUMERS:-4}
LOAD_WORKER=${LOAD_WORKER:-true}
LOAD_SRI_DELAY_MS=${LOAD_SRI_DELAY_MS:-200}
LOAD_TENANTS=${LOAD_TENANTS:-20}
LOAD_INVOICES_PER_TENANT=${LOAD_INVOICES_PER_TENANT:-25}
# Sin límite efectivo: se mide la API, no su freno. Para probar el freno, bajarlos.
EINVOICE_RATE_LIMIT_REQUESTS=${EINVOICE_RATE_LIMIT_REQUESTS:-100000000}
EINVOICE_RATE_LIMIT_WRITES=${EINVOICE_RATE_LIMIT_WRITES:-100000000}
