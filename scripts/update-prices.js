/**
 * GLP-1 Price Updater
 * Scrapes www.alfabeta.net and updates Firebase Firestore with current PVP prices.
 * - Checks manualMode flag in Firebase; if true, skips all updates
 * - Saves price history snapshots to Firestore when prices change
 * - Sends email notification when prices change (nodemailer + Gmail App Password).
 *   El aviso al equipo NO sale directo: al admin le llega una vista previa con un
 *   botón para autorizarlo y recién ahí se envía (ver autorizacion.js).
 * Runs via GitHub Actions at 8AM, 12PM, 4PM, 8PM Argentina time (Mon–Fri).
 *
 * Controles de calidad del scraping:
 * - Cada dosis se identifica por su valor numérico exacto de mg (evita que
 *   "2,5 mg" matchee la dosis de 5 mg, como pasaba con las regex sueltas).
 * - Filas que matchean más de una dosis se descartan y generan advertencia.
 * - Cambios de precio > WARN_CHANGE (40%) se aplican pero se marcan para revisar.
 * - Cambios de precio > BLOCK_CHANGE (80%) se bloquean y requieren revisión manual.
 * - Dos dosis distintas que quedan con el mismo PVP generan advertencia.
 * - Si un producto no devuelve ningún precio se avisa por email; si NINGUNO
 *   devuelve precios, el job termina con error (falla visible en GitHub Actions).
 * - Modo simulación: `node update-prices.js --dry-run` scrapea y muestra qué
 *   haría sin escribir en Firebase ni enviar emails (lee la BD por REST público).
 */

// Las dependencias pesadas (puppeteer, cheerio, nodemailer, firebase-admin) se
// cargan de forma perezosa dentro de las funciones que las usan. Así el módulo
// se puede importar sin instalar nada (los tests de las funciones puras corren
// con Node pelado).

const DRY_RUN = process.argv.includes('--dry-run');
// `node update-prices.js --test-email` sólo manda un correo de prueba y sale (no
// scrapea ni toca los precios). Sirve para verificar que los avisos llegan bien
// y para probar el botón de autorización.
const TEST_EMAIL = process.argv.includes('--test-email');
// Por defecto la prueba recorre todo el circuito de autorización pero el envío
// final va SÓLO al admin. Con `--al-equipo`, al autorizarla le llega al equipo.
const TEST_AL_EQUIPO = process.argv.includes('--al-equipo');
// `node update-prices.js --enviar-autorizados` no scrapea: envía al equipo los
// mails que el admin ya autorizó (ver autorizacion.js) y sale.
const ENVIAR_AUTORIZADOS = process.argv.includes('--enviar-autorizados');

// --- Firebase Init (lazy; se omite en dry-run) ---
let admin = null;
let db = null;
function initFirebase() {
  admin = require('firebase-admin');
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  db = admin.firestore();
}

const FIREBASE_PROJECT_ID = 'comparador-precios-glp-1-arg';
const CHROME_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/google-chrome-stable';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;
// Cuenta que ENVÍA los emails (la del App Password de Gmail).
const ADMIN_EMAIL = 'joselanglois@gmail.com';
// Nombre visible del remitente en los mails de alerta de precios.
const EMAIL_FROM_NAME = 'Comparador precios GLP-1/GIP Argentina';
// Destinatarios de las alertas. En el "Para" visible va sólo el admin; el equipo
// va en copia oculta (CCO/BCC) para que no se vean las direcciones entre sí ni
// haya "responder a todos". NINGÚN mail le llega al equipo sin que el admin lo
// autorice antes desde la vista previa (ver autorizacion.js). La lista de difusión de Adium
// (Lista_EquipoEspecialDiabetes@) rechaza remitentes externos —mandamos desde
// Gmail— así que se usan las casillas individuales del equipo. Se pueden
// sobrescribir con ALERT_TO / ALERT_BCC (listas separadas por coma).
const ALERT_TO = (process.env.ALERT_TO || 'joselanglois@gmail.com')
  .split(',').map((s) => s.trim()).filter(Boolean);
const ALERT_BCC = (process.env.ALERT_BCC || [
  'mlusso', 'pbarrios', 'gtusman', 'fmaldonado', 'mdelgado', 'ccubasso', 'vacastillo',
  'asantos', 'pahumada', 'pgonzalez', 'ethomas', 'rdefeo', 'sferreyra', 'mgarrido',
  'mponferrada', 'vmoyano', 'jlanglois', 'nmancuso', 'vrois', 'sgutierrez', 'elix',
  'lcano', 'aaudisio', 'lrolon', 'sserpa', 'vkondratiuk', 'amignani', 'jpizarro',
].map((u) => `${u}@adium.com.ar`).join(', '))
  .split(',').map((s) => s.trim()).filter(Boolean);

// Umbrales de control de cambios de precio (fracción sobre el precio anterior)
const WARN_CHANGE = parseFloat(process.env.WARN_CHANGE || '0.40');
const BLOCK_CHANGE = parseFloat(process.env.BLOCK_CHANGE || '0.80');

// Resiliencia ante baches de alfabeta: timeout de navegación y reintentos por
// producto (un timeout puntual ya no tira abajo toda la corrida). Configurables.
const NAV_TIMEOUT = parseInt(process.env.NAV_TIMEOUT || '45000', 10);   // ms por navegación
const SCRAPE_RETRIES = parseInt(process.env.SCRAPE_RETRIES || '2', 10); // reintentos extra (3 intentos en total)

// --- Medication config ---
// Cada dosis declara los mg exactos que deben aparecer en la fila de alfabeta.
// `optional: true` = presentación anunciada pero quizás aún no publicada; su
// ausencia no genera advertencias.
const MEDICATIONS = {
  Mounjaro: {
    searchTerm: 'mounjaro',
    doses: [
      { dbName: '2.5mg (KwikPen x1)', mg: [2.5] },
      { dbName: '5mg (KwikPen x1)',   mg: [5] },
      { dbName: '7.5mg (KwikPen x1)', mg: [7.5], optional: true },
      { dbName: '10mg (KwikPen x1)',  mg: [10],  optional: true },
    ],
  },
  Ozempic: {
    searchTerm: 'ozempic',
    doses: [
      { dbName: '0.25mg / 0.5mg (1.5ml + 6 ag)', mg: [0.25, 0.5] },
      { dbName: '1mg (3ml + 4 ag)',               mg: [1] },
    ],
  },
  Wegovy: {
    searchTerm: 'wegovy',
    doses: [
      { dbName: '0.25mg (1.5ml + 4 ag)', mg: [0.25] },
      { dbName: '0.5mg (1.5ml + 4 ag)',  mg: [0.5] },
      { dbName: '1mg (3ml + 4 ag)',       mg: [1] },
      { dbName: '1.7mg (3ml + 4 ag)',     mg: [1.7] },
      { dbName: '2.4mg (3ml + 4 ag)',     mg: [2.4] },
    ],
  },
  Dutide: {
    // Desde el 28/12/2026 alfabeta separó Dutide en dos productos: "DUTIDE"
    // (sólo los comprimidos orales) y "DUTIDE INYECTABLE" (jeringas prellenadas
    // x4 y lapiceras importadas). El comparador usa las jeringas x4, así que
    // vamos a la página del inyectable (`slug`) y nos quedamos sólo con las
    // filas de jeringa (`rowFilter`): la lapicera de 1 mg tiene otro precio y,
    // si no se filtrara, pisaría el de la jeringa de 1 mg.
    searchTerm: 'dutide',
    slug: 'dutide-inyectable',
    rowFilter: /jer\.?\s*prell/i,
    doses: [
      { dbName: '0.25mg (x4)', mg: [0.25] },
      { dbName: '0.5mg (x4)',  mg: [0.5] },
      { dbName: '1mg (x4)',    mg: [1] },
    ],
  },
  Obetide: {
    searchTerm: 'obetide',
    doses: [
      { dbName: '0.25mg (x4)', mg: [0.25] },
      { dbName: '0.5mg (x4)',  mg: [0.5] },
      { dbName: '1mg (x4)',    mg: [1] },
      { dbName: '1.7mg (x4)',  mg: [1.7] },
      { dbName: '2.4mg (x4)',  mg: [2.4] },
    ],
  },
};

