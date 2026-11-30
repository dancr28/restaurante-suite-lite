'use strict';

const {
  randomUUID
} = require('node:crypto');

const db =
  require('../config/db');

const mp =
  require('./mercadopago.service');

const orders =
  require('./orders.service');

const ops =
  require('./operations.service');


/* ============================================================
 * CONSTANTES
 * ============================================================ */

const ACTIVE_LOCAL = new Set([
  'creando',
  'pendiente',
  'en_terminal',
  'confirmando',
  'incierta',
  'requiere_accion',
  'confirmada'
]);

const FINAL_LOCAL = new Set([
  'fallida',
  'cancelada',
  'expirada',
  'error',
  'finalizada',
  'reembolsada'
]);



/* ============================================================
 * TRANSACCION LOCAL
 * ============================================================ */

async function transaction(fn) {
  const conn =
    await db.getConnection();

  try {
    await conn.beginTransaction();

    const result =
      await fn(conn);

    await conn.commit();

    return result;

  } catch (err) {
    try {
      await conn.rollback();
    } catch {}

    throw err;

  } finally {
    conn.release();
  }
}


/* ============================================================
 * ERRORES
 * ============================================================ */

function fail(message, status = 400, extra = {}) {
  const err = new Error(message);
  err.status = status;

  Object.assign(err, extra);

  throw err;
}


/* ============================================================
 * UTILIDADES
 * ============================================================ */

function cents(value) {
  const n = Number(value);

  if (!Number.isFinite(n))
    return NaN;

  return Math.round(n * 100);
}

function money(value) {
  const c = cents(value);

  if (!Number.isInteger(c))
    return null;

  return (c / 100).toFixed(2);
}

function validRequestId(value) {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9:_-]{8,100}$/.test(value)
  );
}

function validTerminalId(value) {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9:_-]{5,160}$/.test(value)
  );
}

function mpErrorCode(err) {
  const errors =
    err?.mpResponse?.errors;

  if (
    Array.isArray(errors) &&
    errors[0]?.code
  ) {
    return String(errors[0].code);
  }

  return (
    err?.mpResponse?.code ||
    err?.mpResponse?.error ||
    null
  );
}


/* ============================================================
 * SNAPSHOT SEGURO
 *
 * Deliberadamente NO guardamos datos de tarjeta.
 * ============================================================ */

function safeMpSnapshot(order) {
  if (!order || typeof order !== 'object')
    return null;

  const payment =
    order?.transactions?.payments?.[0] || null;

  return {
    id: order.id || null,

    status:
      order.status || null,

    status_detail:
      order.status_detail || null,

    external_reference:
      order.external_reference || null,

    total_paid_amount:
      order.total_paid_amount || null,

    terminal_id:
      order?.config?.point?.terminal_id || null,

    payment: payment
      ? {
          id:
            payment.id || null,

          amount:
            payment.amount || null,

          paid_amount:
            payment.paid_amount || null,

          status:
            payment.status || null,

          status_detail:
            payment.status_detail || null,

          reference_id:
            payment.reference_id ||
            payment?.reference?.id ||
            null,

          payment_method_type:
            payment?.payment_method?.type || null,

          installments:
            payment?.payment_method?.installments || null
        }
      : null
  };
}


/* ============================================================
 * MAPEO DE ESTADOS
 * ============================================================ */

function classifyMpOrder(order) {
  const status =
    String(order?.status || '').toLowerCase();

  const payment =
    order?.transactions?.payments?.[0] || null;

  const paymentStatus =
    String(payment?.status || '').toLowerCase();

  const paymentDetail =
    String(
      payment?.status_detail || ''
    ).toLowerCase();

  switch (status) {
    case 'created':
      return {
        local: 'pendiente',
        final: false,
        approved: false
      };

    case 'at_terminal':
      return {
        local: 'en_terminal',
        final: false,
        approved: false
      };

    case 'processed': {
      /*
       * Para liberar una mesa en el futuro NO bastará
       * únicamente con order.status=processed.
       *
       * Exigimos también que la transacción de pago
       * esté procesada/acreditada.
       */
      const approved =
        paymentStatus === 'processed' &&
        paymentDetail === 'accredited';

      return {
        local:
          approved
            ? 'confirmada'
            : 'requiere_accion',

        final: approved,
        approved
      };
    }

    case 'failed':
      return {
        local: 'fallida',
        final: true,
        approved: false
      };

    case 'canceled':
      return {
        local: 'cancelada',
        final: true,
        approved: false
      };

    case 'expired':
      return {
        local: 'expirada',
        final: true,
        approved: false
      };

    case 'action_required':
      return {
        local: 'requiere_accion',
        final: false,
        approved: false
      };

    case 'refunded':
      return {
        local: 'reembolsada',
        final: true,
        approved: false
      };

    default:
      return {
        local: 'incierta',
        final: false,
        approved: false
      };
  }
}


/* ============================================================
 * SERIALIZAR OPERACION PARA FRONTEND
 * ============================================================ */

/*
 * MP_POINT_PAYMENT_DETAIL_V2
 *
 * respuesta_mp contiene únicamente el snapshot seguro
 * construido por safeMpSnapshot().
 *
 * Extraemos el status_detail de la TRANSACCIÓN porque
 * order.status_detail normalmente sólo dice "failed",
 * mientras payment.status_detail contiene la causa real.
 */
function paymentStatusDetailFromRow(row) {
  if (!row?.respuesta_mp)
    return null;

  try {
    const snapshot =
      typeof row.respuesta_mp === 'string'
        ? JSON.parse(row.respuesta_mp)
        : row.respuesta_mp;

    return (
      snapshot?.payment
        ?.status_detail ||
      null
    );

  } catch {
    return null;
  }
}


