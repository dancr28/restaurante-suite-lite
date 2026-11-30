const db =
  require('../config/db');

const kds =
  require('./kds.service');

const alerts =
  require('./wearable-alert.service');

let busy = false;
let eventBusy = false;


/* =========================================================
 * ENTREGA RESTAURANT SUITE -> KDS
 * ========================================================= */

function retrySeconds(attempts) {
  return Math.min(
    300,
    Math.max(
      5,
      5 *
        Math.pow(
          2,
          Math.max(
            0,
            attempts - 1,
          ),
        ),
    ),
  );
}


async function claimJob() {
  const conn =
    await db.getConnection();

  try {
    await conn.beginTransaction();

    const [[job]] =
      await conn.query(
        `
        SELECT *
        FROM kds_delivery_jobs
        WHERE
          status IN ('queued','failed')
          AND next_attempt<=NOW()
        ORDER BY id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
        `,
      );

    if (!job) {
      await conn.commit();
      return null;
    }

    await conn.query(
      `
      UPDATE kds_delivery_jobs
      SET
        status='sending',
        attempts=attempts+1
      WHERE id=?
      `,
      [job.id],
    );

    await conn.commit();

    return {
      ...job,
      attempts:
        Number(job.attempts) + 1,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}


async function markRetry(
  job,
  message,
) {
  const seconds =
    retrySeconds(
      job.attempts,
    );

  await db.query(
    `
    UPDATE kds_delivery_jobs
    SET
      status='failed',
      last_error=?,
      next_attempt=
        DATE_ADD(
          NOW(),
          INTERVAL ? SECOND
        )
    WHERE id=?
    `,
    [
      String(message).slice(
        0,
        500,
      ),
      seconds,
      job.id,
    ],
  );
}


async function markBlocked(
  job,
  message,
  result = null,
) {
  await db.query(
    `
    UPDATE kds_delivery_jobs
    SET
      status='blocked',
      result=?,
      last_error=?
    WHERE id=?
    `,
    [
      result,
      String(message).slice(
        0,
        500,
      ),
      job.id,
    ],
  );
}


async function markSuccess(
  job,
  result,
) {
  const terminalStatuses =
    new Set([
      'accepted',
      'updated',
      'filtered',
      'duplicate',
      'stale',
    ]);

  if (!terminalStatuses.has(result)) {
    throw new Error(
      `Resultado KDS desconocido: ${result}`,
    );
  }

  await db.query(
    `
    UPDATE kds_delivery_jobs
    SET
      status=?,
      result=?,
      sent_at=NOW(),
      last_error=NULL
    WHERE id=?
    `,
    [
      result === 'accepted' ||
      result === 'updated'
        ? 'sent'
        : result,
      result,
      job.id,
    ],
  );

  await db.query(
    `
    UPDATE kds_screens
    SET
      last_send_at=NOW(),
      last_error=NULL
    WHERE id=?
    `,
    [job.screen_id],
  );
}


async function processJob(job) {
  const screen =
    await kds.getScreen(
      job.screen_id,
    );

  if (
    !screen ||
    !screen.enabled
  ) {
    await markBlocked(
      job,
      'Pantalla KDS deshabilitada o inexistente',
    );

    return;
  }

  let response;

  try {
    response =
      await kds.requestKds(
        screen,
        '/v1/orders',
        {
          method: 'POST',
          body: job.payload,
          timeoutMs: 10000,
        },
      );
  } catch (err) {
    await markRetry(
      job,
      err.name ===
      'AbortError'
        ? 'Tiempo de espera agotado'
        : err.message,
    );

    return;
  }

  if (response.status === 401) {
    await markBlocked(
      job,
      'Clave de vinculación incorrecta',
    );

    return;
  }

  /*
   * KDS_RELIABILITY_R1B
   * Reintentos ante errores HTTP temporales.
   */
  if (
    [408, 429, 500, 502, 503, 504]
      .includes(response.status)
  ) {
    await markRetry(
      job,
      `KDS HTTP ${response.status}: reintento automatico`,
    );
    return;
  }

  if (!response.ok) {
    const detail =
      response.json?.error ||
      response.json?.message ||
      `HTTP ${response.status}`;

    await markBlocked(
      job,
      detail,
    );

    return;
  }

  const result =
    response.json?.result;

  try {
    await markSuccess(
      job,
      result,
    );
  } catch (err) {
    await markBlocked(
      job,
      err.message,
      result || null,
    );
  }
}


async function tick() {
  if (busy) {
    return;
  }

  busy = true;

  try {
    const job =
      await claimJob();

    if (!job) {
      return;
    }

    await processJob(job);
  } finally {
    busy = false;
  }
}


/* =========================================================
 * EVENTOS KDS -> RESTAURANT SUITE
 * ========================================================= */

function text(value, max = 128) {
  return String(value ?? '')
    .trim()
    .slice(0, max);
}


function pedidoIdFrom(event) {
  /*
   * 1. Preferir pedido_id explícito enviado por Android.
   */
  const direct =
    Number(
      event.pedido_id ||
      event.pedidoId ||
      0
    );

  if (
    Number.isInteger(direct) &&
    direct > 0
  ) {
    return direct;
  }

  /*
   * 2. Resolver desde order_id.
   *
   * Soporta:
   *
   * restaurante-lab-pedido-469
   * restaurante-lab-pedido-469-extra-r3
   * pedido-469
   * 469
   */
  const orderId =
    text(
      event.order_id ||
      event.orderId,
      128,
    );

  if (!orderId)
    return null;

  const pedidoMatch =
    orderId.match(
      /(?:^|-)pedido-(\d+)(?:-|$)/i,
    );

  if (pedidoMatch) {
    const parsed =
      Number(pedidoMatch[1]);

    if (
      Number.isInteger(parsed) &&
      parsed > 0
    ) {
      return parsed;
    }
  }

  const numericMatch =
    orderId.match(
      /^(\d+)$/,
    );

  if (numericMatch) {
    const parsed =
      Number(numericMatch[1]);

    if (
      Number.isInteger(parsed) &&
      parsed > 0
    ) {
      return parsed;
    }
  }

  return null;
}


async function processIncomingEvent(
  screen,
  event,
) {
  const eventId =
    text(
      event.event_id ||
      event.eventId ||
      event.messageId,
      128,
    );

  const type =
    text(
      event.event_type ||
      event.type,
      40,
    );

  const orderId =
    text(
      event.order_id ||
      event.orderId,
      128,
    );

  const revision =
    Number(
      event.revision || 1,
    );

  const sequence =
    Number(
      event.sequence_number ||
      event.sequence ||
      Date.now(),
    );

  const pedidoId =
    pedidoIdFrom(event);

  if (
    !eventId ||
    !type ||
    !pedidoId
  ) {
    console.error(
      '[kds events] evento inválido',
      {
        screen:
          screen.nombre,
        eventId,
        type,
        orderId,
        pedidoId,
      },
    );

    return false;
  }


  const [duplicates] =
    await db.query(
      `
      SELECT resolution
      FROM kds_processed_events
      WHERE
        screen_id=?
        AND event_id=?
      LIMIT 1
      `,
      [
        screen.id,
        eventId,
      ],
    );


  if (duplicates.length) {
    console.log(
      '[kds events] duplicado ya procesado',
      screen.nombre,
      type,
      eventId,
    );

    return true;
  }


  let resolution =
    'recorded';

  const lineId =
    text(
      event.kds_line_id ||
      event.line_id ||
      event.item_id ||
      event.itemId,
      128,
    );


  if (
    (
      type === 'item.ready' ||
      type === 'item.dispatched'
    ) &&
    lineId
  ) {
    await db.query(
      `
      INSERT INTO kds_item_station_state(
        screen_id,
        pedido_id,
        kds_line_id,
        revision,
        ready,
        dispatched
      )
      VALUES (?, ?, ?, ?, ?, ?)

      ON DUPLICATE KEY UPDATE
        revision =
          GREATEST(
            revision,
            VALUES(revision)
          ),

        ready =
          ready OR VALUES(ready),

        dispatched =
          dispatched OR
          VALUES(dispatched)
      `,
      [
        screen.id,
        pedidoId,
        lineId,
        Number.isFinite(revision)
          ? Math.round(revision)
          : 1,
        1,
        type === 'item.dispatched'
          ? 1
          : 0,
      ],
    );

    resolution =
      type === 'item.dispatched'
        ? 'item_dispatched'
        : 'item_ready';
  }


  let call = null;


  if (
    [
      'order.dispatched',
      'order.dispatch',
      'dispatch',
      'kds.dispatch',
    ].includes(type)
  ) {
    console.log(
      '[kds events] DESPACHO recibido',
      {
        screen:
          screen.nombre,
        pedidoId,
        orderId,
        eventId,
      },
    );

    call =
      await alerts.triggerForOrder(
        pedidoId,
        {
          event_type:
            'kds_dispatch',
        },
      );

    resolution =
      call.ok
        ? call.created
          ? 'wearable_alert_created'
          : 'wearable_alert_existing'
        : `wearable_${call.reason}`;

    console.log(
      '[kds events] resultado avisador',
      {
        pedidoId,
        resolution,
        wearable:
          call,
      },
    );
  }


  try {
    await db.query(
      `
      INSERT INTO kds_processed_events(
        screen_id,
        event_id,
        sequence_number,
        event_type,
        order_id,
        revision,
        resolution,
        payload
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        screen.id,
        eventId,
        Number.isFinite(sequence)
          ? Math.round(sequence)
          : Date.now(),
        type,
        orderId ||
          String(pedidoId),
        Number.isFinite(revision)
          ? Math.round(revision)
          : 1,
        resolution,
        JSON.stringify(event),
      ],
    );
  } catch (err) {
    if (
      err.code ===
      'ER_DUP_ENTRY'
    ) {
      return true;
    }

    throw err;
  }


  console.log(
    '[kds events] procesado',
    {
      screen:
        screen.nombre,
      type,
      eventId,
      orderId,
      resolution,
    },
  );


  return true;
}


async function pollScreenEvents(
  screen,
) {
  let response;

  try {
    response =
      await kds.requestKds(
        screen,
        '/v1/events',
        {
          timeoutMs: 4000,
        },
      );
  } catch (err) {
    await db.query(
      `
      UPDATE kds_screens
      SET last_error=?
      WHERE id=?
      `,
      [
        (
          'Eventos KDS: ' +
          (
            err.name ===
            'AbortError'
              ? 'timeout'
              : err.message
          )
        ).slice(0, 500),

        screen.id,
      ],
    );

    return;
  }


  if (
    response.status ===
    401
  ) {
    await db.query(
      `
      UPDATE kds_screens
      SET
        last_error=
          'Clave incorrecta al consultar eventos KDS'
      WHERE id=?
      `,
      [screen.id],
    );

    console.error(
      '[kds events]',
      screen.nombre,
      'rechazó la clave',
    );

    return;
  }


  if (!response.ok) {
    console.error(
      '[kds events]',
      screen.nombre,
      'GET /v1/events HTTP',
      response.status,
    );

    return;
  }


  const events =
    Array.isArray(
      response.json?.events,
    )
      ? response.json.events
      : [];


  if (!events.length) {
    await db.query(
      `
      UPDATE kds_screens
      SET
        last_pending_events=0
      WHERE id=?
      `,
      [screen.id],
    );

    return;
  }


  console.log(
    `[kds events] ${screen.nombre}: ${events.length} evento(s) recibidos`,
  );


  const ackIds = [];


  for (const event of events) {
    try {
      const ok =
        await processIncomingEvent(
          screen,
          event,
        );

      if (ok) {
        const id =
          text(
            event.event_id ||
            event.eventId ||
            event.messageId,
            128,
          );

        if (id) {
          ackIds.push(id);
        }
      }
    } catch (err) {
      console.error(
        '[kds events] error procesando',
        event?.eventId ||
        event?.event_id ||
        '?',
        err.message,
      );

      /*
       * No ACK:
       * el KDS conservará
       * este evento y se
       * reintentará después.
       */
      break;
    }
  }


  if (!ackIds.length) {
    return;
  }


  const ackBody =
    JSON.stringify({
      eventIds:
        ackIds,
    });


  let ackResponse;

  try {
    ackResponse =
      await kds.requestKds(
        screen,
        '/v1/events/ack',
        {
          method: 'POST',
          body: ackBody,
          timeoutMs: 4000,
        },
      );
  } catch (err) {
    console.error(
      '[kds events] ACK falló',
      screen.nombre,
      err.message,
    );

    return;
  }


  if (!ackResponse.ok) {
    console.error(
      '[kds events] ACK HTTP',
      ackResponse.status,
      screen.nombre,
    );

    return;
  }


  console.log(
    `[kds events] ${screen.nombre}: ACK ${ackIds.length} evento(s)`,
  );


  /*
   * Consultamos health después
   * del ACK para mostrar en la
   * web el número real restante.
   */
  try {
    const health =
      await kds.requestKds(
        screen,
        '/v1/health',
        {
          timeoutMs: 3000,
        },
      );

    if (health.ok) {
      await db.query(
        `
        UPDATE kds_screens
        SET
          verified_station_id=?,
          protocol_version=?,
          last_health_at=NOW(),
          last_health_ok=TRUE,
          last_pending_events=?,
          last_error=NULL
        WHERE id=?
        `,
        [
          health.json?.stationId ||
            screen.verified_station_id ||
            null,

          health.json?.protocolVersion ||
            screen.protocol_version ||
            null,

          health.json?.pendingEvents ??
            null,

          screen.id,
        ],
      );
    }
  } catch (err) {
    console.warn(
      '[kds events] health posterior al ACK:',
      err.message,
    );
  }
}


async function eventTick() {
  if (eventBusy) {
    return;
  }

  eventBusy = true;

  try {
    const [screens] =
      await db.query(
        `
        SELECT *
        FROM kds_screens
        WHERE enabled=TRUE
        ORDER BY nombre
        `,
      );


    for (const screen of screens) {
      await pollScreenEvents(
        screen,
      );
    }
  } finally {
    eventBusy = false;
  }
}


/* =========================================================
 * START / STOP
 * ========================================================= */

async function start() {
  await db.query(
    `
    UPDATE kds_delivery_jobs
    SET
      status='queued',
      last_error=
        'Reintentando tras reinicio del servidor'
    WHERE status='sending'
    `,
  );


  console.log(
    '[kds worker] envío de comandas activo',
  );

  console.log(
    '[kds events] recepción bidireccional activa',
  );


  /*
   * Ejecutar inmediatamente al
   * arrancar. No esperar al primer
   * intervalo.
   */
  tick().catch(
    (err) =>
      console.error(
        '[kds worker]',
        err.message,
      ),
  );

  eventTick().catch(
    (err) =>
      console.error(
        '[kds events]',
        err.message,
      ),
  );


  const deliveryTimer =
    setInterval(
      () =>
        tick().catch(
          (err) =>
            console.error(
              '[kds worker]',
              err.message,
            ),
        ),
      1000,
    );


  const eventTimer =
    setInterval(
      () =>
        eventTick().catch(
          (err) =>
            console.error(
              '[kds events]',
              err.message,
            ),
        ),
      1500,
    );


  deliveryTimer.unref();
  eventTimer.unref();


  return () => {
    clearInterval(
      deliveryTimer,
    );

    clearInterval(
      eventTimer,
    );
  };
}


module.exports = {
  tick,
  eventTick,
  start,
};
