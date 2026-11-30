-- Persona a la que se le devuelve (o por la que se repone) el ahorro en una devolución. NULL = sin persona.
ALTER TABLE transfers ADD COLUMN person text;

-- Hasta ahora la persona de una devolución se deducía del nombre de la cuenta de origen. Para no cambiar
-- lo pendiente de lo ya registrado, esas devoluciones antiguas conservan ese nombre como persona.
-- (Sin auditoría: es una migración de datos, no un cambio del usuario.)
ALTER TABLE transfers DISABLE TRIGGER audit;
UPDATE transfers t SET person = f.name
FROM accounts f WHERE f.id = t.from_account_id AND t.kind = 'repayment' AND t.person IS NULL;
ALTER TABLE transfers ENABLE TRIGGER audit;
