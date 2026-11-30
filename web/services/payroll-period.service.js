"use strict";

/*
 * PAYROLL_PERIOD_ENGINE_N1
 *
 * Motor central de periodos de pago.
 *
 * diario:
 *   un pago por cada día efectivamente trabajado.
 *
 * semanal:
 *   periodo de 7 días que termina en el día de pago configurado.
 *
 * fin_semana:
 *   sábado + domingo, pagadero el domingo.
 *
 * Este servicio será reutilizado posteriormente por:
 * - préstamos
 * - consumos
 * - deducciones
 * - recibos
 */

const FREQUENCIES = new Set([
  "diario",
  "semanal",
  "fin_semana",
]);

function parseISO(value) {
  const raw = String(value || "");

  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error("Fecha inválida.");
  }

  const [y, m, d] = raw.split("-").map(Number);

  const date = new Date(Date.UTC(y, m - 1, d));

  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== m - 1 ||
    date.getUTCDate() !== d
  ) {
    throw new Error("Fecha inválida.");
  }

  return date;
}

function iso(date) {
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

function addDays(date, days) {
  const out = new Date(date.getTime());
  out.setUTCDate(out.getUTCDate() + Number(days || 0));
  return out;
}

function normalizeFrequency(value) {
  const freq = String(value || "semanal").trim().toLowerCase();

  if (!FREQUENCIES.has(freq)) {
    return "semanal";
  }

  return freq;
}

function normalizePayDay(value) {
  const day = Number(value);

  if (!Number.isInteger(day) || day < 0 || day > 6) {
    return 0;
  }

  return day;
}

function periodFor(referenceISO, frequency, payDay = 0) {
  const ref = parseISO(referenceISO);
  const freq = normalizeFrequency(frequency);

  if (freq === "diario") {
    const fecha = iso(ref);

    return {
      frecuencia: "diario",
      fecha_inicio: fecha,
      fecha_fin: fecha,
      fecha_pago: fecha,
      vence_hoy: true,
    };
  }

  if (freq === "fin_semana") {
    const dow = ref.getUTCDay();

    let saturday;

    if (dow === 6) {
      saturday = ref;
    } else if (dow === 0) {
      saturday = addDays(ref, -1);
    } else {
      saturday = addDays(ref, 6 - dow);
    }

    const sunday = addDays(saturday, 1);

    return {
      frecuencia: "fin_semana",
      fecha_inicio: iso(saturday),
      fecha_fin: iso(sunday),
      fecha_pago: iso(sunday),
      vence_hoy: dow === 0,
    };
  }

  const targetDay = normalizePayDay(payDay);
  const currentDay = ref.getUTCDay();

  const daysUntilPayment =
    (targetDay - currentDay + 7) % 7;

  const paymentDate =
    addDays(ref, daysUntilPayment);

  const start =
    addDays(paymentDate, -6);

  return {
    frecuencia: "semanal",
    fecha_inicio: iso(start),
    fecha_fin: iso(paymentDate),
    fecha_pago: iso(paymentDate),
    vence_hoy: daysUntilPayment === 0,
  };
}

function todayMexico() {
  const parts = new Intl.DateTimeFormat(
    "en-CA",
    {
      timeZone: "America/Mexico_City",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }
  ).formatToParts(new Date());

  const byType =
    Object.fromEntries(
      parts.map((x) => [x.type, x.value])
    );

  return [
    byType.year,
    byType.month,
    byType.day,
  ].join("-");
}

module.exports = {
  FREQUENCIES,
  parseISO,
  iso,
  addDays,
  normalizeFrequency,
  normalizePayDay,
  periodFor,
  todayMexico,
};
