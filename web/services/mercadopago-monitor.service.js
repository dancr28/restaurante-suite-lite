'use strict';

/*
 * MP_POINT_BACKGROUND_MONITOR_V1
 *
 * Monitor backend de operaciones Point YA creadas.
 *
 * PRINCIPIOS:
 * - Nunca crea una order Mercado Pago.
 * - Nunca repite POST /v1/orders.
 * - Sólo trabaja con operaciones que ya tienen mp_order_id.
 * - Un error de red NO significa pago rechazado.
 * - processed/accredited se finaliza con finalize() idempotente.
 * - Cerrar o recargar el navegador no detiene este monitor.
 */

const db =
  require('../config/db');

const point =
  require(
    './mercadopago-operations.service'
  );


const monitors =
  new Map();


const MAX_AGE_MS =
  20 * 60 * 1000;


/*
 * Backoff moderado.
 * Sólo existe mientras el cobro está activo.
 */
const DELAYS = [
  5000,
  8000,
  12000,
  20000,
  30000,
  45000,
  60000
];


const systemUser = {
  id: 0,
  nombre:
    'Sistema · Monitor Mercado Pago',
  rol: 'admin'
};


function delayFor(state) {
  const index =
    Math.min(
      Math.max(
        0,
        state.attempts - 1
      ),
      DELAYS.length - 1
    );

  return DELAYS[index];
}


function stop(
  operationId,
  reason = 'stopped'
) {
  const id =
    Number(operationId);

  const state =
    monitors.get(id);

  if (!state)
    return false;

  if (state.timer) {
    clearTimeout(
      state.timer
    );
  }

  monitors.delete(id);

  console.log(
    '[mercadopago-monitor]',
    `op=${id}`,
    `fin=${reason}`
  );

  return true;
}


function schedule(
  operationId,
  delay
) {
  const id =
    Number(operationId);

  const state =
    monitors.get(id);

  if (!state)
    return;

  state.timer =
    setTimeout(
      () => {
        tick(id).catch(
          err => {
            console.error(
              '[mercadopago-monitor]',
              `op=${id}`,
              'tick:',
              err.message
            );
          }
        );
      },
      delay
    );

  /*
   * El timer no debe impedir
   * que Node termine normalmente.
   */
  if (
    typeof state.timer.unref ===
    'function'
  ) {
    state.timer.unref();
  }
}


async function finalizeIfConfirmed(
  operation
) {
  if (
    operation?.estado_local !==
    'confirmada'
  ) {
    return false;
  }

  await point.finalize(
    operation.id,
    systemUser
  );

  stop(
    operation.id,
    'finalizada'
  );

  return true;
}


