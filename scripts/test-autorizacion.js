/**
 * Tests del circuito de autorización de mails al equipo (scripts/autorizacion.js).
 *
 * Usa una base en memoria que imita lo que el módulo usa de Firestore
 * (collection/doc/set/get/update, where('estado','in',…) y runTransaction), así
 * corre con Node pelado, sin red ni dependencias.
 */
const {
  COLECCION, DIAS_VIGENCIA, HORAS_ESPERA_ACTIVA,
  enHorario, horaART, nuevoId, linkAutorizar, sinDirecciones,
  bloqueAutorizacionHtml, advertenciasAdminHtml,
  crearPendiente, procesarPendientes, esperarYEnviar,
} = require('./autorizacion.js');

let failures = 0;
function check(desc, cond) {
  console.log(`${cond ? '✓' : '✗ FAIL'} ${desc}`);
  if (!cond) failures++;
}

// --- Base en memoria ---
function fakeDb() {
  const data = new Map(); // id -> objeto
  const refDe = (id) => ({
    id,
    async get() { return snapDe(id); },
    async set(v) { data.set(id, { ...v }); },
    async update(v) {
      if (!data.has(id)) throw new Error('no existe');
      data.set(id, { ...data.get(id), ...v });
    },
  });
  const snapDe = (id) => ({
    id,
    ref: refDe(id),
    exists: data.has(id),
    data: () => (data.has(id) ? { ...data.get(id) } : undefined),
  });
  return {
    _data: data,
    collection(nombre) {
      if (nombre !== COLECCION) throw new Error('colección inesperada: ' + nombre);
      return {
        doc: refDe,
        where(campo, op, valores) {
          return {
            async get() {
              const docs = [...data.keys()].filter((id) => valores.includes(data.get(id)[campo])).map(snapDe);
              return { docs };
            },
          };
        },
      };
    },
    async runTransaction(fn) {
      return fn({
        get: (ref) => ref.get(),
        update: (ref, v) => { data.set(ref.id, { ...data.get(ref.id), ...v }); },
      });
    },
  };
}

// Fechas fijas en hora de Argentina (ART = UTC-3, sin horario de verano).
const art = (dia, hora, min = 0) => new Date(Date.UTC(2026, 11, dia, hora + 3, min));
const HORA = 60 * 60 * 1000;