function publicOperation(row) {
  if (!row)
    return null;

  return {
    id: row.id,

    pedido_id:
      row.pedido_id,

    turno_id:
      row.turno_id,

    usuario_nombre:
      row.usuario_nombre,

    terminal_id:
      row.terminal_id,

    terminal_alias:
      row.terminal_alias,

    mp_order_id:
      row.mp_order_id,

    mp_payment_id:
      row.mp_payment_id,

    mp_reference_id:
      row.mp_reference_id,

    external_reference:
      row.external_reference,

    request_id:
      row.request_id,

    monto:
      Number(row.monto),

    estado_local:
      row.estado_local,

    estado_mp:
      row.estado_mp,

    status_detail:
      row.status_detail,

    /*
     * Detalle real de la transacción Point.
     * Ejemplos:
     * bad_filled_card_data
     * max_attempts_exceeded
     * amount_limit_exceeded
     */
    payment_status_detail:
      paymentStatusDetailFromRow(row),

    error_codigo:
      row.error_codigo,

    error_detalle:
      row.error_detalle,

    creada_en:
      row.creada_en,

    actualizada_en:
      row.actualizada_en,

    confirmada_en:
      row.confirmada_en,

    finalizada_en:
      row.finalizada_en,

    active:
      ACTIVE_LOCAL.has(
        row.estado_local
      ),

    /*
     * IMPORTANTE:
     * confirmed_payment NO significa que el pedido
     * ya fue liquidado localmente.
     */
    confirmed_payment:
      row.estado_local === 'confirmada'
  };
}


/* ============================================================
 * OBTENER OPERACION
 * ============================================================ */

async function getOperation(id, conn = db) {
  const [[row]] =
    await conn.query(
      `
      SELECT *
      FROM mercadopago_operaciones
      WHERE id=?
      LIMIT 1
      `,
      [id]
    );

  return row || null;
}


/* ============================================================
 * VALIDAR TERMINAL
 * ============================================================ */

async function terminalSnapshot(
  conn,
  terminalId
) {
  /*
   * La terminal virtual únicamente existe en TEST.
   */
  if (
    mp.isTest() &&
    terminalId ===
      'NEWLAND_N950__SBX0000001'
  ) {
    return {
      terminal_id: terminalId,
      alias:
        'Point Virtual · Pruebas',
      activo: 1,
      operating_mode: 'PDV',
      virtual: true
    };
  }

  const [[terminal]] =
    await conn.query(
      `
      SELECT *
      FROM mercadopago_terminales
      WHERE terminal_id=?
      LIMIT 1
      `,
      [terminalId]
    );

  if (!terminal)
    fail(
      'La terminal Point no está registrada. Actualiza la lista de terminales.',
      404
    );

  if (!Number(terminal.activo))
    fail(
      'La terminal Point está desactivada.',
      409
    );

  if (
    terminal.operating_mode &&
    terminal.operating_mode !== 'PDV'
  ) {
    fail(
      'La terminal Point no está configurada en modo PDV.',
      409
    );
  }

  return terminal;
}


/* ============================================================
 * PREPARAR OPERACION LOCAL
 * ============================================================ */

