/**
 * Autorización previa de los mails que van al equipo.
 *
 * Regla: NINGÚN mail llega a todo el equipo sin que el admin lo autorice.
 *
 *   1. Cuando hay algo para avisarle al equipo, el scraper NO lo manda: guarda el
 *      mail en Firestore (colección `emailPendientes`) y le envía SÓLO al admin
 *      una vista previa con un botón "Autorizo a mandar este mail a todos".
 *   2. El botón abre /autorizar?id=<id> (autorizar.html). Al confirmar, la página
 *      pasa el documento de 'pendiente' a 'aprobado' (lo único que las reglas de
 *      Firestore le permiten hacer a un cliente, y sólo conociendo el id).
 *   3. El workflow "Enviar mails autorizados" (`--enviar-autorizados`) toma los
 *      aprobados y recién ahí los envía al equipo, siempre entre las 8 y las 21
 *      ART. Lo autorizado fuera de horario sale en la primera corrida de las 8.
 *
 * El id del documento es un secreto aleatorio (192 bits) que sólo viaja en el
 * mail de vista previa: por eso NUNCA se imprime en los logs (el repo es público
 * y los logs de Actions también).
 *
 * Este módulo no tiene direcciones de mail ni credenciales: recibe la base
 * (`db`) y la función que envía (`enviar`) por parámetro, así se puede testear
 * con una base en memoria (ver test-autorizacion.js).
 */

const crypto = require('crypto');

const COLECCION = 'emailPendientes';
const URL_AUTORIZAR = 'https://comparador-precio-glp-1-arg.vercel.app/autorizar';
// Un pendiente que nadie autorizó en este plazo vence y ya no se puede enviar.
const DIAS_VIGENCIA = 7;
// Mientras un pendiente tenga menos de estas horas, la corrida se queda
// esperando la autorización para enviarlo a los segundos de que toquen el botón.
// Pasado ese plazo, se revisa sólo al inicio de cada corrida (8, 12, 16 y 20 h).
const HORAS_ESPERA_ACTIVA = 24;
// Ventana de envío al equipo, en hora de Argentina: [8, 21).
const HORA_DESDE = 8;
const HORA_HASTA = 21;
// Un 'enviando' que quedó colgado (se cortó la corrida a mitad del envío) pasa
// a 'error' para que el admin decida si reintenta. No se reintenta solo: puede
// que el mail haya salido y no queremos duplicados.
const MINUTOS_ENVIO_COLGADO = 15;

const ESTADOS_ABIERTOS = ['pendiente', 'aprobado', 'enviando', 'error'];

