'use strict';

/*
 * MP_POINT_CANCEL_V1
 *
 * REGLAS:
 * - Nunca cambia el estado financiero local manualmente.
 * - Siempre consulta/reconcilia con Mercado Pago.
 * - En SBX usa el simulador oficial.
 * - En producción usa /cancel.
 * - processed/finalizada nunca se interpreta como cancelación.
 */

const { randomUUID } = require('node:crypto');

/*
 * MP_CANCEL_IDEMPOTENCY_STABLE_V1
 *
 * Una misma operación Point debe reutilizar
 * la misma clave cuando se reintenta SU cancelación.
 *
 * La clave de cancelación es distinta de la utilizada
 * para crear la orden y sobrevive reinicios porque
 * parte de idempotency_key persistida en BD.
 */
function cancelIdempotencyKey(operation) {
  const original =
    String(
      operation?.idempotency_key || ''
    ).trim();

  if (!original) {
    throw fail(
      500,
      'La operación Point no tiene idempotency_key persistida; no es seguro cancelar automáticamente.'
    );
  }

  /*
   * Las operaciones actuales generan UUID,
   * por lo que "cancel-" + UUID queda muy
   * por debajo de 64 caracteres.
   */
  const key =
    `cancel-${original}`;

  if (key.length > 64) {
    throw fail(
      500,
      'La clave persistida de la operación no permite derivar una clave segura de cancelación.'
    );
  }

  return key;
}


const db = require('../config/db');
const point =
  require('./mercadopago-operations.service');

const API =
  'https://api.mercadopago.com';


function fail(status, message, details = null) {
  const err = new Error(message);
  err.status = status;

  if (details)
    err.details = details;

  return err;
}


function token() {
  const value =
    process.env.MP_ACCESS_TOKEN;

  if (!value) {
    throw fail(
      503,
      'Mercado Pago no está configurado.'
    );
  }

  return value;
}


async function mpFetch(
  path,
  options = {}
) {
  const headers = {
    Authorization:
      `Bearer ${token()}`,
    ...(options.headers || {})
  };

  const response =
    await fetch(
      API + path,
      {
        ...options,
        headers
      }
    );

  const text =
    await response.text();

  let data = null;

  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = {
        raw:
          text.slice(0, 1500)
      };
    }
  }

  return {
    status: response.status,
    ok: response.ok,
    data
  };
}


async function getLocalOperation(id) {
  const operationId =
    Number(id);

  if (
    !Number.isInteger(operationId) ||
    operationId <= 0
  ) {
    throw fail(
      400,
      'Operación Point inválida.'
    );
  }

  const [[row]] =
    await db.query(`
      SELECT *
      FROM mercadopago_operaciones
      WHERE id = ?
      LIMIT 1
    `, [operationId]);

  if (!row) {
    throw fail(
      404,
      'Operación Point no encontrada.'
    );
  }

  return row;
}


async function reconcileOnce(
  id,
  user
) {
  return point.reconcile(
    Number(id),
    user || {
      id: 0,
      nombre:
        'Sistema · Cancelación Point',
      rol: 'admin'
    }
  );
}


async function waitForCanceled(
  id,
  user
) {
  let result = null;

  for (
    let attempt = 1;
    attempt <= 6;
    attempt++
  ) {
    if (attempt > 1) {
      await new Promise(
        resolve =>
          setTimeout(resolve, 1200)
      );
    }

    result =
      await reconcileOnce(
        id,
        user
      );

    const state =
      result?.operation
        ?.estado_local;

    if (
      state === 'cancelada' ||
      state === 'fallida' ||
      state === 'expirada' ||
      state === 'finalizada' ||
      state === 'confirmada'
    ) {
      break;
    }
  }

  return result;
}