// --- Vigilancia de semaglutida ---
// En cada corrida se revisa en alfabeta la lista de TODOS los productos con
// semaglutida. Si aparece una marca o un laboratorio que el comparador no sigue,
// se avisa al admin (una sola vez por producto: los ya avisados quedan en
// Firestore, en config/semaglutida.vistos).
const SEMAGLUTIDA_URL = 'https://www.alfabeta.net/precio/srv?src=prs&mde=drg&idD=11525&patron=semaglutida';
const SEMAGLUTIDA_CONOCIDOS = [
  'DUTIDE|ELEA',
  'DUTIDE INYECTABLE|ELEA',
  'OBETIDE|ELEA',
  'OZEMPIC|NOVO NORDISK',
  'WEGOVY|NOVO NORDISK',
];

function textoPlano(html) {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&reg;|®/gi, '')
    .replace(/&([aeiou])acute;/gi, '$1')
    .replace(/&ntilde;/gi, 'n')
    .replace(/\s+/g, ' ')
    .trim();
}

// Lee la lista de resultados de la búsqueda por droga de alfabeta. Cada producto
// es un link "document.prN.submit()" y su laboratorio un link "document.labN.submit()"
// con el mismo N. Sin dependencias (regex) para que corra en los tests.
function parseDrugSearchHtml(html) {
  const productos = {};
  const labs = {};
  const re = /<a\b[^>]*document\.(pr|lab)(\d+)\.submit[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html || '')) !== null) {
    const nombre = textoPlano(m[3]);
    if (!nombre) continue;
    (m[1].toLowerCase() === 'pr' ? productos : labs)[m[2]] = nombre;
  }
  return Object.keys(productos).map(n => ({ producto: productos[n], lab: labs[n] || '' }));
}