function horaART(fecha = new Date()) {
  return parseInt(
    new Intl.DateTimeFormat('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: 'numeric', hour12: false }).format(fecha),
    10
  ) % 24;
}

function enHorario(fecha = new Date()) {
  const h = horaART(fecha);
  return h >= HORA_DESDE && h < HORA_HASTA;
}

function nuevoId() {
  return crypto.randomBytes(24).toString('hex');
}

function linkAutorizar(id) {
  return `${URL_AUTORIZAR}?id=${id}`;
}

// Firestore devuelve Timestamp; los tests usan Date. Normaliza a milisegundos.
function aMillis(v) {
  if (v instanceof Date) return v.getTime();
  if (v && typeof v.toMillis === 'function') return v.toMillis();
  return Number(v) || 0;
}

// Los mensajes de error del servidor de mail pueden traer direcciones. El error
// queda en el documento (legible con el link) y en los logs (públicos): se tapan.
function sinDirecciones(texto) {
  return String(texto).replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[dirección]');
}

function textoDestinatarios(n, soloAdmin) {
  if (soloAdmin) return 'solo a vos (es una prueba: no le llega al equipo)';
  return `a las ${n} casillas del equipo`;
}

// Cartel que va ARRIBA de la vista previa que recibe el admin.
function avisoVistaPreviaHtml() {
  return `<div style="max-width:640px;margin:0 auto 16px;font-family:system-ui,'Segoe UI',Arial,sans-serif;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:9px 12px;font-size:13px;color:#92400e">`
    + `<b>Vista previa.</b> Este mail todavía no se envió al equipo: solo lo recibiste vos. El botón para autorizarlo está al final.</div>`;
}

// Bloque con el botón, que va AL FINAL de la vista previa.
function bloqueAutorizacionHtml(link, { destinatarios, soloAdmin = false } = {}) {
  return `<div style="max-width:640px;margin:26px auto 0;font-family:system-ui,'Segoe UI',Arial,sans-serif;border:2px solid #f59e0b;background:#fffbeb;border-radius:12px;padding:18px 16px;text-align:center;box-sizing:border-box">`
    + `<p style="margin:0 0 6px;font-size:16px;font-weight:700;color:#92400e">Este mail todavía NO se envió al equipo</p>`
    + `<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#92400e">Revisalo y, si está bien, autorizá el envío ${textoDestinatarios(destinatarios, soloAdmin)}.</p>`
    + `<a href="${link}" style="display:inline-block;background:#1e40af;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;padding:14px 22px;border-radius:10px">Autorizo a mandar este mail a todos</a>`
    + `<p style="margin:16px 0 0;font-size:12px;line-height:1.5;color:#a16207">Se abre una página para confirmar el envío. Si no lo autorizás, no le llega a nadie. El link vence en ${DIAS_VIGENCIA} días.</p>`
    + `<p style="margin:8px 0 0;font-size:11px;line-height:1.4;color:#a16207;word-break:break-all">Si el botón no funciona, copiá este link en el navegador:<br>${link}</p>`
    + `</div>`;
}

// Si no se pudo guardar el pendiente no hay botón: el mail queda sólo en el admin.
function bloqueSinAutorizacionHtml(motivo) {
  return `<div style="max-width:640px;margin:26px auto 0;font-family:system-ui,'Segoe UI',Arial,sans-serif;border:2px solid #f59e0b;background:#fffbeb;border-radius:12px;padding:16px;font-size:13px;line-height:1.5;color:#92400e;box-sizing:border-box">`
    + `<b>Este mail NO se envió al equipo</b> y no se pudo generar el botón para autorizarlo (${motivo}). Solo lo recibiste vos.</div>`;
}

// Advertencias del scraper: son operativas, las ve sólo el admin.
function advertenciasAdminHtml(warnings) {
  if (!warnings || warnings.length === 0) return '';
  let html = `<div style="max-width:640px;margin:22px auto 0;font-family:system-ui,'Segoe UI',Arial,sans-serif;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;box-sizing:border-box">`
    + `<p style="margin:0 0 6px;font-size:14px;font-weight:700;color:#b45309">⚠ Advertencias del scraper</p>`
    + `<p style="margin:0 0 8px;font-size:12px;color:#64748b">Solo para vos: esta parte no se envía al equipo.</p>`;
  for (const w of warnings) html += `<p style="color:#b45309;margin:4px 0;font-size:13px">${w}</p>`;
  return html + `</div>`;
}

/**
 * Guarda un mail pendiente de autorización y devuelve su id (secreto).
 * `html` y `asunto` son EXACTAMENTE lo que va a recibir el equipo.
 */
async function crearPendiente(db, { tipo, asunto, html, resumen = '', destinatarios, soloAdmin = false, ahora = new Date() }) {
  const id = nuevoId();
  await db.collection(COLECCION).doc(id).set({
    tipo,
    asunto,
    html,
    resumen,
    destinatarios,
    soloAdmin: !!soloAdmin,
    estado: 'pendiente',
    creadoEn: ahora,
    venceEn: new Date(ahora.getTime() + DIAS_VIGENCIA * 24 * 60 * 60 * 1000),
  });
  return id;
}

/**
 * Una pasada sobre los mails abiertos:
 *   - 'pendiente' vencido            → 'vencido' (ya no se puede autorizar).
 *   - 'aprobado' y estamos en horario → se envía ('enviando' → 'enviado' | 'error').
 *   - 'aprobado' fuera de horario     → se deja para la corrida de las 8.
 *   - 'enviando' colgado              → 'error' (el admin decide si reintenta).
 *
 * El paso aprobado → enviando se hace en una transacción: si dos corridas ven el
 * mismo mail aprobado, sólo una lo toma (nunca sale dos veces).
 *
 * Devuelve contadores; `esperando` dice cuántos mails siguen a la espera de que
 * el admin toque el botón (pendientes recientes o errores reintentables).
 */
async function procesarPendientes(db, { enviar, ahora = new Date(), log = () => {} }) {
  const r = { enviados: 0, errores: 0, vencidos: 0, esperando: 0, aprobadosFueraDeHorario: 0 };
  const snap = await db.collection(COLECCION).where('estado', 'in', ESTADOS_ABIERTOS).get();
  const esperaActivaMs = HORAS_ESPERA_ACTIVA * 60 * 60 * 1000;

  for (const doc of snap.docs) {
    const d = doc.data();
    const reciente = ahora.getTime() - aMillis(d.creadoEn) < esperaActivaMs;

    if (d.estado === 'pendiente') {
      if (ahora.getTime() > aMillis(d.venceEn)) {
        const vencio = await db.runTransaction(async (tx) => {
          const s = await tx.get(doc.ref);
          if (!s.exists || s.data().estado !== 'pendiente') return false;
          tx.update(doc.ref, { estado: 'vencido', vencidoEn: ahora });
          return true;
        });
        if (vencio) { r.vencidos++; log(`  ⌛ Venció sin autorizar: "${d.asunto}"`); }
      } else if (reciente) {
        r.esperando++;
      }
      continue;
    }

    if (d.estado === 'error') {
      if (reciente) r.esperando++;
      continue;
    }

    if (d.estado === 'enviando') {
      const colgado = ahora.getTime() - aMillis(d.enviandoDesde) > MINUTOS_ENVIO_COLGADO * 60 * 1000;
      if (colgado) {
        await doc.ref.update({
          estado: 'error',
          error: 'El envío se interrumpió. Puede que el mail haya salido: fijate si te llegó la copia antes de reintentar.',
        });
        r.errores++;
        log(`  ✗ Envío interrumpido: "${d.asunto}"`);
      }
      continue;
    }

    // estado === 'aprobado'
    if (!enHorario(ahora)) {
      r.aprobadosFueraDeHorario++;
      continue;
    }
    const tomado = await db.runTransaction(async (tx) => {
      const s = await tx.get(doc.ref);
      if (!s.exists || s.data().estado !== 'aprobado') return false;
      tx.update(doc.ref, { estado: 'enviando', enviandoDesde: ahora });
      return true;
    });
    if (!tomado) continue;
    try {
      await enviar({ id: doc.id, ...d });
      await doc.ref.update({ estado: 'enviado', enviadoEn: new Date() });
      r.enviados++;
      log(`  ✉ Enviado ${d.soloAdmin ? 'solo al admin (prueba)' : `al equipo (${d.destinatarios} destinatarios)`}: "${d.asunto}"`);
    } catch (err) {
      const motivo = sinDirecciones((err && err.message) || err).slice(0, 300);
      await doc.ref.update({ estado: 'error', error: motivo });
      r.errores++;
      log(`  ✗ Error enviando "${d.asunto}": ${motivo}`);
    }
  }
  return r;
}

/**
 * Procesa los pendientes y, si hay alguno reciente esperando la autorización,
 * se queda revisando cada `intervaloMs` para enviarlo apenas lo autoricen.
 * Corta cuando no queda nada que esperar, cuando termina el horario de envío
 * (lo aprobado de noche sale en la corrida de las 8) o al llegar a `maxMs`.
 */
async function esperarYEnviar(db, {
  enviar,
  reloj = () => new Date(),
  dormir = (ms) => new Promise((res) => setTimeout(res, ms)),
  maxMs = 250 * 60 * 1000,
  intervaloMs = 10 * 1000,
  log = () => {},
} = {}) {
  const inicio = reloj().getTime();
  const total = { enviados: 0, errores: 0, vencidos: 0, pasadas: 0, motivo: '' };
  let avisoEspera = false;
  for (;;) {
    const ahora = reloj();
    const r = await procesarPendientes(db, { enviar, ahora, log });
    total.enviados += r.enviados;
    total.errores += r.errores;
    total.vencidos += r.vencidos;
    total.pasadas++;

    if (r.esperando === 0) {
      total.motivo = r.aprobadosFueraDeHorario > 0
        ? `fuera de horario: ${r.aprobadosFueraDeHorario} autorizado(s) quedan para las ${HORA_DESDE} h`
        : 'no hay mails esperando autorización';
      break;
    }
    if (!enHorario(ahora)) {
      total.motivo = 'fuera del horario de envío';
      break;
    }
    if (ahora.getTime() - inicio + intervaloMs > maxMs) {
      total.motivo = 'tiempo máximo de la corrida (sigue la próxima)';
      break;
    }
    if (!avisoEspera) {
      log(`  ⏳ ${r.esperando} mail(s) esperando autorización: reviso cada ${Math.round(intervaloMs / 1000)} s`);
      avisoEspera = true;
    }
    await dormir(intervaloMs);
  }
  return total;
}

module.exports = {
  COLECCION, URL_AUTORIZAR, DIAS_VIGENCIA, HORAS_ESPERA_ACTIVA, HORA_DESDE, HORA_HASTA,
  horaART, enHorario, nuevoId, linkAutorizar, aMillis, sinDirecciones,
  avisoVistaPreviaHtml, bloqueAutorizacionHtml, bloqueSinAutorizacionHtml, advertenciasAdminHtml,
  crearPendiente, procesarPendientes, esperarYEnviar,
};
