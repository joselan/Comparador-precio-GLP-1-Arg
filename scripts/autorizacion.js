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
 *      ART. Lo autorizado fuera de horario sale a las 8.
 *
 * El envío NO depende de los horarios programados de GitHub (que suelen correr
 * con horas de atraso): mientras haya un mail reciente esperando la autorización
 * o uno autorizado esperando las 8, la corrida se queda viva revisando, y al
 * llegar a su tiempo máximo encadena la siguiente (ver el workflow).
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
// Pasado ese plazo ya no se lo espera: si lo autorizan más tarde, sale en la
// próxima corrida programada (cada pocas horas).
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
function avisoVistaPreviaHtml({ soloAdmin = false } = {}) {
  const texto = soloAdmin
    ? 'Es un mail de prueba y todavía no se envió. El botón para autorizarlo está al final.'
    : 'Este mail todavía no se envió al equipo: solo lo recibiste vos. El botón para autorizarlo está al final.';
  return `<div style="max-width:640px;margin:0 auto 16px;font-family:system-ui,'Segoe UI',Arial,sans-serif;background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:9px 12px;font-size:13px;color:#92400e">`
    + `<b>Vista previa.</b> ${texto}</div>`;
}

// Bloque con el botón, que va AL FINAL de la vista previa.
function bloqueAutorizacionHtml(link, { destinatarios, soloAdmin = false } = {}) {
  const titulo = soloAdmin ? 'Este mail de prueba todavía NO se envió' : 'Este mail todavía NO se envió al equipo';
  const boton = soloAdmin ? 'Autorizo a mandar esta prueba (solo a mí)' : 'Autorizo a mandar este mail a todos';
  return `<div style="max-width:640px;margin:26px auto 0;font-family:system-ui,'Segoe UI',Arial,sans-serif;border:2px solid #f59e0b;background:#fffbeb;border-radius:12px;padding:18px 16px;text-align:center;box-sizing:border-box">`
    + `<p style="margin:0 0 6px;font-size:16px;font-weight:700;color:#92400e">${titulo}</p>`
    + `<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:#92400e">Revisalo y, si está bien, autorizá el envío ${textoDestinatarios(destinatarios, soloAdmin)}.</p>`
    + `<a href="${link}" style="display:inline-block;background:#1e40af;color:#ffffff;text-decoration:none;font-weight:700;font-size:16px;padding:14px 22px;border-radius:10px">${boton}</a>`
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
 * Devuelve contadores. Los que indican que todavía queda trabajo:
 *   - `esperando`: mails a la espera de que el admin toque el botón (pendientes
 *     recientes o errores reintentables);
 *   - `aprobadosFueraDeHorario`: autorizados que esperan las 8;
 *   - `enCurso`: envíos que otra corrida tiene tomados en este momento.
 */
async function procesarPendientes(db, { enviar, ahora = new Date(), log = () => {} }) {
  const r = { enviados: 0, errores: 0, vencidos: 0, esperando: 0, aprobadosFueraDeHorario: 0, enCurso: 0 };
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
      } else {
        r.enCurso++;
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
 * Procesa los pendientes y se queda revisando mientras quede trabajo: un mail
 * reciente esperando la autorización (para enviarlo a los segundos de que
 * toquen el botón) o uno ya autorizado esperando las 8 (para que salga a las 8
 * en punto, sin depender de un horario programado).
 *
 * Termina cuando no queda nada abierto. Si llega a `maxMs` con trabajo
 * pendiente devuelve `continuar: true`: el workflow encadena otra corrida.
 */
async function esperarYEnviar(db, {
  enviar,
  reloj = () => new Date(),
  dormir = (ms) => new Promise((res) => setTimeout(res, ms)),
  maxMs = 300 * 60 * 1000,
  intervaloMs = 10 * 1000,
  // Fuera de horario no se puede enviar nada: alcanza con revisar cada minuto.
  intervaloFueraDeHorarioMs = 60 * 1000,
  maxFallosSeguidos = 10,
  log = () => {},
} = {}) {
  const inicio = reloj().getTime();
  const total = { enviados: 0, errores: 0, vencidos: 0, pasadas: 0, continuar: false, motivo: '' };
  let ultimoAviso = '';
  let fallosSeguidos = 0;
  for (;;) {
    const ahora = reloj();
    let r;
    try {
      r = await procesarPendientes(db, { enviar, ahora, log });
      fallosSeguidos = 0;
    } catch (err) {
      // Un corte pasajero de Firestore no tiene que cortar la espera: se
      // reintenta en la próxima pasada. Si insiste, se corta con error.
      fallosSeguidos++;
      log(`  ⚠ No se pudieron revisar los pendientes (${fallosSeguidos}/${maxFallosSeguidos}): ${sinDirecciones((err && err.message) || err)}`);
      if (fallosSeguidos >= maxFallosSeguidos) throw err;
      if (reloj().getTime() - inicio + intervaloFueraDeHorarioMs > maxMs) {
        total.continuar = true;
        total.motivo = 'tiempo máximo de la corrida: sigue la próxima';
        break;
      }
      await dormir(intervaloFueraDeHorarioMs);
      continue;
    }
    total.enviados += r.enviados;
    total.errores += r.errores;
    total.vencidos += r.vencidos;
    total.pasadas++;

    if (r.esperando + r.aprobadosFueraDeHorario + r.enCurso === 0) {
      total.motivo = 'no queda nada por enviar ni esperando autorización';
      break;
    }
    const pausa = enHorario(ahora) ? intervaloMs : intervaloFueraDeHorarioMs;
    if (ahora.getTime() - inicio + pausa > maxMs) {
      total.continuar = true;
      total.motivo = 'tiempo máximo de la corrida: sigue la próxima';
      break;
    }
    const aviso = `esperando autorización: ${r.esperando} · autorizados esperando las ${HORA_DESDE} h: ${r.aprobadosFueraDeHorario}`;
    if (aviso !== ultimoAviso) {
      log(`  ⏳ ${aviso} (reviso cada ${Math.round(pausa / 1000)} s)`);
      ultimoAviso = aviso;
    }
    await dormir(pausa);
  }
  return total;
}

module.exports = {
  COLECCION, URL_AUTORIZAR, DIAS_VIGENCIA, HORAS_ESPERA_ACTIVA, HORA_DESDE, HORA_HASTA,
  horaART, enHorario, nuevoId, linkAutorizar, aMillis, sinDirecciones,
  avisoVistaPreviaHtml, bloqueAutorizacionHtml, bloqueSinAutorizacionHtml, advertenciasAdminHtml,
  crearPendiente, procesarPendientes, esperarYEnviar,
};
