#!/usr/bin/env bash
# Prueba de carga completa contra una pila local desechable: levanta la infraestructura, la API, el worker y un SRI
# simulado, crea los datos, corre k6, comprueba los secuenciales y lo borra todo al terminar.
#   test/load/run.sh [lecturas|repartida|concentrada|todos] [smoke|carga]
set -euo pipefail
cd "$(dirname "$0")/../.."

scenario="${1:-todos}"
profile="${2:-smoke}"
case "$scenario" in
  todos) scenarios="lecturas concentrada repartida" ;;
  lecturas | repartida | concentrada) scenarios="$scenario" ;;
  *) echo "Escenario desconocido: $scenario" >&2; exit 2 ;;
esac
case "$profile" in smoke | carga) ;; *) echo "Perfil desconocido: $profile" >&2; exit 2 ;; esac

K6_IMAGE=grafana/k6:2.4.0
if ! command -v k6 >/dev/null && [ "$(uname)" != Linux ]; then
  echo "Falta k6 (en macOS: brew install k6)" >&2
  exit 2
fi

set -a
. test/load/env.sh
set +a
# Cambiarían la base que se migra o el modo en que corre la API.
unset MIGRATE_DB_USER MIGRATE_DB_PASSWORD VERCEL EINVOICE_TICK_SECRET EINVOICE_DB_SEARCH_PATH_FROM_ROLE SERVER_PORT

out=test/load/.salida
rm -rf "$out"
mkdir -p "$out"

# Proyecto propio: sus volúmenes no son los de desarrollo y se pueden borrar.
compose() { docker compose -p einvoice-load -f infra/docker-compose.yml "$@"; }

pids=""
cleanup() {
  for pid in $pids; do kill "$pid" 2>/dev/null || true; done
  for pid in $pids; do wait "$pid" 2>/dev/null || true; done
  compose down -v >/dev/null 2>&1 || echo "No se pudo borrar la pila einvoice-load" >&2
}
trap cleanup EXIT
trap 'exit 130' INT TERM

wait_ready() { # nombre pid puerto
  for _ in $(seq 60); do
    # Si el proceso murió (puerto ocupado), quien responde es otro.
    kill -0 "$2" 2>/dev/null || break
    if curl -fsS -m 2 "http://127.0.0.1:$3/actuator/health/readiness" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  echo "$1 no arrancó; últimas líneas de su registro:" >&2
  tail -n 20 "$out/$1.log" >&2
  exit 1
}

run_k6() {
  if command -v k6 >/dev/null; then
    k6 run "$@" test/load/escenarios.ts
  else
    docker run --rm --network host --user "$(id -u):$(id -g)" -v "$PWD:/repo" -w /repo "$K6_IMAGE" \
      run "$@" test/load/escenarios.ts
  fi
}

compose up -d --wait
npm run build
node dist/database/migrate-cli.js migrate

node --import tsx test/load/sri-server.ts >"$out/sri.log" 2>&1 &
sri_pid=$!
pids="$sri_pid"
EINVOICE_WORKER_ENABLED=false PORT="$LOAD_API_PORT" node dist/main.js >"$out/api.log" 2>&1 &
api_pid=$!
pids="$pids $api_pid"
wait_ready api "$api_pid" "$LOAD_API_PORT"
kill -0 "$sri_pid" 2>/dev/null || { cat "$out/sri.log" >&2; exit 1; }
if [ "$LOAD_WORKER" = true ]; then
  EINVOICE_WORKER_ENABLED=true PORT="$LOAD_WORKER_PORT" node dist/main.js >"$out/worker.log" 2>&1 &
  worker_pid=$!
  pids="$pids $worker_pid"
  wait_ready worker "$worker_pid" "$LOAD_WORKER_PORT"
fi

node --import tsx test/load/seed.ts

status=0
run_id="carga-$(date +%s)"
for name in $scenarios; do
  echo "== $name ($profile)"
  # Un umbral que no se cumple (k6 sale con 99) no impide correr los demás ni comprobar los secuenciales.
  run_k6 -e ESCENARIO="$name" -e PERFIL="$profile" -e LOAD_BASE_URL="$LOAD_BASE_URL" -e EJECUCION="$run_id" \
    --summary-export "$out/$name.json" || status=$?
done
node --import tsx test/load/check-sequences.ts || status=1
exit "$status"
