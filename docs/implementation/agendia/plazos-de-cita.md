# Plazos de las citas en AgendIA

AG-TERMS cubre la API. El editor del negocio, la explicación de los límites y la revisión del cliente corresponden a AG-DEADLINES.

## Qué queda registrado

| Registro | Dato guardado | Uso |
| --- | --- | --- |
| Cita nueva | `bookingTimeTerms` con versión, revisión de política, minutos para cancelar y minutos para reprogramar | Resolver los límites de esa cita aunque el negocio edite su política |
| Propuesta de cliente o propietario | `bookingTimeBinding` con versión, revisión y huella de las cuatro reglas | Detectar cambios mientras está pendiente, incluidos cambios de contenido con la misma revisión |
| Oferta de espera | `timingFingerprint` en la oferta y su propuesta | Verificar el horario prometido antes de convertir la espera en cita |

La API deriva estos datos de la política leída dentro de la transacción. La revisión de los consentimientos y la de los plazos son independientes. La huella de la propuesta es privada. No se acepta una revisión o un plazo enviado por el navegador como prueba de la política vigente.

Una cita anterior sin la propiedad de plazos conserva cero minutos de anticipación para ambas acciones. Un objeto presente e inválido impide usarlas. Las propuestas anteriores sin vínculo solo pueden confirmarse con la política predeterminada de revisión cero. No se migran citas antiguas ni se cambian bloqueos de agenda.

## Cómo se decide una operación

1. Se valida la identidad y el alcance de la operación. Un resultado ya aplicado se recupera antes de consultar la política actual o exigir que siga vigente la propuesta.
2. En una reserva nueva se leen los plazos, el horario, la ocupación y las condiciones de la cuenta. La preparación del recordatorio y de la cuota se completa antes de escribir. La hora final debe seguir siendo válida.
3. Al reprogramar, se conservan los minutos y la revisión de la cita. Los límites pasan a calcularse a partir de la nueva hora de inicio. El cliente debe estar dentro del plazo de origen y elegir un destino permitido por la política actual. El propietario conserva su excepción a los plazos comerciales, con el control de futuro y el tope de 366 días.
4. El plazo del cliente cierra exactamente en `inicio - minutos × 60 000`. El servidor vuelve a consultar el reloj después de las lecturas de recordatorios. Si se vence el plazo no se mueve ni cancela la cita y no se aplica el recordatorio preparado.
5. Los efectos de la reserva se guardan en la misma transacción. Un conflicto obliga a comprobar de nuevo las condiciones. La repetición de un resultado confirmado no vuelve a consumir cupo, crear recordatorios ni renovar la propuesta.

Si una propuesta deja de corresponder a las reglas, se solicita otra. Para la reserva y reprogramación del cliente, `BOOKING_TIME_POLICY_CHANGED` indica este conflicto y `CLIENT_CANCEL_DEADLINE_PASSED` o `CLIENT_RESCHEDULE_DEADLINE_PASSED` indican el vencimiento del plazo guardado. El contrato de la lista de espera conserva sus estados específicos. Las consultas históricas y el acceso a la cita no dependen de que siga abierto el plazo.

## Pruebas locales

Ejecuta `pnpm exec vitest run tests/agendia-terms- --maxWorkers=1`. Los cuatro grupos cubren cliente, propietario, reservas en D1 y lista de espera. Usan identidades sintéticas y almacenamiento local, sin entregas de correo ni operaciones en producción.