async function prepare(
  body,
  user
) {
  const pedidoId =
    Number(body?.pedido_id);

  const terminalId =
    String(
      body?.terminal_id || ''
    ).trim();

  const requestId =
    String(
      body?.request_id || ''
    ).trim();

  /*
   * MP_POINT_DISCOUNT_V2
   *
   * El navegador sólo solicita un descuento por ID.
   * Nunca confiamos en subtotal, descuento ni total
   * calculados por JavaScript.
   */
  const rawDiscountId =
    body?.descuento_id;

  const requestedDiscountId =
    rawDiscountId === null ||
    rawDiscountId === undefined ||
    rawDiscountId === ''
      ? null
      : Number(rawDiscountId);

  if (
    requestedDiscountId !== null &&
    (
      !Number.isInteger(
        requestedDiscountId
      ) ||
      requestedDiscountId <= 0
    )
  ) {
    fail(
      'descuento_id inválido',
      400
    );
  }

  if (
    !Number.isInteger(pedidoId) ||
    pedidoId <= 0
  ) {
    fail(
      'pedido_id inválido'
    );
  }

  if (!validTerminalId(terminalId))
    fail(
      'terminal_id inválido'
    );

  if (!validRequestId(requestId))
    fail(
      'request_id inválido'
    );

  return transaction(
    async (conn) => {
      /*
       * Bloqueamos primero el pedido.
       * Dos POS intentando cobrar la misma mesa
       * quedan serializados aquí.
       */
      const [[pedido]] =
        await conn.query(
          `
          SELECT *
          FROM pedidos
          WHERE id=?
          FOR UPDATE
          `,
          [pedidoId]
        );

      if (!pedido)
        fail(
          'Pedido no encontrado',
          404
        );

      if (
        ![
          'abierto',
          'pendiente'
        ].includes(pedido.estado)
      ) {
        fail(
          'El pedido ya no está disponible para cobro.',
          409
        );
      }

      /*
       * Idempotencia del botón / navegador.
       */
      const [[sameRequest]] =
        await conn.query(
          `
          SELECT *
          FROM mercadopago_operaciones
          WHERE request_id=?
          LIMIT 1
          `,
          [requestId]
        );

      if (sameRequest) {
        if (
          Number(sameRequest.pedido_id) !==
            pedidoId ||
          sameRequest.terminal_id !==
            terminalId
        ) {
          fail(
            'La clave de operación ya pertenece a otro cobro.',
            409
          );
        }

        return {
          operation:
            sameRequest,
          reused: true
        };
      }

      /*
       * Segunda barrera contra doble cobro.
       */
      const [[active]] =
        await conn.query(
          `
          SELECT *
          FROM mercadopago_operaciones
          WHERE pedido_activo=?
          LIMIT 1
          FOR UPDATE
          `,
          [pedidoId]
        );

      if (active) {
        fail(
          'Este pedido ya tiene un cobro Point pendiente o por conciliar.',
          409,
          {
            operation:
              publicOperation(active)
          }
        );
      }

      const terminal =
        await terminalSnapshot(
          conn,
          terminalId
        );

      /*
       * MP_POINT_AUTHORITATIVE_PREPARE_V1
       *
       * El monto se calcula desde los pedido_items
       * persistidos utilizando la misma función sum()
       * del cobro normal.
       *
       * El navegador NO decide cuánto se cobra.
       */
      /*
       * MP_POINT_DISCOUNT_AUTHORITATIVE_V2
       *
       * 1. Verificamos primero el estado financiero
       *    ACTUAL del pedido.
       *
       * 2. Calculamos después el descuento solicitado.
       *
       * Esto permite:
       * - aplicar descuento
       * - cambiar descuento
       * - quitar descuento
       *
       * sin confiar en montos del navegador.
       */
      const currentAuthoritative =
        await orders.authoritativeOpenOrderTotal(
          conn,
          pedidoId,
          pedido.descuento_id || null
        );

      const persistedCents =
        cents(pedido.total);

      if (
        persistedCents !==
        currentAuthoritative.total
      ) {
        fail(
          'La comanda cambió o su total está desactualizado. Guarda o recarga el pedido antes de cobrar.',
          409
        );
      }

      const authoritative =
        (
          Number(
            pedido.descuento_id || 0
          ) ===
          Number(
            requestedDiscountId || 0
          )
        )
          ? currentAuthoritative
          : await orders.authoritativeOpenOrderTotal(
              conn,
              pedidoId,
              requestedDiscountId
            );

      const totalCents =
        authoritative.total;

      if (
        !Number.isInteger(totalCents) ||
        totalCents <= 0
      ) {
        fail(
          'El pedido no tiene un total válido para cobrar.',
          409
        );
      }

      const authoritativeAmount =
        money(
          totalCents / 100
        );

      /*
       * Persistimos el resultado autoritativo ANTES
       * de crear la operación Point.
       *
       * Si posteriormente se acredita la tarjeta,
       * finalize() encontrará exactamente el mismo
       * pedido.total que operation.monto.
       */
      await conn.query(
        `
        UPDATE pedidos
        SET
          subtotal_antes_descuento=?,
          descuento_id=?,
          descuento_monto=?,
          total=?
        WHERE id=?
        `,
        [
          money(
            authoritative.subtotal / 100
          ),
          authoritative.discountId,
          money(
            authoritative.discountCents / 100
          ),
          authoritativeAmount,
          pedidoId
        ]
      );

      /*
       * Guardamos el turno abierto actual.
       * Si posteriormente se reinicia el servidor,
       * la operación conserva el turno con el que
       * comenzó.
       */
      const [[shift]] =
        await conn.query(
          `
          SELECT id
          FROM turnos_caja
          WHERE fecha_cierre IS NULL
          ORDER BY id DESC
          LIMIT 1
          `
        );

      if (!shift)
        fail(
          'No hay un turno de caja abierto.',
          409
        );

      const idempotencyKey =
        randomUUID();

      const externalReference =
        (
          'RS-P' +
          pedidoId +
          '-' +
          randomUUID()
            .replace(/-/g, '')
            .slice(0, 20)
        ).slice(0, 64);

      const [insert] =
        await conn.query(
          `
          INSERT INTO mercadopago_operaciones(
            pedido_id,
            turno_id,
            usuario_nombre,
            terminal_id,
            terminal_alias,
            external_reference,
            idempotency_key,
            request_id,
            monto,
            estado_local
          )
          VALUES(?,?,?,?,?,?,?,?,?,'creando')
          `,
          [
            pedidoId,
            shift.id,
            user.nombre,
            terminalId,
            terminal.alias || null,
            externalReference,
            idempotencyKey,
            requestId,
            authoritativeAmount
          ]
        );

      const operation =
        await getOperation(
          insert.insertId,
          conn
        );

      await ops.audit(
        conn,
        user,
        'mercadopago.prepared',
        operation.id,
        {
          pedido_id:
            pedidoId,

          terminal_id:
            terminalId,

          monto:
            authoritativeAmount,

          subtotal:
            money(
              authoritative.subtotal / 100
            ),

          descuento_id:
            authoritative.discountId,

          descuento_monto:
            money(
              authoritative.discountCents / 100
            ),

          request_id:
            requestId
        }
      );

      return {
        operation,
        reused: false
      };
    }
  );
}


/* ============================================================
 * GUARDAR RESPUESTA DE MP
 * ============================================================ */

async function saveMpState(
  operationId,
  order,
  user = {
    nombre: 'Sistema'
  }
) {
  const classification =
    classifyMpOrder(order);

  const payment =
    order?.transactions?.payments?.[0] || null;

  const snapshot =
    safeMpSnapshot(order);

  return transaction(
    async (conn) => {
      const [[operation]] =
        await conn.query(
          `
          SELECT *
          FROM mercadopago_operaciones
          WHERE id=?
          FOR UPDATE
          `,
          [operationId]
        );

      if (!operation)
        fail(
          'Operación Point no encontrada.',
          404
        );

      /*
       * Una operación liquidada localmente nunca
       * vuelve hacia atrás por una consulta tardía.
       */
      if (
        operation.estado_local ===
        'finalizada'
      ) {
        return operation;
      }

      await conn.query(
        `
        UPDATE mercadopago_operaciones
        SET
          mp_order_id=?,
          mp_payment_id=?,
          mp_reference_id=?,
          estado_local=?,
          estado_mp=?,
          status_detail=?,
          error_codigo=NULL,
          error_detalle=NULL,
          respuesta_mp=?,
          confirmada_en=
            CASE
              WHEN ?='confirmada'
              THEN COALESCE(confirmada_en,NOW())
              ELSE confirmada_en
            END,
          finalizada_en=
            CASE
              WHEN ? IN (
                'fallida',
                'cancelada',
                'expirada',
                'reembolsada'
              )
              THEN COALESCE(finalizada_en,NOW())
              ELSE finalizada_en
            END
        WHERE id=?
        `,
        [
          order?.id || operation.mp_order_id,
          payment?.id || null,
          payment?.reference_id ||
          payment?.reference?.id ||
          null,

          classification.local,
          order?.status || null,
          order?.status_detail || null,

          JSON.stringify(snapshot),

          classification.local,
          classification.local,

          operationId
        ]
      );

      const updated =
        await getOperation(
          operationId,
          conn
        );

      await ops.audit(
        conn,
        user,
        'mercadopago.status',
        operationId,
        {
          pedido_id:
            updated.pedido_id,

          mp_order_id:
            updated.mp_order_id,

          estado_local:
            updated.estado_local,

          estado_mp:
            updated.estado_mp,

          status_detail:
            updated.status_detail,

          approved:
            classification.approved
        }
      );

      return updated;
    }
  );
}


