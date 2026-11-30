const db = require('../config/db'),
  config = require('../config/env'),
  settings = require('./settings.service'),
  { randomUUID } = require('node:crypto');

function normalizeRecipient(value) {
  const raw = String(value || '').trim();

  if (
    /^\d+@g\.us$/.test(raw) ||
    /^\d+@c\.us$/.test(raw)
  ) {
    return raw;
  }

  const number = raw.replace(/\D/g, '');

  if (/^\d{8,15}$/.test(number)) {
    return number;
  }

  throw Error('Destinatario inválido');
}

async function enqueue(
  conn,
  recipient,
  message,
  key = randomUUID()
) {
  if (!recipient) {
    return { skipped: true };
  }

  const target = normalizeRecipient(recipient);

  await conn.query(
    `INSERT IGNORE INTO notification_jobs
       (event_key,recipient,message)
     VALUES(?,?,?)`,
    [key, target, message]
  );

  return { queued: true };
}

async function enviarNotificacionWhatsApp(
  message,
  recipient
) {
  try {
    return await enqueue(
      db,
      recipient || config.whatsapp.recipient,
      message
    );
  } catch (err) {
    console.error('[WhatsApp]', err.message);
    return { success: false };
  }
}

let lastSupportSweep = 0;

function mexicoNow() {
  const p =
    new Intl.DateTimeFormat(
      'en-CA',
      {
        timeZone: 'America/Mexico_City',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }
    )
      .formatToParts(new Date())
      .reduce((o, x) => {
        if (x.type !== 'literal') {
          o[x.type] = x.value;
        }
        return o;
      }, {});

  return {
    date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`
  };
}

async function resetAvailabilityIfNeeded() {
  const cfg =
    await settings.get()
      .catch(() => null);

  if (!cfg) return;

  const bot =
    cfg.whatsapp ||
    cfg.bot ||
    {};

  const opens =
    String(bot.opens || '09:00').slice(0, 5);

  const now = mexicoNow();

  if (now.time < opens) return;

  const [[state]] =
    await db.query(
      `SELECT state_value
         FROM bot_runtime_state
        WHERE state_key='availability_reset_date'`
    );

  if (state?.state_value === now.date) {
    return;
  }

  await db.query(
    'DELETE FROM bot_temp_availability'
  );

  await db.query(
    `INSERT INTO bot_runtime_state
       (state_key,state_value)
     VALUES('availability_reset_date',?)
     ON DUPLICATE KEY UPDATE
       state_value=VALUES(state_value)`,
    [now.date]
  );

  console.log(
    '[WhatsApp disponibilidad]',
    'reset diario',
    now.date
  );
}

async function sendQuestionReminders() {
  const [rows] =
    await db.query(
      `SELECT
         id,
         telefono,
         pregunta,
         admin_group_peer,
         reminder_count
       FROM bot_questions
       WHERE estado='pendiente'
         AND admin_group_peer IS NOT NULL
         AND admin_group_peer <> ''
         AND created_at <= DATE_SUB(NOW(),INTERVAL 2 MINUTE)
         AND created_at > DATE_SUB(NOW(),INTERVAL 15 MINUTE)
         AND (
           last_reminder_at IS NULL
           OR last_reminder_at <= DATE_SUB(NOW(),INTERVAL 1 MINUTE)
         )
       ORDER BY created_at ASC
       LIMIT 20`
    );

  for (const q of rows) {
    const attempt =
      Number(q.reminder_count || 0) + 1;

    await enqueue(
      db,
      q.admin_group_peer,
      `⏰ Recordatorio · Consulta #${q.id}\n` +
        `Cliente ${q.telefono}\n` +
        `${q.pregunta}\n\n` +
        `Sigue pendiente de respuesta.`,
      `bot-question-reminder:${q.id}:${attempt}`
    );

    await db.query(
      `UPDATE bot_questions
          SET last_reminder_at=NOW(),
              reminder_count=?
        WHERE id=?
          AND estado='pendiente'`,
      [attempt, q.id]
    );
  }
}

async function supportSweep() {
  if (
    Date.now() - lastSupportSweep <
    15000
  ) {
    return;
  }

  lastSupportSweep = Date.now();

  await resetAvailabilityIfNeeded();
  await sendQuestionReminders();
}

let busy = false;

async function tick() {
  if (
    busy ||
    config.botToken.length < 32
  ) {
    return;
  }

  busy = true;

  try {
    await supportSweep()
      .catch(err =>
        console.error(
          '[WhatsApp support sweep]',
          err.message
        )
      );

    const [[job]] =
      await db.query(
        `SELECT *
           FROM notification_jobs
          WHERE status='queued'
            AND next_attempt<=NOW()
          ORDER BY id
          LIMIT 1`
      );

    if (!job) return;

    try {
      const res =
        await fetch(
          new URL('/send-alert', config.botUrl),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-bot-token': config.botToken
            },
            body: JSON.stringify({
              number: job.recipient,
              message: job.message,
              event_id: job.event_key
            }),
            signal:
              AbortSignal.timeout(5000)
          }
        );

      if (!res.ok) {
        throw Error('HTTP ' + res.status);
      }

      await db.query(
        `UPDATE notification_jobs
            SET status='sent'
          WHERE id=?`,
        [job.id]
      );

    } catch (err) {
      await db.query(
        `UPDATE notification_jobs
            SET attempts=attempts+1,
                status=?,
                next_attempt=DATE_ADD(NOW(),INTERVAL 30 SECOND),
                last_error=?
          WHERE id=?`,
        [
          job.attempts >= 4
            ? 'failed'
            : 'queued',
          err.message,
          job.id
        ]
      );
    }

  } finally {
    busy = false;
  }
}

function start() {
  const timer =
    setInterval(
      () =>
        tick().catch(err =>
          console.error(
            '[notification worker]',
            err.message
          )
        ),
      2000
    );

  timer.unref();

  return () => clearInterval(timer);
}

async function syncMenu() {}

module.exports = {
  enviarNotificacionWhatsApp,
  syncMenu,
  enqueue,
  start,
  tick
};