async function cancel(
  id,
  user
) {
  let op =
    await getLocalOperation(id);

  if (
    op.estado_local ===
    'cancelada'
  ) {
    return {
      canceled: true,
      already_canceled: true,
      operation:
        point.publicOperation
          ? point.publicOperation(op)
          : op
    };
  }

  if (
    [
      'confirmada',
      'finalizada',
      'reembolsada'
    ].includes(
      op.estado_local
    )
  ) {
    throw fail(
      409,
      'Esta operación ya tiene resultado financiero y no puede cancelarse como cobro pendiente.'
    );
  }

  if (!op.mp_order_id) {
    throw fail(
      409,
      'La operación todavía no tiene un Order ID confirmado. No se puede cancelar automáticamente.'
    );
  }

  /*
   * Primero consultamos el estado real.
   */
  const current =
    await mpFetch(
      `/v1/orders/${encodeURIComponent(op.mp_order_id)}`
    );

  if (!current.ok) {
    throw fail(
      502,
      'No se pudo consultar el estado actual de Mercado Pago.',
      {
        mp_http:
          current.status
      }
    );
  }

  const remoteStatus =
    current.data?.status;

  /*
   * Si ya está cancelada,
   * sólo conciliamos.
   */
  if (
    remoteStatus ===
    'canceled'
  ) {
    const result =
      await waitForCanceled(
        op.id,
        user
      );

    return {
      canceled:
        result?.operation
          ?.estado_local ===
        'cancelada',

      already_canceled: true,

      operation:
        result?.operation
    };
  }

  /*
   * Nunca intentar cancelar un pago
   * que Mercado Pago ya procesó.
   */
  if (
    remoteStatus ===
    'processed'
  ) {
    const result =
      await reconcileOnce(
        op.id,
        user
      );

    throw fail(
      409,
      'Mercado Pago ya procesó esta operación. No se puede cancelar como cobro pendiente.',
      {
        operation:
          result?.operation
      }
    );
  }

  if (
    remoteStatus ===
    'failed' ||
    remoteStatus ===
    'expired' ||
    remoteStatus ===
    'refunded'
  ) {
    const result =
      await reconcileOnce(
        op.id,
        user
      );

    return {
      canceled: false,
      terminal_state: true,
      operation:
        result?.operation
    };
  }

  const isSandboxTerminal =
    String(
      op.terminal_id || ''
    ).includes('SBX0000001');

  let requestResult;

  /*
   * Dispositivo virtual:
   * simulación oficial de canceled.
   */
  if (isSandboxTerminal) {
    requestResult =
      await mpFetch(
        `/v1/orders/${encodeURIComponent(op.mp_order_id)}/events`,
        {
          method: 'POST',

          headers: {
            'Content-Type':
              'application/json'
          },

          body: JSON.stringify({
            status: 'canceled'
          })
        }
      );

    if (
      !requestResult.ok &&
      requestResult.status !== 204
    ) {
      throw fail(
        502,
        'Mercado Pago TEST no aceptó la simulación de cancelación.',
        {
          mp_http:
            requestResult.status,
          mp_response:
            requestResult.data
        }
      );
    }

  } else {

    if (
      remoteStatus !== 'created' &&
      remoteStatus !== 'at_terminal'
    ) {
      throw fail(
        409,
        `La operación no puede cancelarse en su estado actual (${remoteStatus || 'desconocido'}).`
      );
    }

    const headers = {
      'Content-Type':
        'application/json',

      'X-Idempotency-Key':
        cancelIdempotencyKey(op)
    };

    /*
     * Orders API:
     * permite solicitar cancelación
     * de at_terminal con este header.
     *
     * Aun así NO asumimos éxito:
     * después se reconcilia.
     */
    if (
      remoteStatus ===
      'at_terminal'
    ) {
      headers[
        'x-allow-cancelable-status'
      ] = 'at_terminal';
    }

    requestResult =
      await mpFetch(
        `/v1/orders/${encodeURIComponent(op.mp_order_id)}/cancel`,
        {
          method: 'POST',
          headers
        }
      );

    /*
     * Incluso ante error,
     * reconciliamos antes de decidir.
     */
    if (!requestResult.ok) {
      const reconciled =
        await reconcileOnce(
          op.id,
          user
        );

      if (
        reconciled?.operation
          ?.estado_local ===
        'cancelada'
      ) {
        return {
          canceled: true,
          operation:
            reconciled.operation
        };
      }

      throw fail(
        requestResult.status >= 400 &&
        requestResult.status < 500
          ? 409
          : 502,

        'Mercado Pago no confirmó la cancelación. La operación continúa bloqueada para evitar un doble cobro.',

        {
          mp_http:
            requestResult.status,

          mp_response:
            requestResult.data,

          operation:
            reconciled?.operation
        }
      );
    }
  }

  /*
   * La aceptación del POST NO basta.
   * Esperamos/reconciliamos.
   */
  const result =
    await waitForCanceled(
      op.id,
      user
    );

  const finalState =
    result?.operation
      ?.estado_local;

  if (
    finalState ===
    'confirmada' ||
    finalState ===
    'finalizada'
  ) {
    throw fail(
      409,
      'La operación terminó como pago confirmado mientras se solicitaba la cancelación. NO debe volver a cobrarse.',
      {
        operation:
          result?.operation
      }
    );
  }

  return {
    canceled:
      finalState ===
      'cancelada',

    pending:
      ![
        'cancelada',
        'fallida',
        'expirada'
      ].includes(finalState),

    operation:
      result?.operation
  };
}


module.exports = {
  cancel
};