/* ============================================================
 * ERROR AL CREAR ORDER
 * ============================================================ */

/* MP_POINT_ERROR_SNAPSHOT_V1
 * Conserva la respuesta de Mercado Pago cuando falla
 * la creación de una order.
 */
async function saveCreateError(
  operationId,
  err,
  user
) {
  const code =
    mpErrorCode(err);

  /*
   * Estos errores indican que ESTA solicitud no
   * debe convertirse automáticamente en otro cobro.
   *
   * 5xx / timeout son ambiguos:
   * la solicitud pudo haber llegado a MP.
   */
  const ambiguous =
    !err.mpStatus ||
    Number(err.mpStatus) >= 500 ||
    code ===
      'idempotency_validation_failed' ||
    code ===
      'idempotency_key_already_used';

  let local =
    ambiguous
      ? 'incierta'
      : 'error';

  if (
    code ===
      'already_queued_order_for_terminal' ||
    code ===
      'already_queued_order_on_terminal'
  ) {
    local = 'error';
  }

  return transaction(
    async (conn) => {
      const [[operation]] =
        await conn.query(
          `
          SELECT *
          FROM mercadopago_operaciones
          WHERE id=?
          FOR UPDATE
          `,
          [operationId]
        );

      if (!operation)
        return null;

      await conn.query(
        `
        UPDATE mercadopago_operaciones
        SET
          estado_local=?,
            error_codigo=?,
            error_detalle=?,
            respuesta_mp=?,
            finalizada_en=
            CASE
              WHEN ?='error'
              THEN NOW()
              ELSE NULL
            END
        WHERE id=?
        `,
        [
          local,
          code ||
            String(
              err.mpStatus ||
              err.status ||
              'network_error'
            ),

          String(
              err.message ||
                'Error Mercado Pago'
            ).slice(0, 2000),

            err.mpResponse
              ? JSON.stringify(
                  err.mpResponse
                )
              : null,

            local,
          operationId
        ]
      );

      const updated =
        await getOperation(
          operationId,
          conn
        );

      await ops.audit(
        conn,
        user,
        'mercadopago.create_error',
        operationId,
        {
          pedido_id:
            updated.pedido_id,

          estado_local:
            updated.estado_local,

          error_codigo:
            updated.error_codigo,

          http_status:
            err.mpStatus || null
        }
      );

      return updated;
    }
  );
}


/* ============================================================
 * CREAR ORDER MP
 * ============================================================ */

async function create(
  body,
  user
) {
  const prepared =
    await prepare(
      body,
      user
    );

  let operation =
    prepared.operation;

  /*
   * Mismo request_id:
   * devolvemos exactamente la operación existente.
   * No volvemos a enviar otra order.
   */
  if (prepared.reused) {
    return {
      operation:
        publicOperation(operation),

      reused: true
    };
  }

  try {
    const order =
      await mp.createPointOrder({
        amount:
          Number(operation.monto),

        terminalId:
          operation.terminal_id,

        externalReference:
          operation.external_reference,

        idempotencyKey:
          operation.idempotency_key,

        description:
          'Restaurant Suite · Pedido ' +
          operation.pedido_id
      });

    operation =
      await saveMpState(
        operation.id,
        order,
        user
      );

    return {
      operation:
        publicOperation(operation),

      reused: false
    };

  } catch (err) {
    operation =
      await saveCreateError(
        operation.id,
        err,
        user
      );

    /*
     * En un error ambiguo devolvemos 202:
     * el cliente NO debe volver a cobrar.
     */
    if (
      operation?.estado_local ===
      'incierta'
    ) {
      return {
        operation:
          publicOperation(operation),

        reused: false,

        uncertain: true,

        warning:
          'No se pudo confirmar si Mercado Pago recibió la order. No vuelvas a cobrar hasta conciliar.'
      };
    }

    if (
      operation?.error_codigo ===
        'already_queued_order_for_terminal' ||
      operation?.error_codigo ===
        'already_queued_order_on_terminal'
    ) {
      fail(
        'La terminal Point ya tiene un cobro pendiente. Finalízalo o cancélalo antes de enviar otro.',
        409,
        {
          operation:
            publicOperation(operation)
        }
      );
    }

    err.operation =
      publicOperation(operation);

    throw err;
  }
}




/* ============================================================
 * RECUPERAR CREACION AMBIGUA
 * ============================================================ */

/*
 * MP_POINT_UNCERTAIN_CREATE_RECOVERY_V2
 *
 * Caso protegido:
 *
 *   1. Restaurant Suite envía POST /v1/orders.
 *   2. Mercado Pago puede haber recibido la solicitud.
 *   3. Hay timeout / 5xx / caída del proceso.
 *   4. Localmente NO alcanzamos a guardar mp_order_id.
 *
 * REGLA FINANCIERA:
 *
 * Nunca generamos:
 * - otra idempotency_key
 * - otro external_reference
 * - otro request_id
 * - otra operación local
 *
 * Repetimos EXACTAMENTE la misma operación persistida.
 *
 * Mercado Pago usa X-Idempotency-Key para impedir
 * que ese reenvío cree un segundo cobro.
 *
 * Sólo hacemos recuperación automática durante una
 * ventana corta. Una operación antigua queda bloqueada
 * para revisión manual.
 */

const UNCERTAIN_CREATE_RETRYABLE_LOCAL =
  new Set([
    'creando',
    'incierta'
  ]);

const UNCERTAIN_CREATE_RETRY_MAX_AGE_MS =
  10 * 60 * 1000;


function uncertainCreationAgeMs(operation) {
  const created =
    new Date(
      operation?.creada_en || 0
    ).getTime();

  if (!Number.isFinite(created))
    return Infinity;

  return Math.max(
    0,
    Date.now() - created
  );
}


