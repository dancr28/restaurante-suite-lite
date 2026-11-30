'use strict';

const API = 'https://api.mercadopago.com';

function accessToken() {
  const token = String(
    process.env.MP_ACCESS_TOKEN || ''
  ).trim();

  if (!token) {
    const err = new Error(
      'Mercado Pago no está configurado: falta MP_ACCESS_TOKEN'
    );

    err.status = 503;
    throw err;
  }

  return token;
}

function isTest() {
  return String(
    process.env.MP_ENV || 'test'
  ).toLowerCase() !== 'production';
}

/* MP_POINT_ERROR_DETAILS_V1
 *
 * Extrae un mensaje útil sin perder la respuesta original.
 */
function mpResponseErrorMessage(data, status) {
  const firstError =
    Array.isArray(data?.errors) &&
    data.errors.length
      ? data.errors[0]
      : null;

  const details =
    firstError?.details;

  let detailText = null;

  if (typeof details === 'string') {
    detailText = details;
  } else if (Array.isArray(details)) {
    detailText = details
      .map((item) => {
        if (typeof item === 'string')
          return item;

        if (item?.message)
          return String(item.message);

        if (item?.detail)
          return String(item.detail);

        try {
          return JSON.stringify(item);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .join(' · ');
  } else if (
    details &&
    typeof details === 'object'
  ) {
    try {
      detailText =
        JSON.stringify(details);
    } catch {
      detailText = null;
    }
  }

  const primary =
    data?.message ||
    firstError?.message ||
    data?.error ||
    firstError?.code ||
    null;

  if (
    primary &&
    detailText &&
    !String(primary).includes(detailText)
  ) {
    return `${primary}: ${detailText}`;
  }

  return String(
    detailText ||
    primary ||
    `Mercado Pago respondió HTTP ${status}`
  );
}

async function request(path, options = {}) {
  const controller = new AbortController();

  const timeout = Math.max(
    1000,
    Number(process.env.MP_TIMEOUT_MS || 10000)
  );

  const timer = setTimeout(
    () => controller.abort(),
    timeout
  );

  try {
    const response = await fetch(
      API + path,
      {
        method: options.method || 'GET',

        headers: {
          Authorization:
            'Bearer ' + accessToken(),

          'Content-Type':
            'application/json',

          ...(options.idempotencyKey
            ? {
                'X-Idempotency-Key':
                  options.idempotencyKey
              }
            : {}),

          ...(options.headers || {})
        },

        body:
          options.body === undefined
            ? undefined
            : JSON.stringify(options.body),

        signal: controller.signal
      }
    );

    const text = await response.text();

    let data = null;

    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!response.ok) {
      const err = new Error(
          mpResponseErrorMessage(
            data,
            response.status
          )
        );

      err.status = 502;
      err.mpStatus = response.status;
      err.mpResponse = data;

      throw err;
    }

    return {
      status: response.status,
      data
    };

  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error(
        'Mercado Pago no respondió dentro del tiempo esperado'
      );

      timeoutErr.status = 504;
      throw timeoutErr;
    }

    throw err;

  } finally {
    clearTimeout(timer);
  }
}

async function listTerminals() {
  const response = await request(
    '/terminals/v1/list?limit=50&offset=0'
  );

  return response.data;
}

async function createPointOrder({
  amount,
  terminalId,
  externalReference,
  idempotencyKey,
  description = 'Restaurant Suite'
}) {
  const numericAmount = Number(amount);

  if (
    !Number.isFinite(numericAmount) ||
    numericAmount <= 0
  ) {
    throw Object.assign(
      new Error('Monto inválido'),
      { status: 400 }
    );
  }

  if (!terminalId) {
    throw Object.assign(
      new Error('terminalId es obligatorio'),
      { status: 400 }
    );
  }

  if (!externalReference) {
    throw Object.assign(
      new Error(
        'externalReference es obligatorio'
      ),
      { status: 400 }
    );
  }

  if (!idempotencyKey) {
    throw Object.assign(
      new Error(
        'idempotencyKey es obligatorio'
      ),
      { status: 400 }
    );
  }

  const response = await request(
    '/v1/orders',
    {
      method: 'POST',

      idempotencyKey,

      body: {
        type: 'point',

        external_reference:
          externalReference,

        expiration_time: 'PT15M',

        transactions: {
          payments: [
            {
              amount:
                numericAmount.toFixed(2)
            }
          ]
        },

        config: {
          point: {
            terminal_id: terminalId,
            print_on_terminal: 'no_ticket'
          }
        },

        description
      }
    }
  );

  return response.data;
}

async function getOrder(orderId) {
  if (!orderId) {
    throw Object.assign(
      new Error('orderId es obligatorio'),
      { status: 400 }
    );
  }

  const response = await request(
    '/v1/orders/' +
      encodeURIComponent(orderId)
  );

  return response.data;
}

async function simulateOrder(
  orderId,
  status,
  extra = {}
) {
  if (!isTest()) {
    throw Object.assign(
      new Error(
        'La simulación solo está permitida en MP_ENV=test'
      ),
      { status: 403 }
    );
  }

  const allowed = new Set([
    'processed',
    'failed',
    'canceled',
    'expired',
    'action_required',
    'refunded'
  ]);

  if (!allowed.has(status)) {
    throw Object.assign(
      new Error(
        'Estado de simulación no permitido'
      ),
      { status: 400 }
    );
  }

  return request(
    '/v1/orders/' +
      encodeURIComponent(orderId) +
      '/events',
    {
      method: 'POST',
      body: {
        status,
        ...extra
      }
    }
  );
}


/* ============================================================
 * MP_POINT_CUSTOM_PRINT_V1
 *
 * Impresión personalizada en Point Smart.
 *
 * IMPORTANTE:
 * - No decide qué terminal imprimir.
 * - No genera idempotencias.
 * - No reintenta por sí sola.
 * - El llamador debe proporcionar referencias persistentes.
 * ============================================================ */

async function createPointPrintAction({
  terminalId,
  externalReference,
  idempotencyKey,
  content
}) {
  terminalId = String(terminalId || '').trim();
  externalReference = String(externalReference || '').trim();
  idempotencyKey = String(idempotencyKey || '').trim();
  content = String(content || '');

  if (!terminalId) {
    throw Object.assign(
      new Error('terminalId es obligatorio para imprimir en Point'),
      { status: 400 }
    );
  }

  if (
    !externalReference ||
    externalReference.length > 64 ||
    !/^[A-Za-z0-9_-]+$/.test(externalReference)
  ) {
    throw Object.assign(
      new Error('externalReference de impresión Point inválido'),
      { status: 400 }
    );
  }

  if (!idempotencyKey) {
    throw Object.assign(
      new Error('idempotencyKey es obligatorio para imprimir en Point'),
      { status: 400 }
    );
  }

  if (content.length < 100 || content.length > 4096) {
    throw Object.assign(
      new Error(
        'La impresión Point debe contener entre 100 y 4096 caracteres'
      ),
      { status: 400 }
    );
  }

  const response = await request(
    '/terminals/v1/actions',
    {
      method: 'POST',
      idempotencyKey,
      body: {
        type: 'print',

        external_reference:
          externalReference,

        config: {
          point: {
            terminal_id: terminalId,
            subtype: 'custom'
          }
        },

        content
      }
    }
  );

  return response.data;
}


/* ============================================================
 * MP_POINT_IMAGE_PRINT_V1
 *
 * Impresión de imagen PNG en Point Smart.
 *
 * content debe ser Base64 puro, sin data:image/... prefix.
 * La idempotencia y external_reference pertenecen al llamador.
 * ============================================================ */

async function createPointImagePrintAction({
  terminalId,
  externalReference,
  idempotencyKey,
  content
}) {
  terminalId =
    String(terminalId || '').trim();

  externalReference =
    String(externalReference || '').trim();

  idempotencyKey =
    String(idempotencyKey || '').trim();

  content =
    String(content || '').trim();

  if (!terminalId) {
    throw Object.assign(
      new Error(
        'terminalId es obligatorio para imprimir imagen en Point'
      ),
      { status: 400 }
    );
  }

  if (
    !externalReference ||
    externalReference.length > 64 ||
    !/^[A-Za-z0-9_-]+$/.test(
      externalReference
    )
  ) {
    throw Object.assign(
      new Error(
        'externalReference de impresión Point inválido'
      ),
      { status: 400 }
    );
  }

  if (!idempotencyKey) {
    throw Object.assign(
      new Error(
        'idempotencyKey es obligatorio para imprimir imagen en Point'
      ),
      { status: 400 }
    );
  }

  if (!content) {
    throw Object.assign(
      new Error(
        'La imagen Point está vacía'
      ),
      { status: 400 }
    );
  }

  if (
    !/^[A-Za-z0-9+/]+={0,2}$/.test(content) ||
    content.length % 4 !== 0
  ) {
    throw Object.assign(
      new Error(
        'La imagen Point no contiene Base64 válido'
      ),
      { status: 400 }
    );
  }

  let image;

  try {
    image = Buffer.from(
      content,
      'base64'
    );
  } catch {
    throw Object.assign(
      new Error(
        'No se pudo decodificar imagen Point'
      ),
      { status: 400 }
    );
  }

  const pngSignature =
    image
      .subarray(0, 8)
      .toString('hex');

  if (
    pngSignature !==
    '89504e470d0a1a0a'
  ) {
    throw Object.assign(
      new Error(
        'La imagen Point debe ser PNG'
      ),
      { status: 400 }
    );
  }

  const response =
    await request(
      '/terminals/v1/actions',
      {
        method: 'POST',

        idempotencyKey,

        body: {
          type: 'print',

          external_reference:
            externalReference,

          config: {
            point: {
              terminal_id:
                terminalId,

              subtype:
                'image'
            }
          },

          content
        }
      }
    );

  return response.data;
}



/* ============================================================
 * MP_POINT_GET_PRINT_ACTION_V1
 *
 * Consulta una acción ya creada.
 *
 * NO crea acciones.
 * NO imprime.
 * NO reintenta.
 * ============================================================ */

async function getPointAction(
  actionId
) {
  actionId =
    String(
      actionId || ''
    ).trim();

  if (
    !actionId ||
    actionId.length > 160 ||
    !/^[A-Za-z0-9_-]+$/.test(
      actionId
    )
  ) {
    throw Object.assign(
      new Error(
        'actionId de Point inválido'
      ),
      { status: 400 }
    );
  }

  const response =
    await request(
      '/terminals/v1/actions/'
      + encodeURIComponent(
          actionId
        )
    );

  return response.data;
}


module.exports = {
  request,
  createPointPrintAction,
  createPointImagePrintAction,
  getPointAction,
  listTerminals,
  createPointOrder,
  getOrder,
  simulateOrder,
  isTest
};