function claveSemaglutida({ producto, lab }) {
  const norm = t => (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
  return `${norm(producto)}|${norm(lab)}`;
}

// Devuelve los productos encontrados que no son conocidos ni fueron avisados antes.
function nuevasSemaglutidas(encontrados, vistos = []) {
  const ya = new Set([...SEMAGLUTIDA_CONOCIDOS, ...vistos]);
  const salida = [];
  const enEsta = new Set();
  for (const e of encontrados) {
    const k = claveSemaglutida(e);
    if (ya.has(k) || enEsta.has(k)) continue;
    enEsta.add(k);
    salida.push({ ...e, clave: k });
  }
  return salida;
}

// --- Metadata canónica de cada producto ---
// Fuente de verdad de los campos que NO son precios (laboratorio, PSP, etc.).
// El scraper la aplica en cada corrida para mantener el documento de Firebase
// prolijo y alineado con la app (ej. Novo pasó de PSP escalonado a 30% fijo).
const PRODUCT_META = {
  Mounjaro: { lab: 'Adium',        psp: 'Con Voz',      hasPsp: true,  pspType: 'fixed', pspValue: 0.30, canSplit: true,  color: 'bg-blue-600' },
  Ozempic:  { lab: 'Novo Nordisk', psp: 'Novo a la Par', hasPsp: true, pspType: 'fixed', pspValue: 0.30, canSplit: true,  color: 'bg-teal-600' },
  Wegovy:   { lab: 'Novo Nordisk', psp: 'Novo a la Par', hasPsp: true, pspType: 'fixed', pspValue: 0.30, canSplit: true,  color: 'bg-teal-500' },
  Dutide:   { lab: 'Elea',         psp: 'PICC',         hasPsp: true,  pspType: 'elea', canSplit: false, color: 'bg-purple-600' },
  Obetide:  { lab: 'Elea',         psp: 'PICC',         hasPsp: true,  pspType: 'elea', canSplit: false, color: 'bg-purple-500' },
};

// --- Sync con la app "calc-precio-mounjaro-Argentina" (verificado en Actions) ---
// Esa app lee sus precios EN VIVO desde su propio proyecto Firebase; acá los
// upserteamos al final de cada corrida para que se actualice sola. Escritura
// del lado servidor con Admin SDK usando una credencial DEDICADA de ese
// proyecto (secret FIREBASE_SERVICE_ACCOUNT_MOUNJARO: clave del Admin SDK de
// Firebase, que ya trae permisos de Firestore). Si el secret no está
// configurado, el sync se omite sin afectar al comparador.
const MOUNJARO_CALC = {
  projectHint: 'calc-precio-mounjaro-arg',
  collection: 'precios_mounjaro',
  docId: 'actuales',
  historyCollection: 'precios_mounjaro_historial',
  alertsCollection: 'precios_mounjaro_alertas',
  // dosis del comparador → campo del doc destino (PVP en ARS, numérico)
  fieldByDose: {
    '2.5mg (KwikPen x1)': 'p25',
    '5mg (KwikPen x1)':   'p5',
    '7.5mg (KwikPen x1)': 'p75',
    '10mg (KwikPen x1)':  'p10',
  },
  doseByField: { p25: '2.5mg', p5: '5mg', p75: '7.5mg', p10: '10mg' },
};
// Umbral de salto brusco (fracción). Si un precio nuevo difiere del último
// guardado en más de esto, NO se pisa: queda una alerta para revisión manual.
const MOUNJARO_MAX_JUMP = parseFloat(process.env.MOUNJARO_MAX_JUMP || '0.20');

// {p25, p5, p75, p10} a partir de la BD del comparador (sólo dosis con PVP).
function buildMounjaroCalcFields(currentDb) {
  const out = {};
  const doses = (currentDb && currentDb.Mounjaro && currentDb.Mounjaro.doses) || [];
  for (const d of doses) {
    const field = MOUNJARO_CALC.fieldByDose[d.name];
    if (field && typeof d.pvp === 'number' && d.pvp > 0) out[field] = d.pvp;
  }
  return out;
}

// Decide qué campos escribir comparando contra los últimos guardados en la app
// destino. Un salto mayor a maxJump no se escribe y genera alerta.
function planMounjaroSync(newFields, prevFields, maxJump) {
  const toWrite = {};
  const alerts = [];
  let changed = false;
  for (const [field, value] of Object.entries(newFields)) {
    const prev = prevFields ? prevFields[field] : undefined;
    if (typeof prev === 'number' && prev > 0) {
      const variation = (value - prev) / prev;
      if (Math.abs(variation) > maxJump) {
        alerts.push({ campo: field, precio_anterior: prev, precio_nuevo: value, variacion_pct: Math.round(variation * 10000) / 100 });
        continue; // no pisar automáticamente
      }
      if (value !== prev) changed = true;
    } else {
      changed = true; // campo nuevo (sin valor previo)
    }
    toWrite[field] = value;
  }
  return { toWrite, alerts, changed };
}

async function syncMounjaroCalc(currentDb) {
  const warnings = [];
  if (!process.env.FIREBASE_SERVICE_ACCOUNT_MOUNJARO) {
    console.log('\n↷ Sync Mounjaro→calc omitido (falta el secret FIREBASE_SERVICE_ACCOUNT_MOUNJARO)');
    return warnings;
  }
  try {
    const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_MOUNJARO);
    // Diagnóstico sin exponer datos: sólo booleanos (los valores del secret los
    // enmascara GitHub igualmente). Si project_ok es false, la clave pegada es
    // de OTRO proyecto y por eso Firestore devuelve PERMISSION_DENIED.
    console.log(`  Sync credencial → type=service_account: ${sa.type === 'service_account'} · project_ok(${MOUNJARO_CALC.projectHint}): ${sa.project_id === MOUNJARO_CALC.projectHint} · email_del_proyecto: ${(sa.client_email || '').endsWith('@' + MOUNJARO_CALC.projectHint + '.iam.gserviceaccount.com')} · es_firebase_adminsdk: ${(sa.client_email || '').startsWith('firebase-adminsdk')}`);
    const app = admin.apps.find(a => a && a.name === 'mounjaroCalc')
      || admin.initializeApp({ credential: admin.credential.cert(sa) }, 'mounjaroCalc');
    const calcDb = app.firestore();
    const ref = calcDb.collection(MOUNJARO_CALC.collection).doc(MOUNJARO_CALC.docId);

    const newFields = buildMounjaroCalcFields(currentDb);
    if (!Object.keys(newFields).length) {
      warnings.push('Sync Mounjaro→calc: no hay PVPs de Mounjaro para sincronizar.');
      return warnings;
    }

    const snap = await ref.get();
    const prev = snap.exists ? snap.data() : {};
    const { toWrite, alerts, changed } = planMounjaroSync(newFields, prev, MOUNJARO_MAX_JUMP);

    // Alertas por saltos bruscos: quedan en la colección + en el email del scraper.
    for (const a of alerts) {
      const dosis = MOUNJARO_CALC.doseByField[a.campo];
      await calcDb.collection(MOUNJARO_CALC.alertsCollection).add({
        ...a,
        presentacion: dosis,
        fuente: 'alfabeta.net',
        umbral_pct: MOUNJARO_MAX_JUMP * 100,
        fecha: admin.firestore.FieldValue.serverTimestamp(),
        motivo: `variación ${a.variacion_pct}% supera el umbral ±${(MOUNJARO_MAX_JUMP * 100).toFixed(0)}%`,
      });
      warnings.push(`⚠ Mounjaro→calc ${dosis}: salto de ${formatARS(a.precio_anterior)} a ${formatARS(a.precio_nuevo)} (${a.variacion_pct}%) supera ±${(MOUNJARO_MAX_JUMP * 100).toFixed(0)}% — NO se sobreescribió; queda en ${MOUNJARO_CALC.alertsCollection} para revisar.`);
    }

    if (Object.keys(toWrite).length) {
      await ref.set({
        ...toWrite,
        fuente: 'alfabeta.net',
        actualizado: admin.firestore.FieldValue.serverTimestamp(),
        lastUpdated: new Date().toISOString(),
      }, { merge: true });
      console.log(`💊→ calc-precio-mounjaro-arg ${MOUNJARO_CALC.collection}/${MOUNJARO_CALC.docId} actualizado: ${Object.entries(toWrite).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
    }

    // Historial: un doc por día, sólo cuando algo cambió (o primera corrida),
    // con el estado resultante de las 4 presentaciones.
    if (changed || !snap.exists) {
      const resulting = {};
      for (const f of Object.keys(MOUNJARO_CALC.doseByField)) {
        if (typeof toWrite[f] === 'number') resulting[f] = toWrite[f];
        else if (typeof prev[f] === 'number') resulting[f] = prev[f];
      }
      const today = new Date().toISOString().split('T')[0];
      await calcDb.collection(MOUNJARO_CALC.historyCollection).doc(today).set({
        ...resulting,
        fuente: 'alfabeta.net',
        timestamp: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      console.log(`📅→ Historial Mounjaro→calc guardado: ${today}`);
    } else {
      console.log('→ Mounjaro→calc sin cambios (no se escribe historial)');
    }
  } catch (err) {
    // El sync NUNCA debe romper la corrida del comparador.
    warnings.push(`Sync Mounjaro→calc falló: ${err.message} (el comparador no se vio afectado).`);
    console.error('  ✗ Sync Mounjaro→calc:', err.message);
  }
  return warnings;
}

// Aplica PRODUCT_META sobre el db actual (sin tocar las dosis/precios).
// Devuelve la lista de cambios realizados (vacía si ya estaba prolijo).
function normalizeMeta(currentDb) {
  const changes = [];
  for (const [name, meta] of Object.entries(PRODUCT_META)) {
    const prod = currentDb[name];
    if (!prod) continue;
    for (const [k, v] of Object.entries(meta)) {
      if (prod[k] !== v) { changes.push(`${name}.${k}: ${JSON.stringify(prod[k])} → ${JSON.stringify(v)}`); prod[k] = v; }
    }
    // Campos de PSP no declarados en el meta se eliminan: pspType/pspValue viejos
    // en un producto que ya no los usa (ej. Elea pasó a PSP escalonado 'elea', que
    // no lleva pspValue; o un producto sin PSP que arrastraba ambos).
    for (const k of ['pspType', 'pspValue']) {
      if (!(k in meta) && (k in prod)) { changes.push(`${name}.${k}: eliminado`); delete prod[k]; }
    }
  }
  return changes;
}

// Arma un snapshot COMPLETO de precios para el historial: para cada producto,
// un mapa dosis→PVP con TODAS las presentaciones que ya tienen precio publicado.
// Antes el historial guardaba sólo los productos que cambiaban ese día, así que
// en el gráfico "faltaban productos"; con el snapshot completo cada punto del
// historial tiene todos los productos.
function buildSnapshot(currentDb) {
  const snap = {};
  for (const [medName, prod] of Object.entries(currentDb || {})) {
    const doses = {};
    (prod.doses || []).forEach(d => {
      if (typeof d.pvp === 'number' && d.pvp > 0) doses[d.name] = d.pvp;
    });
    if (Object.keys(doses).length) snap[medName] = doses;
  }
  return snap;
}

// --- Helpers ---
function parsePrice(text) {
  const clean = text.replace(/\s/g, '').replace(/[^0-9.,]/g, '');
  if (!clean) return null;
  if (/,\d{1,2}$/.test(clean)) {
    return parseFloat(clean.replace(/\./g, '').replace(',', '.'));
  }
  return parseFloat(clean.replace(/\./g, ''));
}

// Extrae todos los valores "X mg" de un texto ("2,5 mg/0,6 ml" → [2.5]).
// Los "ml", "mcg" y demás unidades quedan afuera. Además captura varios números
// que comparten un mismo "mg" final, separados por espacios o "/": alfabeta
// escribe la presentación combinada de Ozempic como "0.25 0.5mg" (un solo "mg"
// para ambas dosis) y sin esto sólo se leía 0,5 → la fila quedaba "sin match".
function extractMgValues(text) {
  const values = [];
  const re = /(\d+(?:[.,]\d+)?(?:[\s/]+\d+(?:[.,]\d+)?)*)\s*mg\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    m[1].split(/[\s/]+/).forEach(n => {
      const v = parseFloat(n.replace(',', '.'));
      if (!Number.isNaN(v)) values.push(v);
    });
  }
  return values;
}

// Devuelve la dosis cuyos mg esperados están TODOS presentes en la fila.
// Si más de una dosis (con igual especificidad) matchea, la fila es ambigua.
function matchDose(doses, mgValues) {
  const present = new Set(mgValues);
  const matches = doses.filter(d => d.mg.every(v => present.has(v)));
  if (matches.length === 0) return { dose: null };
  const maxSpecificity = Math.max(...matches.map(d => d.mg.length));
  const best = matches.filter(d => d.mg.length === maxSpecificity);
  if (best.length > 1) return { dose: null, ambiguous: best.map(d => d.dbName) };
  return { dose: best[0] };
}

// ¿La fila es de una presentación que el comparador usa? (ver `rowFilter`).
function rowAllowed(config, doseText) {
  return !config.rowFilter || config.rowFilter.test(doseText);
}

function formatARS(val) {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS' }).format(val);
}

// --- Lectura pública por REST (para --dry-run, no necesita credenciales) ---
function decodeFirestoreValue(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('doubleValue' in v) return v.doubleValue;
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return decodeFirestoreFields(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(decodeFirestoreValue);
  return null;
}
function decodeFirestoreFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = decodeFirestoreValue(v);
  return out;
}
async function fetchPricesDocViaRest() {
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/config/prices`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Firestore REST ${res.status}`);
  const json = await res.json();
  return decodeFirestoreFields(json.fields || {});
}

// --- Email ---
// PVP en ARS sin centavos para el email (más limpio de leer): "$ 707.814".
function fmtEmail(v) {
  return new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format(v);
}

// Email de cambios de precio: resumen arriba (cuántos cambios, variación
// promedio, subas/bajas) y una tabla por producto con Antes → Ahora → % y monto
// de variación, ordenada por dosis (mg) ascendente.
function buildEmailHtml(changedMeds, changesByMed, warnings) {
  changesByMed = changesByMed || {};
  let fecha = new Date().toLocaleDateString('es-AR', {
    weekday: 'long', day: '2-digit', month: 'long', year: 'numeric',
    timeZone: 'America/Argentina/Buenos_Aires',
  });
  fecha = fecha.charAt(0).toUpperCase() + fecha.slice(1);
  const LAB = { Mounjaro: 'Adium', Ozempic: 'Novo Nordisk', Wegovy: 'Novo Nordisk', Dutide: 'Elea', Obetide: 'Elea' };
  const ORDEN = ['Mounjaro', 'Ozempic', 'Wegovy', 'Dutide', 'Obetide'];

  // Aplanar los cambios para el resumen.
  const all = [];
  for (const med of changedMeds) (changesByMed[med] || []).forEach(c => all.push({ med, ...c }));
  const conPct = all.filter(c => c.oldPvp != null && c.oldPvp > 0);
  const subas = conPct.filter(c => c.newPvp > c.oldPvp);
  const bajas = conPct.filter(c => c.newPvp < c.oldPvp);
  const nuevas = all.filter(c => c.oldPvp == null);
  const promPct = conPct.length
    ? conPct.reduce((s, c) => s + ((c.newPvp - c.oldPvp) / c.oldPvp * 100), 0) / conPct.length
    : 0;

  let html = `<div style="font-family:system-ui,'Segoe UI',Arial,sans-serif;color:#0f172a;max-width:640px;margin:0 auto">`;
  html += `<h2 style="color:#1e40af;margin:0 0 2px;font-size:20px">Actualización de precios GLP-1</h2>`;
  html += `<p style="color:#64748b;margin:0 0 16px;font-size:13px">${fecha}</p>`;

  if (all.length) {
    html += `<div style="background:#eff6ff;border:1px solid #dbeafe;border-radius:10px;padding:12px 14px;margin:0 0 20px;font-size:14px;line-height:1.55">`;
    html += `<b>${all.length}</b> ${all.length === 1 ? 'cambio de precio' : 'cambios de precio'} en <b>${changedMeds.length}</b> ${changedMeds.length === 1 ? 'producto' : 'productos'}.`;
    if (conPct.length) {
      const signo = promPct >= 0 ? '+' : '−';
      html += `<br>Variación promedio: <b>${signo}${Math.abs(promPct).toFixed(1).replace('.', ',')}%</b>`;
      const d = [];
      if (subas.length) d.push(`${subas.length} ${subas.length === 1 ? 'suba' : 'subas'}`);
      if (bajas.length) d.push(`${bajas.length} ${bajas.length === 1 ? 'baja' : 'bajas'}`);
      if (nuevas.length) d.push(`${nuevas.length} ${nuevas.length === 1 ? 'nueva' : 'nuevas'}`);
      if (d.length) html += ` <span style="color:#64748b">(${d.join(' · ')})</span>`;
    }
    html += `</div>`;
  } else {
    html += `<p style="color:#64748b;font-size:14px;margin:0 0 16px">Sin cambios de precio en esta corrida.</p>`;
  }

  const meds = changedMeds.slice().sort((a, b) => ORDEN.indexOf(a) - ORDEN.indexOf(b));
  for (const med of meds) {
    // Dentro de cada producto, por dosis ascendente (2.5 → 5 → 7.5 → 10 mg).
    // El nombre de la dosis empieza con los mg ("2.5mg (KwikPen x1)").
    const mgDe = (c) => { const v = parseFloat(c.name); return Number.isNaN(v) ? Infinity : v; };
    const cambios = (changesByMed[med] || []).slice().sort((a, b) => mgDe(a) - mgDe(b));
    if (!cambios.length) continue;
    html += `<h3 style="margin:22px 0 2px;font-size:16px">${med} <span style="color:#94a3b8;font-weight:400;font-size:13px">· ${LAB[med] || ''}</span></h3>`;
    html += `<table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px;margin-top:6px">`;
    // Columnas: producto (presentación) primero y la variación segunda. Sin
    // rojo/verde: color neutro y la flecha ▲/▼ indica si sube o baja.
    html += `<tr style="color:#64748b;font-size:11px;letter-spacing:.03em">`
      + `<th style="padding:4px 6px;text-align:left;font-weight:600">PRESENTACIÓN</th>`
      + `<th style="padding:4px 6px;text-align:left;font-weight:600;width:24%">VARIACIÓN</th>`
      + `<th style="padding:4px 6px;text-align:right;font-weight:600">ANTES</th>`
      + `<th style="padding:4px 6px;text-align:right;font-weight:600">AHORA</th></tr>`;
    for (const c of cambios) {
      let variacion;
      if (c.oldPvp == null || c.oldPvp === 0) {
        variacion = `<span style="font-weight:700">NUEVO</span>`;
      } else {
        const diff = c.newPvp - c.oldPvp;
        const pct = diff / c.oldPvp * 100;
        const sube = diff > 0;
        const flecha = sube ? '▲' : '▼';
        const signo = sube ? '+' : '−';
        variacion = `<span style="font-weight:700;white-space:nowrap">${flecha} ${signo}${Math.abs(pct).toFixed(1).replace('.', ',')}%</span>`
          + `<br><span style="color:#94a3b8;font-size:12px;white-space:nowrap">${signo}${fmtEmail(Math.abs(diff))}</span>`;
      }
      html += `<tr style="border-top:1px solid #eef2f7">`
        + `<td style="padding:8px 6px">${c.name}</td>`
        + `<td style="padding:8px 6px;text-align:left">${variacion}</td>`
        + `<td style="padding:8px 6px;text-align:right;color:#94a3b8;white-space:nowrap">${c.oldPvp != null ? fmtEmail(c.oldPvp) : '—'}</td>`
        + `<td style="padding:8px 6px;text-align:right;font-weight:700;white-space:nowrap">${fmtEmail(c.newPvp)}</td></tr>`;
    }
    html += `</table>`;
  }

  if (warnings.length > 0) {
    html += `<hr style="border:none;border-top:1px solid #e2e8f0;margin:22px 0 8px"><h3 style="color:#b45309;margin:0 0 8px;font-size:15px">⚠ Advertencias del scraper</h3>`;
    for (const w of warnings) html += `<p style="color:#b45309;margin:4px 0;font-size:13px">${w}</p>`;
  }

  html += `<hr style="border:none;border-top:1px solid #e2e8f0;margin:22px 0 8px">`;
  html += `<p style="font-size:14px;color:#0f172a;margin:8px 0">Siempre podés ver y comparar los precios actualizados en la web:<br><a href="https://comparador-precio-glp-1-arg.vercel.app/" style="color:#1e40af;font-weight:bold">comparador-precio-glp-1-arg.vercel.app</a></p>`;
  html += `<p style="color:#94a3b8;font-size:12px;margin:4px 0">Fuente: alfabeta.net · Comparador precios GLP-1/GIP Argentina</p>`;
  html += `</div>`;
  return html;
}

// Un email SÓLO se dispara por algo accionable: cambios de precio, bloqueos,
// saltos grandes (incluidos los de Mounjaro) o fallas duras del scraping/sync.
// Las advertencias informativas —una dosis "sin match" que conserva su precio,
// dos dosis con el mismo PVP, un producto que no está en la base— NO disparan
// email por sí solas: si todo está bien y no cambian precios, no llega nada.
const ALERT_MARKERS = [
  'BLOQUEADO',                  // cambio > BLOCK_CHANGE: no se aplicó
  'cambio grande',             // cambio > WARN_CHANGE: aplicado, a revisar
  'supera ±',                  // salto de Mounjaro > MOUNJARO_MAX_JUMP
  'Sync Mounjaro→calc falló',  // el sync a la app calc no pudo escribir
  'no encontró NINGÚN precio', // ¿cambió la página de alfabeta?
  'error de scraping',         // excepción scrapeando un producto
  'Semaglutida nueva',         // otra marca/laboratorio con semaglutida en alfabeta
];
function esAlerta(w) {
  return ALERT_MARKERS.some((m) => w.includes(m));
}

function crearTransporter() {
  const nodemailer = require('nodemailer');
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: ADMIN_EMAIL, pass: GMAIL_APP_PASSWORD },
  });
}