(async () => {
  // --- Horario de envío ---
  check('horaART: 11:00 UTC son las 8 en Argentina', horaART(new Date(Date.UTC(2026, 11, 9, 11, 0))) === 8);
  check('enHorario: 7:59 no', enHorario(art(9, 7, 59)) === false);
  check('enHorario: 8:00 sí', enHorario(art(9, 8, 0)) === true);
  check('enHorario: 20:59 sí', enHorario(art(9, 20, 59)) === true);
  check('enHorario: 21:00 no', enHorario(art(9, 21, 0)) === false);
  check('enHorario: 0:30 no', enHorario(art(9, 0, 30)) === false);

  // --- Id y link ---
  const id1 = nuevoId();
  check('nuevoId: 48 caracteres hexadecimales', /^[a-f0-9]{48}$/.test(id1));
  check('nuevoId: no se repite', id1 !== nuevoId());
  check('linkAutorizar apunta a /autorizar con el id', linkAutorizar('abc') === 'https://comparador-precio-glp-1-arg.vercel.app/autorizar?id=abc');

  // --- HTML de la vista previa ---
  const bloque = bloqueAutorizacionHtml('https://x/autorizar?id=abc', { destinatarios: 27 });
  check('El bloque trae el botón con el link', bloque.includes('href="https://x/autorizar?id=abc"') && bloque.includes('Autorizo a mandar este mail a todos'));
  check('El bloque dice a cuántas casillas va', bloque.includes('27 casillas'));
  const bloquePrueba = bloqueAutorizacionHtml('l', { destinatarios: 27, soloAdmin: true });
  check('El bloque de prueba aclara que no le llega al equipo', bloquePrueba.includes('no le llega al equipo'));
  check('El botón de la prueba no dice "a todos"', bloquePrueba.includes('Autorizo a mandar esta prueba (solo a mí)') && !bloquePrueba.includes('a todos'));
  check('Sin advertencias no hay bloque de advertencias', advertenciasAdminHtml([]) === '');
  check('Las advertencias se marcan como sólo para el admin', advertenciasAdminHtml(['algo raro']).includes('no se envía al equipo'));

  // --- crearPendiente ---
  const db = fakeDb();
  const creado = art(9, 12, 0);
  const id = await crearPendiente(db, { tipo: 'cambios', asunto: 'Asunto', html: '<p>hola</p>', resumen: '2 cambios', destinatarios: 27, ahora: creado });
  const doc0 = db._data.get(id);
  check('crearPendiente guarda el mail en estado pendiente', doc0.estado === 'pendiente' && doc0.asunto === 'Asunto' && doc0.html === '<p>hola</p>');
  check('crearPendiente guarda la cantidad de destinatarios, no direcciones', doc0.destinatarios === 27 && !JSON.stringify(doc0).includes('@'));
  check(`crearPendiente vence a los ${DIAS_VIGENCIA} días`, doc0.venceEn.getTime() - creado.getTime() === DIAS_VIGENCIA * 24 * HORA);

  // --- Sin autorización no se envía NADA ---
  const enviados = [];
  const enviar = async (d) => { enviados.push(d); };
  let r = await procesarPendientes(db, { enviar, ahora: art(9, 12, 5) });
  check('Pendiente sin autorizar: no se envía', enviados.length === 0 && r.enviados === 0);
  check('Pendiente reciente: queda esperando la autorización', r.esperando === 1);

  // --- Autorizado en horario: se envía una sola vez ---
  db._data.get(id).estado = 'aprobado';
  r = await procesarPendientes(db, { enviar, ahora: art(9, 12, 6) });
  check('Autorizado en horario: se envía', enviados.length === 1 && r.enviados === 1);
  check('Se envía exactamente lo guardado', enviados[0].asunto === 'Asunto' && enviados[0].html === '<p>hola</p>' && enviados[0].soloAdmin === false);
  check('Queda en estado enviado', db._data.get(id).estado === 'enviado' && db._data.get(id).enviadoEn instanceof Date);
  r = await procesarPendientes(db, { enviar, ahora: art(9, 12, 7) });
  check('Una segunda pasada no lo vuelve a enviar', enviados.length === 1 && r.enviados === 0 && r.esperando === 0);

  // --- Autorizado fuera de horario: espera a las 8 ---
  const db2 = fakeDb();
  const id2 = await crearPendiente(db2, { tipo: 'cambios', asunto: 'Nocturno', html: 'x', destinatarios: 27, ahora: art(9, 20, 30) });
  db2._data.get(id2).estado = 'aprobado';
  const env2 = [];
  r = await procesarPendientes(db2, { enviar: async (d) => { env2.push(d); }, ahora: art(9, 22, 0) });
  check('Autorizado a las 22: NO se envía', env2.length === 0 && r.aprobadosFueraDeHorario === 1 && db2._data.get(id2).estado === 'aprobado');
  r = await procesarPendientes(db2, { enviar: async (d) => { env2.push(d); }, ahora: art(10, 8, 1) });
  check('…y sale en la corrida de las 8 del día siguiente', env2.length === 1 && db2._data.get(id2).estado === 'enviado');

  // --- Vencimiento ---
  const db3 = fakeDb();
  const id3 = await crearPendiente(db3, { tipo: 'cambios', asunto: 'Viejo', html: 'x', destinatarios: 27, ahora: art(1, 12, 0) });
  r = await procesarPendientes(db3, { enviar, ahora: art(9, 12, 0) });
  check('Pendiente de más de 7 días: vence y no se envía', r.vencidos === 1 && db3._data.get(id3).estado === 'vencido' && enviados.length === 1);
  r = await procesarPendientes(db3, { enviar, ahora: art(9, 12, 1) });
  check('Un vencido ya no se procesa', r.vencidos === 0 && r.esperando === 0);

  // --- Pendiente viejo (pero vigente): no retiene la corrida ---
  const db4 = fakeDb();
  await crearPendiente(db4, { tipo: 'cambios', asunto: 'De ayer', html: 'x', destinatarios: 27, ahora: art(7, 12, 0) });
  r = await procesarPendientes(db4, { enviar, ahora: new Date(art(7, 12, 0).getTime() + (HORAS_ESPERA_ACTIVA + 1) * HORA) });
  check(`Pendiente de más de ${HORAS_ESPERA_ACTIVA} h: no se espera activamente`, r.esperando === 0 && r.vencidos === 0);

  // --- Error de envío: queda en error y se puede reintentar ---
  const db5 = fakeDb();
  const id5 = await crearPendiente(db5, { tipo: 'cambios', asunto: 'Falla', html: 'x', destinatarios: 27, ahora: art(9, 10, 0) });
  db5._data.get(id5).estado = 'aprobado';
  r = await procesarPendientes(db5, { enviar: async () => { throw new Error('SMTP caído'); }, ahora: art(9, 10, 1) });
  check('Si falla el envío queda en error con el motivo', r.errores === 1 && db5._data.get(id5).estado === 'error' && db5._data.get(id5).error === 'SMTP caído');
  check('sinDirecciones tapa los mails de un mensaje de error', sinDirecciones('550 rechazado: juan.perez@ejemplo.com.ar no existe') === '550 rechazado: [dirección] no existe');
  r = await procesarPendientes(db5, { enviar: async () => { throw new Error('no debería reintentar solo'); }, ahora: art(9, 10, 2) });
  check('Un error NO se reintenta solo (evita duplicados)', r.errores === 0 && r.esperando === 1 && db5._data.get(id5).estado === 'error');
  db5._data.get(id5).estado = 'aprobado'; // el admin toca "Reintentar"
  const env5 = [];
  r = await procesarPendientes(db5, { enviar: async (d) => { env5.push(d); }, ahora: art(9, 10, 3) });
  check('Al reintentar desde la página, se envía', env5.length === 1 && db5._data.get(id5).estado === 'enviado');

  // --- Envío colgado ---
  const db6 = fakeDb();
  const id6 = await crearPendiente(db6, { tipo: 'cambios', asunto: 'Colgado', html: 'x', destinatarios: 27, ahora: art(9, 10, 0) });
  Object.assign(db6._data.get(id6), { estado: 'enviando', enviandoDesde: art(9, 10, 5) });
  r = await procesarPendientes(db6, { enviar, ahora: art(9, 10, 10) });
  check('Enviando hace 5 min: se deja', db6._data.get(id6).estado === 'enviando' && r.errores === 0);
  r = await procesarPendientes(db6, { enviar, ahora: art(9, 10, 30) });
  check('Enviando hace 25 min: pasa a error, no se reenvía solo', db6._data.get(id6).estado === 'error' && r.errores === 1 && enviados.length === 1);

  // --- Dos corridas a la vez: sale una sola vez ---
  const db7 = fakeDb();
  const id7 = await crearPendiente(db7, { tipo: 'cambios', asunto: 'Doble', html: 'x', destinatarios: 27, ahora: art(9, 10, 0) });
  db7._data.get(id7).estado = 'aprobado';
  const env7 = [];
  const lento = async (d) => { await new Promise((res) => setTimeout(res, 20)); env7.push(d); };
  await Promise.all([
    procesarPendientes(db7, { enviar: lento, ahora: art(9, 10, 1) }),
    procesarPendientes(db7, { enviar: lento, ahora: art(9, 10, 1) }),
  ]);
  check('Dos corridas simultáneas: el mail sale UNA sola vez', env7.length === 1 && db7._data.get(id7).estado === 'enviado');

  // --- Mail de prueba: sólo al admin ---
  const db8 = fakeDb();
  const id8 = await crearPendiente(db8, { tipo: 'prueba', asunto: 'Prueba', html: 'x', destinatarios: 27, soloAdmin: true, ahora: art(9, 10, 0) });
  db8._data.get(id8).estado = 'aprobado';
  const env8 = [];
  await procesarPendientes(db8, { enviar: async (d) => { env8.push(d); }, ahora: art(9, 10, 1) });
  check('La prueba viaja marcada soloAdmin', env8.length === 1 && env8[0].soloAdmin === true);

  // --- esperarYEnviar: espera el toque del botón y envía enseguida ---
  const db9 = fakeDb();
  const id9 = await crearPendiente(db9, { tipo: 'cambios', asunto: 'Espera', html: 'x', destinatarios: 27, ahora: art(9, 12, 0) });
  let t = art(9, 12, 1).getTime();
  let vueltas = 0;
  const env9 = [];
  const logs = [];
  let res = await esperarYEnviar(db9, {
    enviar: async (d) => { env9.push(d); },
    reloj: () => new Date(t),
    dormir: async (ms) => { t += ms; vueltas++; if (vueltas === 3) db9._data.get(id9).estado = 'aprobado'; },
    log: (m) => logs.push(m),
  });
  check('esperarYEnviar: envía apenas se autoriza y termina', env9.length === 1 && res.enviados === 1 && vueltas === 3);
  check('Los logs no muestran el id (los logs de Actions son públicos)', !logs.join('\n').includes(id9));

  // --- esperarYEnviar: sin nada pendiente termina en una pasada ---
  res = await esperarYEnviar(fakeDb(), { enviar, dormir: async () => { throw new Error('no debería dormir'); } });
  check('esperarYEnviar: sin pendientes no espera', res.pasadas === 1 && res.enviados === 0);

  // --- esperarYEnviar: de noche sigue esperando y a las 8 envía ---
  const db10 = fakeDb();
  const id10 = await crearPendiente(db10, { tipo: 'cambios', asunto: 'Nocturno', html: 'x', destinatarios: 27, ahora: art(9, 20, 50) });
  t = art(9, 22, 0).getTime();
  const env10 = [];
  const pausas = [];
  res = await esperarYEnviar(db10, {
    enviar: async (d) => { env10.push({ ...d, a: new Date(t) }); },
    reloj: () => new Date(t),
    dormir: async (ms) => { pausas.push(ms); t += ms; if (pausas.length === 5) db10._data.get(id10).estado = 'aprobado'; },
    maxMs: 24 * HORA,
  });
  check('esperarYEnviar: autorizado de noche NO sale de noche', env10.length === 1 && horaART(env10[0].a) === 8);
  check('…sale a las 8:00 en punto (sin esperar otra corrida)', env10[0].a.getTime() - art(10, 8, 0).getTime() < 60 * 1000 && env10[0].a.getTime() >= art(10, 8, 0).getTime());
  check('Fuera de horario revisa cada minuto, no cada 10 s', pausas.every((ms) => ms === 60 * 1000));
  check('Al enviar el último termina solo (no encadena otra corrida)', res.continuar === false && res.enviados === 1);

  // --- esperarYEnviar: al llegar al máximo pide encadenar otra corrida ---
  const db11 = fakeDb();
  await crearPendiente(db11, { tipo: 'cambios', asunto: 'Largo', html: 'x', destinatarios: 27, ahora: art(9, 9, 0) });
  t = art(9, 9, 0).getTime();
  res = await esperarYEnviar(db11, { enviar, reloj: () => new Date(t), dormir: async (ms) => { t += ms; }, maxMs: 60 * 1000, intervaloMs: 10 * 1000 });
  check('esperarYEnviar: corta al llegar al máximo', res.motivo.startsWith('tiempo máximo') && t - art(9, 9, 0).getTime() <= 60 * 1000);
  check('…y pide encadenar la próxima corrida', res.continuar === true);

  // --- esperarYEnviar: un pendiente de más de 24 h no retiene la corrida ---
  const db12 = fakeDb();
  await crearPendiente(db12, { tipo: 'cambios', asunto: 'Ignorado', html: 'x', destinatarios: 27, ahora: art(7, 9, 0) });
  t = art(9, 9, 0).getTime();
  res = await esperarYEnviar(db12, { enviar, reloj: () => new Date(t), dormir: async () => { throw new Error('no debería esperar'); } });
  check('esperarYEnviar: pendiente ignorado más de 24 h → no se queda esperando', res.pasadas === 1 && res.continuar === false);

  // --- esperarYEnviar: un envío en curso de otra corrida se sigue hasta resolverlo ---
  const db13 = fakeDb();
  const id13 = await crearPendiente(db13, { tipo: 'cambios', asunto: 'En curso', html: 'x', destinatarios: 27, ahora: art(9, 10, 0) });
  Object.assign(db13._data.get(id13), { estado: 'enviando', enviandoDesde: art(9, 10, 0) });
  t = art(9, 10, 1).getTime();
  res = await esperarYEnviar(db13, { enviar, reloj: () => new Date(t), dormir: async (ms) => { t += ms; }, maxMs: HORA });
  check('esperarYEnviar: envío colgado → lo marca con error y sigue disponible para reintentar', db13._data.get(id13).estado === 'error' && res.errores === 1);

  // --- esperarYEnviar: un corte pasajero de la base no corta la espera ---
  const db14 = fakeDb();
  const id14 = await crearPendiente(db14, { tipo: 'cambios', asunto: 'Con cortes', html: 'x', destinatarios: 27, ahora: art(9, 10, 0) });
  db14._data.get(id14).estado = 'aprobado';
  let cortes = 2;
  const colOriginal = db14.collection.bind(db14);
  db14.collection = (n) => { if (cortes > 0) { cortes--; throw new Error('UNAVAILABLE'); } return colOriginal(n); };
  t = art(9, 10, 1).getTime();
  const env14 = [];
  res = await esperarYEnviar(db14, { enviar: async (d) => { env14.push(d); }, reloj: () => new Date(t), dormir: async (ms) => { t += ms; } });
  check('esperarYEnviar: tras dos cortes de la base igual envía (una vez)', env14.length === 1 && res.enviados === 1);
  let tiro = false;
  try {
    await esperarYEnviar({ collection() { throw new Error('caída total'); } }, { enviar, reloj: () => new Date(t), dormir: async (ms) => { t += ms; }, maxFallosSeguidos: 3 });
  } catch (e) { tiro = e.message === 'caída total'; }
  check('esperarYEnviar: si la base no vuelve, corta con error (la corrida queda en rojo)', tiro);

  console.log(failures === 0 ? '\n✅ TODOS LOS TESTS DE autorización PASARON' : `\n❌ ${failures} TESTS FALLARON`);
  process.exit(failures === 0 ? 0 : 1);
})();