async function tick(operationId) {
  const id =
    Number(operationId);

  const state =
    monitors.get(id);

  if (!state)
    return;

  /*
   * Evita dos ticks simultáneos
   * para la misma operación.
   */
  if (state.running)
    return;

  if (
    Date.now() -
      state.startedAt >
    MAX_AGE_MS
  ) {
    stop(
      id,
      'limite_monitor'
    );

    console.warn(
      '[mercadopago-monitor]',
      `op=${id}`,
      'límite de 20 minutos alcanzado; queda persistida para recovery/manual.'
    );

    return;
  }

  state.running = true;
  state.attempts++;

  try {
    let operation =
      await point.getOperation(id);

    if (!operation) {
      stop(
        id,
        'no_encontrada'
      );
      return;
    }

    state.lastState =
      operation.estado_local;

    /*
     * Si otro proceso/frontend ya finalizó,
     * simplemente terminamos.
     */
    if (
      operation.estado_local ===
      'finalizada'
    ) {
      stop(
        id,
        'ya_finalizada'
      );
      return;
    }

    /*
     * Si ya quedó confirmada,
     * no necesitamos otro GET a MP.
     */
    if (
      await finalizeIfConfirmed(
        operation
      )
    ) {
      return;
    }

    /*
     * Estados financieros/terminales finales.
     */
    if (
      point.FINAL_LOCAL.has(
        operation.estado_local
      )
    ) {
      stop(
        id,
        operation.estado_local
      );
      return;
    }

    /*
     * action_required necesita revisión.
     * No debemos adivinar ni crear otro cobro.
     */
    if (
      operation.estado_local ===
      'requiere_accion'
    ) {
      stop(
        id,
        'requiere_accion'
      );

      console.warn(
        '[mercadopago-monitor]',
        `op=${id}`,
        'requiere revisión manual'
      );

      return;
    }

    /*
     * Sin mp_order_id no hay nada seguro
     * que consultar.
     *
     * NUNCA creamos una order de reemplazo.
     */
    if (!operation.mp_order_id) {
      stop(
        id,
        'sin_mp_order_id'
      );

      console.warn(
        '[mercadopago-monitor]',
        `op=${id}`,
        'sin mp_order_id; bloqueada para revisión'
      );

      return;
    }

    /*
     * Una sola consulta a MP por tick.
     */
    const result =
      await point.reconcile(
        id,
        systemUser
      );

    operation =
      result?.operation ||
      await point.getOperation(id);

    if (!operation) {
      stop(
        id,
        'no_encontrada'
      );
      return;
    }

    state.lastState =
      operation.estado_local;

    /*
     * processed/accredited:
     * finalize() hace la liquidación local
     * de manera idempotente.
     */
    if (
      await finalizeIfConfirmed(
        operation
      )
    ) {
      return;
    }

    if (
      operation.estado_local ===
      'finalizada'
    ) {
      stop(
        id,
        'finalizada'
      );
      return;
    }

    if (
      point.FINAL_LOCAL.has(
        operation.estado_local
      )
    ) {
      stop(
        id,
        operation.estado_local
      );
      return;
    }

    if (
      operation.estado_local ===
      'requiere_accion'
    ) {
      stop(
        id,
        'requiere_accion'
      );
      return;
    }

  } catch (err) {
    /*
     * Un timeout/502/error de red NO se
     * convierte en fallida.
     *
     * Conservamos la operación y
     * volveremos a consultar.
     */
    state.lastError =
      String(
        err?.message || err
      ).slice(0, 500);

    console.warn(
      '[mercadopago-monitor]',
      `op=${id}`,
      `intento=${state.attempts}`,
      `error=${state.lastError}`
    );

  } finally {
    const current =
      monitors.get(id);

    if (current) {
      current.running = false;

      schedule(
        id,
        delayFor(current)
      );
    }
  }
}


function watch(operationId) {
  const id =
    Number(operationId);

  if (
    !Number.isInteger(id) ||
    id <= 0
  ) {
    return {
      started: false,
      reason:
        'invalid_operation_id'
    };
  }

  if (monitors.has(id)) {
    return {
      started: false,
      already_running: true,
      operation_id: id
    };
  }

  monitors.set(
    id,
    {
      operationId: id,
      startedAt:
        Date.now(),
      attempts: 0,
      running: false,
      timer: null,
      lastState: null,
      lastError: null
    }
  );

  /*
   * Primer chequeo a los 2 segundos.
   */
  schedule(
    id,
    2000
  );

  console.log(
    '[mercadopago-monitor]',
    `op=${id}`,
    'iniciado'
  );

  return {
    started: true,
    operation_id: id
  };
}


async function resumeActive() {
  /*
   * Sólo operaciones activas que YA tienen
   * mp_order_id.
   *
   * incierta SIN mp_order_id queda fuera:
   * jamás intentamos crear otra order.
   */
  const [rows] =
    await db.query(`
      SELECT
        id,
        pedido_id,
        estado_local,
        mp_order_id
      FROM mercadopago_operaciones
      WHERE pedido_activo IS NOT NULL
        AND mp_order_id IS NOT NULL
        AND mp_order_id <> ''
      ORDER BY id ASC
    `);

  let started = 0;
  let existing = 0;

  for (const row of rows) {
    const result =
      watch(row.id);

    if (result.started)
      started++;

    if (result.already_running)
      existing++;
  }

  console.log(
    '[mercadopago-monitor]',
    `reanudar=${rows.length}`,
    `nuevos=${started}`,
    `existentes=${existing}`
  );

  return {
    found:
      rows.length,
    started,
    existing
  };
}


function state() {
  return Array.from(
    monitors.values()
  ).map(
    item => ({
      operation_id:
        item.operationId,

      attempts:
        item.attempts,

      running:
        item.running,

      age_ms:
        Date.now() -
        item.startedAt,

      last_state:
        item.lastState,

      last_error:
        item.lastError
    })
  );
}


module.exports = {
  watch,
  stop,
  resumeActive,
  state
};