// Todo mail destinado al equipo pasa primero por el admin: se guarda como
// pendiente en Firestore y al admin le llega una VISTA PREVIA con el botón
// "Autorizo a mandar este mail a todos". Recién cuando lo autoriza, el workflow
// "Enviar mails autorizados" lo manda al equipo (ver autorizacion.js).
// `html` y `asunto` son exactamente lo que va a recibir el equipo; `soloParaAdmin`
// es contenido extra que ve únicamente el admin en la vista previa.
// Requiere initFirebase(). El id del pendiente es secreto: no se imprime.
async function enviarVistaPrevia(transporter, { tipo, asunto, html, resumen, soloAdmin = false, soloParaAdmin = '' }) {
  const aut = require('./autorizacion.js');
  let bloque;
  try {
    const id = await aut.crearPendiente(db, { tipo, asunto, html, resumen, destinatarios: ALERT_BCC.length, soloAdmin });
    bloque = aut.bloqueAutorizacionHtml(aut.linkAutorizar(id), { destinatarios: ALERT_BCC.length, soloAdmin });
  } catch (err) {
    // Sin pendiente no hay botón: el mail queda sólo en el admin (nunca se
    // envía al equipo sin autorización).
    console.error('  ✗ No se pudo guardar el mail pendiente de autorización:', err.message);
    bloque = aut.bloqueSinAutorizacionHtml(err.message);
  }
  await transporter.sendMail({
    from: `"${EMAIL_FROM_NAME}" <${ADMIN_EMAIL}>`,
    to: ALERT_TO.join(', '),
    subject: `[PARA AUTORIZAR] ${asunto}`,
    html: aut.avisoVistaPreviaHtml({ soloAdmin }) + html + soloParaAdmin + bloque,
  });
  const destino = soloAdmin ? 'sólo al admin (prueba)' : `a ${ALERT_BCC.length} destinatarios del equipo`;
  console.log(`  ✉ Vista previa enviada al admin — el envío ${destino} queda pendiente de su autorización`);
}

