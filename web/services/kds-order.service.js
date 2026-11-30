const { randomUUID } = require('node:crypto');
const preparation = require('./kds-preparation.service');

function splitModifiers(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function detectVariant(itemName, productName) {
  const item = String(itemName || '');
  const product = String(productName || '');

  if (!product || item === product) {
    return [];
  }

  if (
    item.startsWith(product + ' (') &&
    item.endsWith(')')
  ) {
    const variant = item.slice(
      product.length + 2,
      -1,
    );

    return variant ? [variant] : [];
  }

  return [];
}

function mapOrderType(tipo) {
  if (tipo === 'delivery') {
    return 'DELIVERY';
  }

  if (tipo === 'para_llevar') {
    return 'TAKEAWAY';
  }

  return 'DINE_IN';
}

function getNamespace() {
  return String(
    process.env.KDS_ORDER_NAMESPACE ||
      'restaurante-lab',
  )
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .slice(0, 40);
}

async function loadOrder(conn, pedidoId) {
  const [[order]] = await conn.query(
    `
    SELECT *
    FROM pedidos
    WHERE id=?
    LIMIT 1
    `,
    [pedidoId],
  );

  if (!order) {
    throw new Error(
      'Pedido no encontrado para KDS',
    );
  }

  const [items] = await conn.query(
    `
    SELECT
      pi.*,
      p.nombre AS producto_nombre,
      p.categoria_id,
        c.nombre AS categoria_nombre,

      COALESCE(
        ppg.group_id,
        pgc.group_id,
        'unassigned'
      ) AS preparation_group

    FROM pedido_items pi

    LEFT JOIN productos p
      ON p.id = pi.producto_id

      LEFT JOIN categorias c
        ON c.id = p.categoria_id

    LEFT JOIN product_preparation_groups ppg
      ON ppg.producto_id = pi.producto_id

    LEFT JOIN preparation_group_categories pgc
      ON pgc.categoria_id = p.categoria_id

    WHERE pi.pedido_id=?

    ORDER BY pi.id
    `,
    [pedidoId],
  );

  return {
    order,
    items,
  };
}

function buildPayload(order, items, options = {}) {
  const revision = Number(order.version);

  const extraLineIds = new Set(
    Array.isArray(options.extraLineIds)
      ? options.extraLineIds.map(String)
      : [],
  );

  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error(
      'Revisión KDS inválida',
    );
  }

  const namespace = getNamespace();

  /*
   * IMPORTANTE:
   *
   * El pedido base conserva un ID estable.
   *
   * Pero un ADICIONAL ya despachado debe volver a aparecer
   * como una nueva tarjeta operativa en el KDS.
   *
   * Si reutilizamos exactamente el mismo order.id, algunas
   * versiones del KDS lo conservan en historial y la nueva
   * revisión no vuelve a la lista activa.
   *
   * Por eso los adicionales tienen identidad KDS por revisión,
   * mientras pedido_id en Restaurant Suite sigue siendo el mismo.
   */
  const orderId =
    options.extra === true
      ? `${namespace}-pedido-${order.id}-extra-r${revision}`
      : `${namespace}-pedido-${order.id}`;

  const messageId =
    options.messageId ||
    `pedido-${order.id}-r${revision}-${randomUUID()}`;

  /*
   * Para una comanda ADICIONAL el pedido completo sigue
   * existiendo en MariaDB, pero el KDS debe recibir únicamente
   * las líneas recién agregadas.
   *
   * extraLineIds viene de orders.service.js y contiene los
   * kds_line_id pertenecientes a diff.added.
   */
  const payloadSourceItems =
    options.preFiltered === true
      ? items
      : (
          options.extra === true &&
          extraLineIds.size > 0
            ? items.filter(
                (item) =>
                  extraLineIds.has(
                    String(
                      item.kds_line_id || ''
                    )
                  )
              )
            : items
        );

  const payloadItems = options.empty
    ? []
    : payloadSourceItems.map((item) => {
        const quantity = Number(item.cantidad);

        if (
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          quantity > 999
        ) {
          throw new Error(
            `KDS no admite cantidad decimal en "${item.nombre}"`,
          );
        }

        const lineId =
          item.kds_line_id ||
          `legacy-${item.id}`;

        return {
          id: String(lineId),
          extra:
            options.extra === true &&
            options.preFiltered === true
              ? true
              : extraLineIds.has(
                  String(lineId)
                ),
          productId: String(
            item.producto_id,
          ),
          groupId: String(
            item.preparation_group ||
              'unassigned',
          ),
          course:
            Number(item.numero_plato) > 0
              ? `Plato ${Number(
                  item.numero_plato,
                )}`
              : 'Principal',
          quantity,
          name: String(
            item.nombre ||
              item.producto_nombre ||
              'Producto',
          ).slice(0, 240),
          variants: detectVariant(
            item.nombre,
            item.producto_nombre,
          ),
          modifiers: splitModifiers(
            item.modificadores,
          ).slice(0, 30),
          notes: String(
            item.notas || '',
          ).slice(0, 2000),
        };
      });

  return {
    protocolVersion: 1,
    messageId,
    type: 'order.upsert',
    order: {
      id: orderId,
      ticket: String(
        order.numero_turno ||
          order.id,
      ).slice(0, 32),
      revision,
      extra: options.extra === true,
      type: mapOrderType(
        order.tipo_servicio,
      ),
      table: String(
        order.mesa_numero || '',
      ).slice(0, 32),
      person: String(
        order.cliente_nombre ||
          order.mesero ||
          '',
      ).slice(0, 80),
      items: payloadItems,
    },
  };
}

