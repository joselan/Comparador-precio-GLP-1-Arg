/**
 * Tests de la vigilancia de semaglutida: lectura de la búsqueda por droga de
 * alfabeta y detección de marcas/laboratorios nuevos. Sin dependencias.
 */
const assert = require('assert');
const { parseDrugSearchHtml, nuevasSemaglutidas, esAlerta } = require('./update-prices.js');

let failures = 0;
function check(desc, actual, expected) {
  let ok;
  try { assert.deepStrictEqual(actual, expected); ok = true; } catch { ok = false; }
  console.log(`${ok ? '✓' : '✗ FAIL'} ${desc} → ${JSON.stringify(actual)}${ok ? '' : ' (esperado ' + JSON.stringify(expected) + ')'}`);
  if (!ok) failures++;
}

// Estructura de la página de alfabeta (29/12/2026): producto • laboratorio.
const html = `<p></p>
<a href="javascript:document.pr0.submit();">DUTIDE</a> &bull; <a href="javascript:document.lab0.submit();">Elea</a><br>
<a href="javascript:document.pr1.submit();">DUTIDE INYECTABLE</a> &bull; <a href="javascript:document.lab1.submit();">Elea</a><br>
<a href="javascript:document.pr2.submit();"><b>OBETIDE</b></a> &bull; <a href="javascript:document.lab2.submit();">Elea</a><br>
<a href="javascript:document.pr3.submit();">OZEMPIC</a> &bull; <a href="javascript:document.lab3.submit();">Novo Nordisk</a><br>
<a href="javascript:document.pr4.submit();">WEGOVY</a> &bull; <a href="javascript:document.lab4.submit();">Novo Nordisk</a><p></p>`;
const hoy = parseDrugSearchHtml(html);
check('lee los 5 productos de hoy', hoy.map(e => `${e.producto}|${e.lab}`),
  ['DUTIDE|Elea', 'DUTIDE INYECTABLE|Elea', 'OBETIDE|Elea', 'OZEMPIC|Novo Nordisk', 'WEGOVY|Novo Nordisk']);
check('hoy no hay marcas nuevas', nuevasSemaglutidas(hoy), []);

const conNueva = parseDrugSearchHtml(html + `<a href="javascript:document.pr5.submit();">SEMAX</a> &bull; <a href="javascript:document.lab5.submit();">Laborat&oacute;rio Gador</a>`);
const nuevas = nuevasSemaglutidas(conNueva);
check('detecta una marca nueva', nuevas.map(n => n.clave), ['SEMAX|LABORATORIO GADOR']);
check('no la repite si ya se avisó', nuevasSemaglutidas(conNueva, ['SEMAX|LABORATORIO GADOR']), []);
check('Ozempic de otro laboratorio cuenta como nuevo',
  nuevasSemaglutidas([{ producto: 'OZEMPIC', lab: 'Otro Lab' }]).map(n => n.clave), ['OZEMPIC|OTRO LAB']);
check('página vacía no devuelve productos', parseDrugSearchHtml('<html>sin resultados</html>'), []);
check('el aviso de marca nueva dispara mail', esAlerta('🆕 Semaglutida nueva en alfabeta: SEMAX (Gador).'), true);
check('no poder leer la lista NO dispara mail', esAlerta('Semaglutida: no se pudo leer la lista de productos de alfabeta (¿cambió la página?).'), false);

console.log(failures === 0 ? '\n✅ TODOS LOS TESTS DE semaglutida PASARON' : `\n❌ ${failures} TESTS FALLARON`);
process.exit(failures === 0 ? 0 : 1);