// Correo de prueba: no scrapea. Recorre el mismo circuito que un aviso real
// (vista previa al admin → botón de autorizar → envío), así sirve para probar
// el botón. Por defecto el envío final va sólo al admin; con `--al-equipo`, al
// autorizarlo le llega a todo el equipo.
async function sendTestEmail() {
  if (!GMAIL_APP_PASSWORD) {
    console.log('  ⚠ GMAIL_APP_PASSWORD no configurado — no se puede enviar el email de prueba');
    process.exitCode = 1;
    return;
  }
  initFirebase();
  const html = `<div style="font-family:system-ui,'Segoe UI',Arial,sans-serif;color:#0f172a;line-height:1.5;max-width:640px;margin:0 auto">
    <h2 style="color:#1e40af;margin:0 0 8px;font-size:20px">Email de prueba</h2>
    <p style="font-size:14px">Si estás leyendo esto, los avisos del Comparador de precios GLP-1/GIP llegan bien a esta casilla.</p>
    <p style="font-size:14px">Vas a recibir un correo cuando cambie el precio de alguno de los productos.</p>
    <hr style="border:none;border-top:1px solid #e2e8f0;margin:22px 0 8px">
    <p style="font-size:14px;color:#0f172a;margin:8px 0">Siempre podés ver y comparar los precios actualizados en la web:<br><a href="https://comparador-precio-glp-1-arg.vercel.app/" style="color:#1e40af;font-weight:bold">comparador-precio-glp-1-arg.vercel.app</a></p>
    <p style="color:#94a3b8;font-size:12px;margin:4px 0">Fuente: alfabeta.net · Comparador precios GLP-1/GIP Argentina</p>
  </div>`;
  try {
    await enviarVistaPrevia(crearTransporter(), {
      tipo: 'prueba',
      asunto: '✅ GLP-1 Comparador — email de prueba',
      html,
      resumen: 'Email de prueba',
      soloAdmin: !TEST_AL_EQUIPO,
    });
  } catch (err) {
    console.error('  ✗ Error enviando email de prueba:', err.message);
    process.exitCode = 1;
  } finally {
    await admin.app().delete();
  }
}

async function sendEmail(changedMeds, changesByMed, warnings) {
  if (!GMAIL_APP_PASSWORD) {
    console.log('  ⚠ GMAIL_APP_PASSWORD no configurado — se omite el email');
    return;
  }
  const transporter = crearTransporter();
  try {
    if (changedMeds.length === 0) {
      // Sólo advertencias: es operativo, va únicamente al admin (sin botón).
      await transporter.sendMail({
        from: `"${EMAIL_FROM_NAME}" <${ADMIN_EMAIL}>`,
        to: ALERT_TO.join(', '),
        subject: `⚠ GLP-1 scraper: advertencias (sin cambios de precios)`,
        html: buildEmailHtml(changedMeds, changesByMed, warnings),
      });
      console.log('  ✉ Email de advertencias enviado sólo al admin');
      return;
    }
    // Cambios de precio: es lo que recibe el equipo, pero SÓLO después de que
    // el admin lo autorice desde la vista previa. Al equipo le va el mail sin
    // las advertencias del scraper; esas las ve únicamente el admin.
    const nCambios = changedMeds.reduce((s, med) => s + ((changesByMed[med] || []).length), 0);
    await enviarVistaPrevia(transporter, {
      tipo: 'cambios',
      asunto: `💊 GLP-1 precios actualizados: ${changedMeds.join(', ')}`,
      html: buildEmailHtml(changedMeds, changesByMed, []),
      resumen: `${nCambios} ${nCambios === 1 ? 'cambio de precio' : 'cambios de precio'} en ${changedMeds.length} ${changedMeds.length === 1 ? 'producto' : 'productos'}`,
      soloParaAdmin: require('./autorizacion.js').advertenciasAdminHtml(warnings),
    });
  } catch (err) {
    console.error('  ✗ Error enviando email:', err.message);
  }
}