async function auditUncertainCreateRetry(
  user,
  operation,
  action,
  details = {}
) {
  try {
    await transaction(
      async (conn) => {
        await ops.audit(
          conn,
          user,
          action,
          operation.id,
          {
            pedido_id:
              operation.pedido_id,

            external_reference:
              operation.external_reference,

            request_id:
              operation.request_id,

            ...details
          }
        );
      }
    );
  } catch {
    /*
     * Un fallo de auditoría jamás debe convertir
     * una situación financiera incierta en final.
     */
  }
}


async function retryUncertainCreation(
  operation,
  user
) {
  if (!operation) {
    return {
      operation: null,
      refreshed: false,
      retry_attempted: false,
      manual_review: true,
      warning:
        'No existe la operación Point para recuperar.'
    };
  }

  /*
   * Si ya apareció order_id, el camino correcto
   * vuelve a ser GET /v1/orders/{id}.
   */
  if (operation.mp_order_id) {
    return {
      operation:
        publicOperation(operation),

      refreshed: false,
      retry_attempted: false,
      use_get: true
    };
  }

  if (
    !UNCERTAIN_CREATE_RETRYABLE_LOCAL.has(
      operation.estado_local
    )
  ) {
    return {
      operation:
        publicOperation(operation),

      refreshed: false,
      retry_attempted: false,
      manual_review: true,
      warning:
        'El estado local no permite reconstruir automáticamente la creación Point.'
    };
  }

  /*
   * No reintentamos una incertidumbre antigua.
   *
   * La order actual se crea con expiration_time=PT15M.
   * Dejamos margen y usamos solamente los primeros
   * 10 minutos para recuperación automática.
   */
  const ageMs =
    uncertainCreationAgeMs(
      operation
    );

  if (
    ageMs >
    UNCERTAIN_CREATE_RETRY_MAX_AGE_MS
  ) {
    await auditUncertainCreateRetry(
      user,
      operation,
      'mercadopago.create_retry_manual_review',
      {
        age_ms: ageMs,
        reason:
          'retry_window_expired'
      }
    );

    return {
      operation:
        publicOperation(operation),

      refreshed: false,
      retry_attempted: false,
      manual_review: true,
      warning:
        'La creación Point incierta es demasiado antigua para reintentarla automáticamente. Permanece bloqueada para revisión.'
    };
  }

  await auditUncertainCreateRetry(
    user,
    operation,
    'mercadopago.create_retry_started',
    {
      age_ms: ageMs
    }
  );

  try {
    /*
     * MUY IMPORTANTE:
     *
     * Estos son exactamente los mismos datos usados
     * por create() en el primer POST.
     *
     * No se genera ningún identificador nuevo.
     */
    const order =
      await mp.createPointOrder({
        amount:
          Number(operation.monto),

        terminalId:
          operation.terminal_id,

        externalReference:
          operation.external_reference,

        idempotencyKey:
          operation.idempotency_key,

        description:
          'Restaurant Suite · Pedido ' +
          operation.pedido_id
      });

    const updated =
      await saveMpState(
        operation.id,
        order,
        user
      );

    return {
      operation:
        publicOperation(updated),

      refreshed: true,
      retry_attempted: true,
      recovered_creation: true
    };

  } catch (err) {
    const code =
      mpErrorCode(err);

    /*
     * NO usamos saveCreateError().
     *
     * Ya venimos de una solicitud ambigua.
     * Aunque este segundo intento falle, no tenemos
     * evidencia suficiente para liberar el pedido.
     *
     * Especialmente:
     * idempotency_key_already_used puede significar
     * que el body reconstruido no coincide y requiere
     * intervención manual.
     */
    await auditUncertainCreateRetry(
      user,
      operation,
      'mercadopago.create_retry_pending',
      {
        error_codigo:
          code || null,

        http_status:
          err.mpStatus ||
          err.status ||
          null,

        error:
          String(
            err.message || err
          ).slice(0, 500)
      }
    );

    const fresh =
      await getOperation(
        operation.id
      );

    return {
      operation:
        publicOperation(
          fresh || operation
        ),

      refreshed: false,
      retry_attempted: true,

      manual_review:
        [
          'idempotency_key_already_used',
          'idempotency_validation_failed'
        ].includes(code),

      warning:
        [
          'idempotency_key_already_used',
          'idempotency_validation_failed'
        ].includes(code)
          ? 'Mercado Pago rechazó la validación de idempotencia. La operación permanece bloqueada para revisión manual.'
          : 'La creación Point sigue sin poder confirmarse. No vuelvas a cobrar; la operación permanece bloqueada.'
    };
  }
}


/* ============================================================
 * CONCILIAR
 * ============================================================ */

async function reconcile(
  operationId,
  user
) {
  const operation =
    await getOperation(
      operationId
    );

  if (!operation)
    fail(
      'Operación Point no encontrada.',
      404
    );

  /*
   * Sin mp_order_id normalmente no podemos hacer GET.
   *
   * Si la creación quedó en un estado ambiguo,
   * podemos recuperar la MISMA solicitud utilizando
   * la MISMA idempotency_key.
   */
  if (!operation.mp_order_id) {
    if (
      UNCERTAIN_CREATE_RETRYABLE_LOCAL.has(
        operation.estado_local
      )
    ) {
      return retryUncertainCreation(
        operation,
        user
      );
    }

    return {
      operation:
        publicOperation(operation),

      refreshed: false,
      retry_attempted: false,
      manual_review: true,
      warning:
        'La operación no tiene order_id de Mercado Pago y su estado no permite recuperación automática.'
    };
  }

  try {
    const order =
      await mp.getOrder(
        operation.mp_order_id
      );

    const updated =
      await saveMpState(
        operation.id,
        order,
        user
      );

    return {
      operation:
        publicOperation(updated),

      refreshed: true
    };

  } catch (err) {
    /*
     * Un error consultando estado NO cambia
     * processed/failure por nuestra cuenta.
     */
    await transaction(
      async (conn) => {
        await ops.audit(
          conn,
          user,
          'mercadopago.reconcile_error',
          operation.id,
          {
            pedido_id:
              operation.pedido_id,

            mp_order_id:
              operation.mp_order_id,

            http_status:
              err.mpStatus || null,

            error:
              String(
                err.message || ''
              ).slice(0, 500)
          }
        );
      }
    );

    return {
      operation:
        publicOperation(operation),

      refreshed: false,

      warning:
        'No fue posible actualizar el estado con Mercado Pago. La operación conserva su estado anterior.'
    };
  }
}