async function enqueueOrder(
  conn,
  pedidoId,
  options = {},
) {
  const {
    order,
    items,
  } = await loadOrder(
    conn,
    pedidoId,
  );

  const messageId =
    `pedido-${pedidoId}-r${order.version}-${randomUUID()}`;

  const payloadObject = buildPayload(
    order,
    items,
    {
      ...options,
      messageId,
    },
  );

  /*
   * MUY IMPORTANTE:
   * serializamos UNA vez y guardamos
   * exactamente esos bytes.
   */
  const payload = JSON.stringify(
    payloadObject,
  );

  /*
   * Pantallas KDS con soporte multigrupo.
   *
   * Si no existen filas en kds_screen_groups,
   * preparation_group_id queda como fallback.
   */
  const [screens] = await conn.query(
    `
    SELECT
      ks.id,
      ks.preparation_group_id,

      GROUP_CONCAT(
        ksg.group_id
        ORDER BY ksg.group_id
        SEPARATOR ','
      ) AS group_ids

    FROM kds_screens ks

    LEFT JOIN kds_screen_groups ksg
      ON ksg.screen_id = ks.id

    WHERE ks.enabled=TRUE

    GROUP BY
      ks.id,
      ks.preparation_group_id
    `,
  );

  /*
   * Reglas activas.
   * Menor prioridad numérica gana.
   */
  const [rules] = await conn.query(
    `
    SELECT *
    FROM kds_preparation_rules
    WHERE activo=TRUE
    ORDER BY
      prioridad ASC,
      id ASC
    `,
  );

  /*
   * MUY IMPORTANTE:
   *
   * Primero extraemos el delta del adicional.
   * Después ejecutamos agrupación/transformación.
   */
  const sourceItems =
    preparation.filterExtraItems(
      items,
      options,
    );

  for (const screen of screens) {

    const screenGroups =
      preparation.normalizeScreenGroups(
        screen,
      );

    const screenItems =
      preparation.prepareItemsForScreen(
        sourceItems,
        screenGroups,
        rules,
      );

    /*
     * Pantalla configurada pero sin trabajo:
     * no crear tarjeta vacía.
     */
    if (
      screenGroups.length > 0 &&
      screenItems.length === 0
    ) {
      continue;
    }

    const screenPayloadObject = buildPayload(
      order,
      screenItems,
      {
        ...options,
        preFiltered: true,

        messageId:
          `${messageId}-${screen.id}`,
      },
    );

    const screenPayload =
      JSON.stringify(screenPayloadObject);

    await conn.query(
      `
      INSERT INTO kds_delivery_jobs(
        screen_id,
        pedido_id,
        order_id,
        revision,
        message_id,
        payload,
        status,
        next_attempt
      )
      VALUES(
        ?,?,?,?,?,?,
        'queued',
        NOW()
      )
      `,
      [
        screen.id,
        pedidoId,
        screenPayloadObject.order.id,
        screenPayloadObject.order.revision,
        screenPayloadObject.messageId,
        screenPayload,
      ],
    );
  }

  return {
    messageId:
      payloadObject.messageId,
    screens: screens.length,
    payload: payloadObject,
  };
}

module.exports = {
  loadOrder,
  buildPayload,
  enqueueOrder,
};