// Envía al equipo los mails que el admin ya autorizó desde la vista previa.
// Si hay alguno reciente todavía sin autorizar, se queda esperando para
// mandarlo a los segundos de que toquen el botón; si hay uno autorizado fuera
// de horario, espera a las 8 (ver autorizacion.js).
async function enviarAutorizados() {
  if (!GMAIL_APP_PASSWORD) {
    console.log('  ⚠ GMAIL_APP_PASSWORD no configurado — no se pueden enviar los mails autorizados');
    process.exitCode = 1;
    return;
  }
  console.log(`\n[${new Date().toISOString()}] Envío de mails autorizados`);
  initFirebase();
  const transporter = crearTransporter();
  // Sólo para pruebas del encadenado: acorta la espera de esta corrida.
  const maxMin = parseFloat(process.env.ESPERA_MAX_MINUTOS || '');
  try {
    const r = await require('./autorizacion.js').esperarYEnviar(db, {
      maxMs: maxMin > 0 ? maxMin * 60 * 1000 : undefined,
      enviar: async (mail) => {
        const opts = {
          from: `"${EMAIL_FROM_NAME}" <${ADMIN_EMAIL}>`,
          to: ALERT_TO.join(', '),
          subject: mail.asunto,
          html: mail.html,
        };
        // El equipo va en copia oculta. Una prueba (soloAdmin) no lleva BCC.
        if (!mail.soloAdmin) opts.bcc = ALERT_BCC.join(', ');
        await transporter.sendMail(opts);
      },
      log: (m) => console.log(m),
    });
    console.log(`— Enviados: ${r.enviados} · con error: ${r.errores} · vencidos: ${r.vencidos} · fin: ${r.motivo}`);
    // Si se llegó al tiempo máximo con mails todavía abiertos, el workflow
    // encadena otra corrida (lee este output).
    if (process.env.GITHUB_OUTPUT) {
      require('fs').appendFileSync(process.env.GITHUB_OUTPUT, `continuar=${r.continuar ? 'true' : 'false'}\n`);
    }
    if (r.errores > 0) process.exitCode = 1;
  } finally {
    await admin.app().delete();
  }
}

// --- Scraping ---
// Reintenta una función async ante fallos transitorios (timeouts de navegación,
// baches de red de alfabeta), con backoff simple. Devuelve el primer resultado
// exitoso; si se agotan los intentos, propaga el último error.
async function withRetries(fn, { tries = SCRAPE_RETRIES + 1, label = '', baseDelay = 2000 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt < tries) {
        const waitMs = baseDelay * attempt; // 2s, 4s, ...
        console.log(`  ↻ ${label}: intento ${attempt}/${tries} falló (${err.message}) — reintento en ${(waitMs / 1000)}s`);
        if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
      }
    }
  }
  throw lastErr;
}

// Diagnóstico: ante la PRIMERA falla del run, captura qué le devolvió alfabeta
// al runner (URL, título, cantidad de inputs y un pedazo del texto) al log, y
// guarda el HTML + una captura (se suben como artifact del job). Sirve para
// distinguir un bloqueo/captcha de un cambio de layout. Se hace una sola vez.
let diagDumped = false;
async function dumpDiag(page) {
  const fs = require('fs');
  const path = require('path');
  const url = page.url();
  const title = await page.title().catch(() => '(sin título)');
  const inputCount = await page.evaluate(() => document.querySelectorAll('input').length).catch(() => -1);
  const bodyText = await page.evaluate(() => (document.body ? document.body.innerText : '').slice(0, 800)).catch(() => '');
  console.log('\n🔎 DIAGNÓSTICO alfabeta (primera falla del run):');
  console.log('   URL final :', url);
  console.log('   Título    :', JSON.stringify(title));
  console.log('   #inputs   :', inputCount, '(ahora se va directo a /precio/<producto>.html y se espera la tabla de precios)');
  console.log('   Texto (primeros 800 chars):');
  console.log((bodyText || '(vacío)').split('\n').map(l => '   | ' + l).join('\n'));
  try {
    fs.writeFileSync(path.join(__dirname, 'diag-alfabeta.html'), await page.content());
    await page.screenshot({ path: path.join(__dirname, 'diag-alfabeta.png') });
    console.log('   📎 Guardados diag-alfabeta.html y diag-alfabeta.png (artifact del job).');
  } catch (e) {
    console.log('   (no se pudo guardar HTML/captura:', e.message, ')');
  }
}

async function getProductPageHtml(browser, searchTerm) {
  return getAlfabetaHtml(browser, `https://www.alfabeta.net/precio/${encodeURIComponent(searchTerm)}.html`);
}

async function getAlfabetaHtml(browser, url) {
  const page = await browser.newPage();
  try {
    await page.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );
    await page.setExtraHTTPHeaders({
      'Accept-Language': 'es-AR,es;q=0.9,en-US;q=0.8,en;q=0.7',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    });
    await page.setViewport({ width: 1280, height: 800 });

    // Alfabeta discontinuó el buscador (buscar.html ahora da "404 page not
    // found"). Vamos directo a la página del producto
    // (https://www.alfabeta.net/precio/<producto>.html), que ya trae la tabla
    // de precios de todas sus presentaciones. Se usa el `slug` del producto si
    // lo tiene (dutide-inyectable) y si no el searchTerm (mounjaro, ozempic...).
    await page.goto(url, {
      waitUntil: 'networkidle2',
      timeout: NAV_TIMEOUT,
    });

    // La tabla viene en el HTML (página estática). Esperamos a que aparezca
    // alguna fila con un "$" para no leer una página a medio cargar; si no
    // aparece, seguimos igual y el parseo/validación posterior lo detecta.
    await page.waitForFunction(
      () => /\$\s*[\d.]/.test(document.body ? document.body.innerText : ''),
      { timeout: 5000 }
    ).catch(() => {});

    console.log(`  Product: ${await page.title()}`);
    return await page.content();
  } catch (err) {
    // Capturar el diagnóstico una sola vez por corrida, con la página aún abierta.
    if (!diagDumped) {
      diagDumped = true;
      await dumpDiag(page).catch(() => {});
    }
    throw err;
  } finally {
    await page.close();
  }
}