/* ============================================================
 * OPERACION ACTIVA DE PEDIDO
 * ============================================================ */

async function activeForOrder(
  pedidoId
) {
  const [[row]] =
    await db.query(
      `
      SELECT *
      FROM mercadopago_operaciones
      WHERE pedido_activo=?
      LIMIT 1
      `,
      [pedidoId]
    );

  return publicOperation(
    row || null
  );
}


/* ============================================================
 * HISTORIAL
 * ============================================================ */

async function history(
  pedidoId = null
) {
  let sql =
    `
    SELECT *
    FROM mercadopago_operaciones
    `;

  const args = [];

  if (pedidoId) {
    sql +=
      ' WHERE pedido_id=?';

    args.push(
      Number(pedidoId)
    );
  }

  sql +=
    ' ORDER BY id DESC LIMIT 100';

  const [rows] =
    await db.query(
      sql,
      args
    );

  return rows.map(
    publicOperation
  );
}



/* ============================================================
 * VALIDAR PAGO CONFIRMADO
 * ============================================================ */

function validateConfirmedPayment(operation) {
  if (!operation)
    fail(
      'Operación Point no encontrada.',
      404
    );

  if (
    operation.estado_local !==
    'confirmada'
  ) {
    fail(
      'La operación Point todavía no está confirmada para liquidación.',
      409
    );
  }

  if (
    String(
      operation.estado_mp || ''
    ).toLowerCase() !==
    'processed'
  ) {
    fail(
      'Mercado Pago no confirmó la order como processed.',
      409
    );
  }

  let snapshot;

  try {
    snapshot =
      typeof operation.respuesta_mp ===
        'string'
        ? JSON.parse(
            operation.respuesta_mp
          )
        : operation.respuesta_mp;
  } catch {
    fail(
      'La respuesta confirmada de Mercado Pago no puede validarse.',
      409
    );
  }

  const payment =
    snapshot?.payment;

  if (!payment?.id) {
    fail(
      'La operación confirmada no contiene payment_id.',
      409
    );
  }

  if (
    String(
      payment.status || ''
    ).toLowerCase() !==
      'processed' ||
    String(
      payment.status_detail || ''
    ).toLowerCase() !==
      'accredited'
  ) {
    fail(
      'La transacción de Mercado Pago no está processed/accredited.',
      409
    );
  }

  /*
   * MP_POINT_TIP_VALIDATION_V2
   *
   * Mercado Pago Point puede acreditar:
   *
   * payment.amount
   *   = monto base enviado por Restaurant Suite
   *
   * payment.paid_amount
   *   = monto realmente pagado por el cliente,
   *     incluyendo propina cuando corresponda.
   *
   * Por seguridad NO basta con aceptar
   * paid_amount >= expected.
   *
   * El monto BASE debe seguir coincidiendo
   * exactamente con la operación creada por
   * Restaurant Suite. Sólo después calculamos
   * la diferencia positiva como propina.
   */
  const expected =
    cents(
      operation.monto
    );

  const basePaid =
    cents(
      payment.amount
    );

  const totalPaid =
    cents(
      payment.paid_amount ??
      payment.amount
    );

  if (
    !Number.isInteger(expected) ||
    expected <= 0
  ) {
    fail(
      'El monto local de la operación Point es inválido.',
      409
    );
  }

  if (
    !Number.isInteger(basePaid) ||
    basePaid <= 0
  ) {
    fail(
      'Mercado Pago no devolvió un monto base válido.',
      409
    );
  }

  if (
    !Number.isInteger(totalPaid) ||
    totalPaid <= 0
  ) {
    fail(
      'Mercado Pago no devolvió un monto pagado válido.',
      409
    );
  }

  /*
   * Protección principal:
   *
   * Restaurant Suite esperaba X y Mercado Pago
   * debe confirmar que el pago BASE fue X.
   */
  if (expected !== basePaid) {
    fail(
      'El monto base acreditado por Mercado Pago no coincide con el monto del pedido.',
      409,
      {
        expected:
          (expected / 100)
            .toFixed(2),

        base_paid:
          (basePaid / 100)
            .toFixed(2),

        total_paid:
          (totalPaid / 100)
            .toFixed(2)
      }
    );
  }

  /*
   * El total cobrado jamás puede ser menor
   * que el importe base confirmado.
   */
  if (totalPaid < basePaid) {
    fail(
      'Mercado Pago reportó un total pagado menor al monto base de la cuenta.',
      409,
      {
        base_paid:
          (basePaid / 100)
            .toFixed(2),

        total_paid:
          (totalPaid / 100)
            .toFixed(2)
      }
    );
  }

  const tipCents =
    totalPaid - basePaid;

  return {
    snapshot,
    payment,

    /*
     * amount sigue representando la VENTA.
     * No incluimos propina aquí.
     */
    amount:
      (basePaid / 100)
        .toFixed(2),

    total_paid:
      (totalPaid / 100)
        .toFixed(2),

    tip:
      (tipCents / 100)
        .toFixed(2)
  };
}


/* ============================================================
 * LIQUIDAR PAGO POINT
 *
 * Esta función:
 * - NO consulta Mercado Pago.
 * - Sólo acepta una confirmación YA persistida.
 * - Bloquea operación + pedido.
 * - Actualiza ambos en UNA MISMA transacción.
 * - Es idempotente.
 * - NO abre cajón.
 * - NO imprime todavía.
 * ============================================================ */

