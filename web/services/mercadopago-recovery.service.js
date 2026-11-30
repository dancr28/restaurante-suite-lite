'use strict';

const point =
  require(
    './mercadopago-operations.service'
  );

/* MP_POINT_MONITOR_RECOVERY_V1 */
const pointMonitor =
  require('./mercadopago-monitor.service');

let running = false;
let completedOnce = false;


/* ============================================================
 * RECOVERY DE ARRANQUE
 *
 * Guardas en memoria evitan dos ejecuciones simultáneas
 * dentro del mismo proceso Node.
 * ============================================================ */

async function run(options = {}) {
  if (running) {
    return {
      skipped: true,
      reason: 'already_running'
    };
  }

  running = true;

  try {
    const summary =
      await point.recoverActiveOperations(
        options
      );

    completedOnce = true;

    return {
      skipped: false,
      ...summary
    };

  } finally {
    running = false;
  }
}


/* ============================================================
 * ARRANQUE SEGURO
 *
 * Hay reintentos SOLAMENTE para conseguir acceso a MariaDB.
 *
 * Esto NO significa polling de Mercado Pago:
 * una vez que el recovery consigue ejecutarse,
 * cada operación con mp_order_id se consulta como máximo
 * una vez durante ese ciclo de arranque.
 * ============================================================ */

async function start() {
  const attempts = 5;

  for (
    let attempt = 1;
    attempt <= attempts;
    attempt++
  ) {
    try {
      const result =
        await run({
          finalizeConfirmed: true
        });

      if (result.skipped)
        return result;

      console.log(
        '[mercadopago-recovery]',
        point.recoveryLog(result)
      );

      for (
        const operation
        of result.operations || []
      ) {
        if (
          operation.action ===
            'confirmed_requires_review' ||
          operation.action ===
            'recovery_error' ||
          operation.action ===
            'blocked_without_mp_order_id'
        ) {
          console.warn(
            '[mercadopago-recovery]',
            `op=${operation.id}`,
            `pedido=${operation.pedido_id}`,
            `accion=${operation.action}`,
            operation.error
              ? `error=${operation.error}`
              : ''
          );
        }
      }

      /*
       * Recovery ya hizo su primera conciliación.
       * Ahora el monitor continúa únicamente con
       * operaciones que siguen activas y tienen
       * mp_order_id.
       */
      await pointMonitor.resumeActive();

      return result;

    } catch (err) {
      console.error(
        '[mercadopago-recovery]',
        `intento=${attempt}/${attempts}`,
        err.message
      );

      if (attempt === attempts)
        throw err;

      await new Promise(
        resolve =>
          setTimeout(
            resolve,
            attempt * 1500
          )
      );
    }
  }
}


function state() {
  return {
    running,
    completedOnce
  };
}


module.exports = {
  run,
  start,
  state
};