// Extrae los precios de una página de producto de alfabeta (misma estructura
// de tabla que usa el scraper en vivo). Función pura sobre el HTML: la reutiliza
// tanto el scraper actual como el backfill que lee snapshots viejos de la
// Wayback Machine. `medName`/`config` identifican el producto y sus dosis.
function parsePricesFromHtml(html, medName, config, { log = false } = {}) {
  const warnings = [];
  const found = {};
  if (!html) return { prices: found, warnings };

  const cheerio = require('cheerio');
  const $ = cheerio.load(html);

  $('tr').each((_, el) => {
    const rowText = $(el).text().replace(/\s+/g, ' ').trim();
    if (!rowText) return;
    if (/PAMI|PAC\./i.test(rowText)) return;

    const priceMatch = rowText.match(/\$\s*([\d.,]+)/);
    if (!priceMatch) return;
    const price = parsePrice(priceMatch[1]);
    if (!price || price < 1000) return;

    const doseText = rowText.replace(/\$.*$/, '').trim();
    // Algunos productos traen presentaciones que el comparador no usa (ej. las
    // lapiceras de Dutide inyectable): se descartan antes de matchear la dosis.
    if (!rowAllowed(config, doseText)) return;
    const mgValues = extractMgValues(doseText);
    if (mgValues.length === 0) return;
    if (log) console.log(`  "${doseText.substring(0, 70)}" [${mgValues.join(' / ')} mg] → ${formatARS(price)}`);

    const { dose, ambiguous } = matchDose(config.doses, mgValues);
    if (ambiguous) {
      warnings.push(`${medName}: fila ambigua "${doseText.substring(0, 70)}" matchea ${ambiguous.join(' y ')} — se descarta.`);
      return;
    }
    if (!dose) return;

    if (found[dose.dbName] !== undefined) {
      if (found[dose.dbName] !== price) {
        warnings.push(`${medName} ${dose.dbName}: dos filas con precios distintos (${formatARS(found[dose.dbName])} vs ${formatARS(price)}) — se conserva el primero.`);
      }
      return;
    }
    found[dose.dbName] = price;
    if (log) console.log(`  ✓ ${dose.dbName}`);
  });

  return { prices: found, warnings };
}

async function scrapeMedication(browser, medName, config) {
  const warnings = [];
  // Reintenta la navegación: un timeout puntual de alfabeta no debe frenar al producto.
  const html = await withRetries(() => getProductPageHtml(browser, config.slug || config.searchTerm), { label: medName });
  if (!html) {
    warnings.push(`${medName}: la búsqueda en alfabeta no devolvió resultados.`);
    return { prices: {}, warnings };
  }

  // Control: verificar que aterrizamos en la página del producto correcto
  if (!html.toLowerCase().includes(config.searchTerm.toLowerCase())) {
    warnings.push(`${medName}: la página cargada no menciona "${config.searchTerm}" — posible producto equivocado, se descarta.`);
    return { prices: {}, warnings };
  }

  const { prices, warnings: parseWarnings } = parsePricesFromHtml(html, medName, config, { log: true });
  warnings.push(...parseWarnings);
  return { prices, warnings };
}