async function finalize(
  operationId,
  user
) {
  const id =
    Number(operationId);

  if (
    !Number.isInteger(id) ||
    id <= 0
  ) {
    fail(
      'ID de operación Point inválido.'
    );
  }

  return transaction(
    async (conn) => {
      /*
       * 1. Bloquear primero la operación.
       */
      const [[operation]] =
        await conn.query(
          `
          SELECT *
          FROM mercadopago_operaciones
          WHERE id=?
          FOR UPDATE
          `,
          [id]
        );

      if (!operation)
        fail(
          'Operación Point no encontrada.',
          404
        );

      /*
       * Exactly-once:
       *
       * Si una petición anterior ya hizo COMMIT,
       * no volvemos a registrar el pago.
       */
      if (
        operation.estado_local ===
        'finalizada'
      ) {
        const [[pedido]] =
          await conn.query(
            `
            SELECT
              id,
              mesa_numero,
              estado,
              metodo_pago,
              pago_tarjeta,
              total,
              fecha_pago,
              turno_id
            FROM pedidos
            WHERE id=?
            LIMIT 1
            `,
            [
              operation.pedido_id
            ]
          );

        return {
          operation:
            publicOperation(
              operation
            ),

          pedido:
            pedido || null,

          already_finalized:
            true
        };
      }

      /*
       * 2. Validar evidencia de Mercado Pago.
       */
      const confirmed =
        validateConfirmedPayment(
          operation
        );

      /*
       * 3. Bloquear el pedido.
       */
      const [[pedido]] =
        await conn.query(
          `
          SELECT *
          FROM pedidos
          WHERE id=?
          FOR UPDATE
          `,
          [
            operation.pedido_id
          ]
        );

      if (!pedido)
        fail(
          'El pedido asociado a la operación Point ya no existe.',
          409
        );

      /*
       * No asociamos silenciosamente un pago Point
       * a un pedido que ya fue cobrado por otro medio.
       */
      if (
        pedido.estado ===
        'pagado'
      ) {
        fail(
          'El pedido ya aparece pagado, pero esta operación Point aún no estaba finalizada. Requiere conciliación manual.',
          409
        );
      }

      if (
        ![
          'abierto',
          'pendiente'
        ].includes(
          pedido.estado
        )
      ) {
        fail(
          'El pedido ya no está en un estado liquidable.',
          409
        );
      }

      /*
       * El total no puede cambiar entre:
       *
       * crear order → acreditar tarjeta → liquidar.
       *
       * Más adelante también bloquearemos la edición
       * desde las rutas POS mientras exista pedido_activo.
       */
      if (
        cents(pedido.total) !==
        cents(operation.monto)
      ) {
        fail(
          'El total del pedido cambió después de iniciar el cobro Point. No se liquidará automáticamente.',
          409,
          {
            pedido_total:
              money(
                pedido.total
              ),

            point_total:
              money(
                operation.monto
              )
          }
        );
      }

      /*
       * 4. Registrar pago.
       *
       * IMPORTANTE:
       * - todo tarjeta
       * - efectivo = 0
       * - transferencia = 0
       * - cambio = 0
       * - NO hay operación de cajón
       *
       * Conservamos total/descuento ya existentes
       * del pedido; no recalculamos un cobro distinto
       * después de que la tarjeta ya fue acreditada.
       */
      await conn.query(
        `
        UPDATE pedidos
        SET
          estado='pagado',
          estado_despacho='entregado',
          metodo_pago='tarjeta',
          paga_con=NULL,
          cambio=0,
          turno_id=?,
          fecha_pago=NOW(),
          pago_efectivo=0,
          pago_tarjeta=?,
          pago_transferencia=0,
          propina=?
        WHERE id=?
        `,
        [
          operation.turno_id,
          confirmed.amount,
          confirmed.tip,
          pedido.id
        ]
      );

      /*
       * 5. Cerrar operación Point.
       *
       * Al pasar a finalizada,
       * pedido_activo generado se vuelve NULL
       * y se libera el bloqueo de doble cobro.
       */
      await conn.query(
        `
        UPDATE mercadopago_operaciones
        SET
          estado_local='finalizada',
          finalizada_en=
            COALESCE(
              finalizada_en,
              NOW()
            ),
          error_codigo=NULL,
          error_detalle=NULL
        WHERE id=?
        `,
        [operation.id]
      );

      /*
       * 6. Auditoría dentro de la MISMA transacción.
       */
      await ops.audit(
        conn,
        user,
        'mercadopago.finalized',
        operation.id,
        {
          pedido_id:
            pedido.id,

          mesa_numero:
            pedido.mesa_numero,

          monto:
            confirmed.amount,

          propina:
            confirmed.tip,

          total_pagado_point:
            confirmed.total_paid,

          terminal_id:
            operation.terminal_id,

          terminal_alias:
            operation.terminal_alias,

          mp_order_id:
            operation.mp_order_id,

          mp_payment_id:
            operation.mp_payment_id,

          metodo_pago:
            'tarjeta',

          drawer_opened:
            false
        }
      );

      const updatedOperation =
        await getOperation(
          operation.id,
          conn
        );

      const [[updatedPedido]] =
        await conn.query(
          `
          SELECT
            id,
            mesa_numero,
            estado,
            estado_despacho,
            metodo_pago,
            pago_efectivo,
            pago_tarjeta,
            pago_transferencia,
            total,
            fecha_pago,
            turno_id
          FROM pedidos
          WHERE id=?
          LIMIT 1
          `,
          [pedido.id]
        );

      return {
        operation:
          publicOperation(
            updatedOperation
          ),

        pedido:
          updatedPedido,

        already_finalized:
          false
      };
    }
  );
}



/* ============================================================
 * RECOVERY DE OPERACIONES ACTIVAS
 *
 * Se ejecuta al arrancar el backend.
 *
 * REGLAS:
 * - NO crea orders.
 * - NO genera nuevas idempotency keys.
 * - NO reintenta POST /v1/orders.
 * - Sólo consulta operaciones que YA tienen mp_order_id.
 * - Una operación incierta sin mp_order_id permanece bloqueada.
 * - processed/accredited puede finalizarse exactly-once.
 * - Un fallo de red NO se interpreta como pago fallido.
 * ============================================================ */

