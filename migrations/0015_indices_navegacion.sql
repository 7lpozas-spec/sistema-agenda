-- Índices para las consultas de las vistas más usadas (panel, auditoría, ficha, sesiones).
CREATE INDEX IF NOT EXISTS ix_auditoria_at ON auditoria (at);
CREATE INDEX IF NOT EXISTS ix_historial_cita ON cita_historial (cita_id, at);
CREATE INDEX IF NOT EXISTS ix_historial_evento ON cita_historial (evento, at);
CREATE INDEX IF NOT EXISTS ix_documentos_cita ON documentos (cita_id, tipo, vigente);
CREATE INDEX IF NOT EXISTS ix_citas_dia ON citas (fecha, agenda_id);
CREATE INDEX IF NOT EXISTS ix_citas_creado ON citas (creado_at);
CREATE INDEX IF NOT EXISTS ix_citas_ciudadano ON citas (ciudadano_id, fecha);
CREATE INDEX IF NOT EXISTS ix_sesiones_expira ON sesiones (expires_at);
