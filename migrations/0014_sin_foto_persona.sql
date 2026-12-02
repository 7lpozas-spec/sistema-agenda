-- La app ya no captura la foto de la persona: solo cédula (frente y reverso) y, si corresponde, licencia.
-- Los registros anteriores de otros tipos dejan de estar vigentes; no se borran.
UPDATE documentos SET vigente = 0
WHERE vigente = 1 AND tipo NOT IN ('CARNET_FRENTE', 'CARNET_REVERSO', 'LICENCIA_FRENTE', 'LICENCIA_REVERSO');