async function main() {
  console.log(`\n[${new Date().toISOString()}] GLP-1 price update started${DRY_RUN ? ' — MODO SIMULACIÓN (--dry-run)' : ''}`);
  console.log(`Chrome: ${CHROME_PATH}`);

  let docRef = null;
  let docData;
  if (DRY_RUN) {
    docData = await fetchPricesDocViaRest();
    if (!docData.db) {
      console.error('No prices document in Firebase.');
      process.exit(1);
    }
  } else {
    initFirebase();
    docRef = db.collection('config').doc('prices');
    const doc = await docRef.get();
    if (!doc.exists) {
      console.error('No prices document in Firebase. Open the app first to initialize it.');
      process.exit(1);
    }
    docData = doc.data();
  }

  // Respect manual mode
  if (docData.manualMode) {
    console.log('\n⏸ Modo manual activo — actualización automática pausada');
    if (!DRY_RUN) await admin.app().delete();
    return;
  }

  const currentDb = docData.db;

  // Normalizar metadata (laboratorio, PSP, colores) para dejar el documento prolijo
  const metaChanges = normalizeMeta(currentDb);
  const metaChanged = metaChanges.length > 0;
  if (metaChanged) {
    console.log('\n🔧 Metadata normalizada:');
    metaChanges.forEach(c => console.log('  - ' + c));
  }

  const puppeteer = require('puppeteer-extra');
  puppeteer.use(require('puppeteer-extra-plugin-stealth')());
  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--window-size=1280,800'],
  });

  const changedMeds = [];
  // Por producto, las dosis que efectivamente cambiaron: { name, oldPvp, newPvp }.
  // Alimenta el email con la comparación antes→ahora y el % de variación.
  const changesByMed = {};
  const allWarnings = [];
  let structureChanged = false;
  let medsWithPrices = 0;
  let semaglutidasNuevas = [];

  try {
    for (const [medName, config] of Object.entries(MEDICATIONS)) {
      console.log(`\n── ${medName} ──`);
      try {
        const { prices, warnings } = await scrapeMedication(browser, medName, config);
        allWarnings.push(...warnings);

        if (!currentDb[medName]) {
          allWarnings.push(`${medName}: no existe en la base de Firebase — se omite.`);
          continue;
        }
        if (Object.keys(prices).length === 0) {
          allWarnings.push(`${medName}: el scraper no encontró NINGÚN precio — ¿cambió la página de alfabeta? Se conservan los precios actuales.`);
          continue;
        }
        medsWithPrices++;

        const oldDoses = currentDb[medName].doses;
        const oldByName = {};
        oldDoses.forEach(d => { oldByName[d.name] = d; });

        let medChanged = false;
        const updatedDoses = [];
        const changedDoses = []; // { name, oldPvp, newPvp } para el email

        for (const doseCfg of config.doses) {
          const existing = oldByName[doseCfg.dbName];
          const oldPvp = existing ? existing.pvp : null;
          const newPvp = prices[doseCfg.dbName];

          // Sin precio scrapeado para esta dosis
          if (newPvp === undefined) {
            if (!doseCfg.optional) {
              allWarnings.push(`${medName} ${doseCfg.dbName}: sin match en la página — se conserva ${oldPvp ? formatARS(oldPvp) : 'sin precio'}.`);
            }
            if (existing) {
              updatedDoses.push(existing);
            } else {
              updatedDoses.push({ name: doseCfg.dbName, pvp: null });
              structureChanged = true;
              console.log(`  + Dosis nueva (aún sin precio publicado): ${doseCfg.dbName}`);
            }
            continue;
          }

          // Dosis nueva o sin precio previo: se aplica directo
          if (!oldPvp) {
            updatedDoses.push({ ...(existing || { name: doseCfg.dbName }), pvp: newPvp });
            medChanged = true;
            if (!existing) structureChanged = true;
            changedDoses.push({ name: doseCfg.dbName, oldPvp: null, newPvp });
            console.log(`  + ${doseCfg.dbName}: precio inicial ${formatARS(newPvp)}`);
            continue;
          }

          // Control de cambios bruscos
          const delta = Math.abs(newPvp - oldPvp) / oldPvp;
          if (newPvp !== oldPvp && delta > BLOCK_CHANGE) {
            allWarnings.push(`⛔ ${medName} ${doseCfg.dbName}: cambio de ${formatARS(oldPvp)} a ${formatARS(newPvp)} (${(delta * 100).toFixed(0)}%) BLOQUEADO por superar el ${(BLOCK_CHANGE * 100).toFixed(0)}%. Revisar y cargar manualmente si es correcto.`);
            updatedDoses.push(existing);
            continue;
          }
          if (newPvp !== oldPvp) {
            medChanged = true;
            changedDoses.push({ name: doseCfg.dbName, oldPvp, newPvp });
            if (delta > WARN_CHANGE) {
              allWarnings.push(`⚠ ${medName} ${doseCfg.dbName}: cambio grande de ${formatARS(oldPvp)} a ${formatARS(newPvp)} (${(delta * 100).toFixed(0)}%) — aplicado, pero conviene verificarlo.`);
            }
          }
          updatedDoses.push({ ...existing, pvp: newPvp });
        }

        // Conservar dosis que están en la BD pero no en la config del scraper
        for (const d of oldDoses) {
          if (!config.doses.some(cd => cd.dbName === d.name)) updatedDoses.push(d);
        }

        // Control: dos dosis distintas que quedaron con el MISMO precio
        for (let i = 0; i < updatedDoses.length; i++) {
          for (let j = i + 1; j < updatedDoses.length; j++) {
            const a = updatedDoses[i], b = updatedDoses[j];
            if (!a.pvp || !b.pvp || a.pvp !== b.pvp) continue;
            const oldA = oldByName[a.name] && oldByName[a.name].pvp;
            const oldB = oldByName[b.name] && oldByName[b.name].pvp;
            if (oldA && oldB && oldA === oldB) continue; // ya eran iguales (ej. Wegovy 0.25/0.5)
            allWarnings.push(`⚠ ${medName}: "${a.name}" y "${b.name}" quedaron con el MISMO PVP (${formatARS(a.pvp)}) — verificar que el matching sea correcto.`);
          }
        }

        if (medChanged) {
          changedMeds.push(medName);
          changesByMed[medName] = changedDoses;
          console.log(`  → Precios actualizados`);
        } else {
          console.log(`  → Sin cambios`);
        }
        currentDb[medName].doses = updatedDoses;

      } catch (err) {
        allWarnings.push(`${medName}: error de scraping — ${err.message}`);
        console.error(`  ✗ ${err.message}`);
      }

      await new Promise(r => setTimeout(r, 2000));
    }

    // Vigilancia de semaglutida: ¿apareció otra marca o laboratorio en alfabeta?
    console.log('\n── Semaglutida (otras marcas) ──');
    try {
      let vistos = [];
      if (!DRY_RUN) {
        const sd = await db.collection('config').doc('semaglutida').get();
        if (sd.exists && Array.isArray(sd.data().vistos)) vistos = sd.data().vistos;
      }
      const html = await withRetries(() => getAlfabetaHtml(browser, SEMAGLUTIDA_URL), { label: 'Semaglutida' });
      const encontrados = parseDrugSearchHtml(html);
      encontrados.forEach(e => console.log(`  ${e.producto} • ${e.lab}`));
      if (encontrados.length === 0) {
        allWarnings.push('Semaglutida: no se pudo leer la lista de productos de alfabeta (¿cambió la página?).');
      } else {
        semaglutidasNuevas = nuevasSemaglutidas(encontrados, vistos);
        semaglutidasNuevas.forEach(n => allWarnings.push(
          `🆕 Semaglutida nueva en alfabeta: ${n.producto}${n.lab ? ` (${n.lab})` : ''}. No está en el comparador; conviene revisar si se suma.`
        ));
        if (semaglutidasNuevas.length === 0) console.log('  → Sin marcas nuevas');
      }
    } catch (err) {
      allWarnings.push(`Semaglutida: no se pudo revisar la lista de alfabeta — ${err.message}`);
      console.error(`  ✗ ${err.message}`);
    }
  } finally {
    await browser.close();
  }

  if (allWarnings.length > 0) {
    console.log('\n⚠ Advertencias:');
    allWarnings.forEach(w => console.log('  - ' + w));
  }

  if (DRY_RUN) {
    console.log('\n🔍 DRY RUN: no se escribió en Firebase ni se enviaron emails.');
    console.log(`Cambios detectados: ${changedMeds.length > 0 ? changedMeds.join(', ') : 'ninguno'}`);
    console.log(`Metadata a normalizar: ${metaChanged ? metaChanges.length + ' cambios' : 'ninguno (ya prolijo)'}`);
    console.log(`Sync Mounjaro→calc (simulado): ${JSON.stringify(buildMounjaroCalcFields(currentDb))}`);
    if (medsWithPrices === 0) {
      console.error('✗ Ningún producto devolvió precios.');
      process.exitCode = 1;
    }
    return;
  }

  if (changedMeds.length > 0 || structureChanged || metaChanged) {
    // 1. Update current prices in Firebase
    await docRef.set({
      db: currentDb,
      manualMode: docData.manualMode || false,
      lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log('\n✅ Precios actualizados en Firebase');
  } else if (medsWithPrices > 0) {
    // Sin cambios de precio, pero la verificación con alfabeta fue exitosa:
    // refrescamos SÓLO la fecha (merge) para que "Actualizado" refleje el último
    // chequeo. Si no, la web muestra "hace N días sin actualizar" aunque el
    // scraper ande bien y los precios sigan vigentes (sólo que no cambiaron).
    await docRef.set(
      { lastUpdated: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    console.log('\n✅ Sin cambios de precio — fecha de verificación actualizada en Firebase');
  }

  // 2. Guardar snapshot COMPLETO del día (todos los productos, no sólo los que
  // cambiaron) para que el gráfico del historial nunca tenga productos faltantes.
  // Se guarda siempre que al menos un producto haya devuelto precios (así no se
  // registran puntos "fantasma" si alfabeta estuvo caída en esta corrida).
  if (medsWithPrices > 0) {
    const today = new Date().toISOString().split('T')[0];
    const snapshot = buildSnapshot(currentDb);
    await db.collection('priceHistory').doc(today).set(
      { ...snapshot, timestamp: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
    console.log(`📅 Historial completo guardado: ${today} (${Object.keys(snapshot).length} productos)`);
  }

  // 3. Sincronizar los PVP de Mounjaro con la app calc-precio-mounjaro-arg.
  // Aditivo: cualquier problema queda como advertencia y no afecta al comparador.
  if (medsWithPrices > 0) {
    const syncWarnings = await syncMounjaroCalc(currentDb);
    allWarnings.push(...syncWarnings);
  }

  // 4. Email: SÓLO si hay algo accionable — cambios de precio o alertas
  // (bloqueos, saltos grandes, saltos/fallas de Mounjaro). Las advertencias
  // informativas no disparan correo por sí solas.
  const alertas = allWarnings.filter(esAlerta);
  if (changedMeds.length > 0 || alertas.length > 0) {
    await sendEmail(changedMeds, changesByMed, allWarnings);
  } else {
    const info = allWarnings.length ? ` (${allWarnings.length} advertencia(s) informativa(s), sin alertas)` : '';
    console.log(`\n— Sin cambios de precios ni alertas: no se envía email${info}`);
  }

  // Semaglutidas nuevas ya avisadas: se guardan para no repetir el aviso.
  if (semaglutidasNuevas.length > 0) {
    try {
      await db.collection('config').doc('semaglutida').set(
        { vistos: admin.firestore.FieldValue.arrayUnion(...semaglutidasNuevas.map(n => n.clave)) },
        { merge: true }
      );
      console.log(`🆕 Semaglutida: ${semaglutidasNuevas.length} producto(s) nuevo(s) avisado(s) y guardado(s).`);
    } catch (err) {
      console.error('  ✗ No se pudo guardar config/semaglutida:', err.message);
    }
  }

  // Control: si ningún producto devolvió precios, fallar el job para que
  // GitHub Actions lo marque en rojo y sea visible.
  if (medsWithPrices === 0) {
    console.error('✗ Ningún producto devolvió precios — marcando el job como fallido.');
    process.exitCode = 1;
  }

  await admin.app().delete();
}

module.exports = { parsePrice, extractMgValues, matchDose, rowAllowed, parseDrugSearchHtml, nuevasSemaglutidas, SEMAGLUTIDA_CONOCIDOS, parsePricesFromHtml, MEDICATIONS, PRODUCT_META, normalizeMeta, buildSnapshot, buildMounjaroCalcFields, planMounjaroSync, MOUNJARO_CALC, esAlerta, withRetries };

if (require.main === module) {
  const run = TEST_EMAIL ? sendTestEmail() : ENVIAR_AUTORIZADOS ? enviarAutorizados() : main();
  run.catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}