async function recoverActiveOperations(
  options = {}
) {
  const {
    finalizeConfirmed = true,
    dryRun = false
  } = options;

  const systemUser = {
    id: 0,
    nombre:
      'Sistema · Recovery Mercado Pago',
    rol: 'admin'
  };

  const [rows] =
    await db.query(
      `
      SELECT *
      FROM mercadopago_operaciones
      WHERE pedido_activo IS NOT NULL
      ORDER BY id ASC
      `
    );

  const summary = {
    found:
      rows.length,

    queried: 0,
    creation_retried: 0,
    confirmed: 0,
    finalized: 0,
    pending: 0,
    uncertain: 0,
    manual_review: 0,
    errors: 0,

    operations: []
  };

  for (const row of rows) {
    const item = {
      id:
        row.id,

      pedido_id:
        row.pedido_id,

      before:
        row.estado_local,

      mp_order_id:
        row.mp_order_id || null,

      action:
        null,

      after:
        row.estado_local,

      error:
        null
    };

    /*
     * Sin order_id:
     *
     * - creando / incierta:
     *   recovery puede reconstruir LA MISMA creación.
     *
     * - confirmando sin mp_order_id:
     *   es una inconsistencia y requiere revisión manual.
     *
     * - cualquier otro estado:
     *   permanece bloqueado para revisión.
     */
    if (
      !row.mp_order_id &&
      !UNCERTAIN_CREATE_RETRYABLE_LOCAL.has(
        row.estado_local
      )
    ) {
      item.action =
        'blocked_without_mp_order_id';

      summary.manual_review++;

      summary.operations.push(
        item
      );

      continue;
    }

    /*
     * dryRun se usa únicamente en pruebas estructurales.
     * No consulta Mercado Pago.
     */
    if (dryRun) {
      item.action =
        row.mp_order_id
          ? 'would_reconcile'
          : 'would_retry_same_idempotency';

      summary.operations.push(
        item
      );

      continue;
    }

    try {
      if (row.mp_order_id) {
        summary.queried++;
      } else {
        summary.creation_retried++;
      }

      const result =
        await reconcile(
          row.id,
          systemUser
        );

      const updated =
        result.operation;

      item.after =
        updated?.estado_local ||
        row.estado_local;

      if (!result.refreshed) {
        if (result.manual_review) {
          item.action =
            'manual_review';

          summary.manual_review++;
        } else if (
          result.retry_attempted
        ) {
          item.action =
            'creation_still_uncertain';

          summary.uncertain++;
        } else {
          item.action =
            'reconcile_unavailable';

          summary.errors++;
        }

        item.after =
          result.operation
            ?.estado_local ||
          row.estado_local;

        item.error =
          result.warning ||
          null;

        summary.operations.push(
          item
        );

        continue;
      }

      switch (
        updated.estado_local
      ) {
        case 'confirmada':
          summary.confirmed++;

          /*
           * Si se pidió sólo reconciliar,
           * dejamos confirmada y bloqueada.
           */
          if (!finalizeConfirmed) {
            item.action =
              'confirmed_not_finalized';

            summary.operations.push(
              item
            );

            continue;
          }

          /*
           * finalize() vuelve a bloquear
           * operación + pedido y es idempotente.
           */
          try {
            const finalized =
              await finalize(
                updated.id,
                systemUser
              );

            item.after =
              finalized.operation
                ?.estado_local ||
              updated.estado_local;

            item.action =
              finalized.already_finalized
                ? 'already_finalized'
                : 'finalized';

            summary.finalized++;

          } catch (err) {
            /*
             * MUY IMPORTANTE:
             *
             * Mercado Pago ya confirmó el pago.
             * Si la liquidación local falla,
             * NO liberamos el bloqueo ni cambiamos
             * la operación a fallida.
             */
            item.action =
              'confirmed_requires_review';

            item.error =
              String(
                err.message || err
              ).slice(0, 500);

            summary.manual_review++;

            await transaction(
              async (conn) => {
                await ops.audit(
                  conn,
                  systemUser,
                  'mercadopago.recovery_finalize_error',
                  updated.id,
                  {
                    pedido_id:
                      updated.pedido_id,

                    mp_order_id:
                      updated.mp_order_id,

                    error:
                      item.error
                  }
                );
              }
            );
          }

          break;

        case 'pendiente':
        case 'en_terminal':
          item.action =
            'still_pending';

          summary.pending++;
          break;

        case 'requiere_accion':
          item.action =
            'manual_review';

          summary.manual_review++;
          break;

        case 'incierta':
          item.action =
            'uncertain';

          summary.uncertain++;
          break;

        case 'fallida':
        case 'cancelada':
        case 'expirada':
        case 'reembolsada':
          /*
           * saveMpState() ya convirtió estas
           * operaciones en finales y liberó
           * pedido_activo.
           */
          item.action =
            'terminal_state';

          break;

        case 'finalizada':
          item.action =
            'already_finalized';

          summary.finalized++;
          break;

        default:
          item.action =
            'manual_review';

          summary.manual_review++;
          break;
      }

    } catch (err) {
      /*
       * Error inesperado del recovery.
       * Nunca inventamos un estado financiero.
       */
      item.action =
        'recovery_error';

      item.error =
        String(
          err.message || err
        ).slice(0, 500);

      summary.errors++;

      try {
        await transaction(
          async (conn) => {
            await ops.audit(
              conn,
              systemUser,
              'mercadopago.recovery_error',
              row.id,
              {
                pedido_id:
                  row.pedido_id,

                mp_order_id:
                  row.mp_order_id,

                error:
                  item.error
              }
            );
          }
        );
      } catch {}
    }

    summary.operations.push(
      item
    );
  }

  return summary;
}


/* ============================================================
 * RESUMEN DE RECOVERY PARA LOG
 * ============================================================ */

function recoveryLog(summary) {
  return [
    `encontradas=${summary.found}`,
    `consultadas=${summary.queried}`,
    `reintentos_creacion=${summary.creation_retried}`,
    `confirmadas=${summary.confirmed}`,
    `finalizadas=${summary.finalized}`,
    `pendientes=${summary.pending}`,
    `inciertas=${summary.uncertain}`,
    `revision=${summary.manual_review}`,
    `errores=${summary.errors}`
  ].join(' ');
}


module.exports = {
  recoverActiveOperations,
  recoveryLog,
  finalize,
  validateConfirmedPayment,
  create,
  reconcile,
  getOperation,
  activeForOrder,
  history,
  publicOperation,
  classifyMpOrder,
  safeMpSnapshot,
  ACTIVE_LOCAL,
  FINAL_LOCAL
};
