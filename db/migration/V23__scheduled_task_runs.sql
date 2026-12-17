-- Reclamo de las tareas periódicas (purga de sesiones y enlaces vencidos, purga del historial de avisos, integridad de
-- los artefactos, traslado al bucket y limpieza de objetos huérfanos) cuando no hay un worker continuo: cada
-- instancia que recibe el tick intenta reclamar la tarea y solo una la ejecuta por intervalo.

CREATE TABLE scheduled_task_runs (
 name varchar(60) PRIMARY KEY,
 -- Última pasada completa; null mientras la tarea nunca se haya completado.
 last_completed_at timestamptz,
 -- Mientras sea futuro, alguien la está ejecutando; al vencer, otra instancia puede retomarla.
 claimed_until timestamptz,
 -- Punto donde se quedó una pasada partida en varios ticks; null si no hay pasada pendiente.
 cursor text
);
