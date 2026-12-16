-- Los archivos pasan a un bucket de almacenamiento de objetos: la base guarda solo su huella SHA-256, con la que se
-- arma la clave del objeto y se comprueba lo que se lee. Las columnas de contenido quedan admitiendo nulos para lo
-- nuevo; lo que ya tenían se traslada al bucket (FileRelocation) y una migración posterior las borra. Nada de esto
-- reescribe tablas: solo cambia el catálogo.

-- Artefactos de los comprobantes: la huella ya existía.
ALTER TABLE document_artifacts ALTER COLUMN content DROP NOT NULL;

-- El .p12 cifrado: huella del blob cifrado tal como se guarda.
ALTER TABLE certificates ALTER COLUMN encrypted_p12 DROP NOT NULL;
ALTER TABLE certificates ADD COLUMN encrypted_p12_sha256 varchar(64);

-- La respuesta cruda del SRI de cada intento.
ALTER TABLE sri_attempts ADD COLUMN response_sha256 varchar(64);

-- Artefactos ya copiados al bucket. Vive aparte porque document_artifacts es de solo inserción, y sin clave foránea
-- por lo mismo que artifact_integrity.
CREATE TABLE document_artifact_moves (
 artifact_id uuid PRIMARY KEY,
 moved_at timestamptz NOT NULL
);
