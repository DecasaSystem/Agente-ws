'use strict';
// Dueño, 2026-12-11: "te hago el 5 %, pero tenemos esta promoción del X % en existencia y
// hay tantos en existencia". Elena dice cuántas hay; de qué color o tela son esas unidades
// (y las fotos de las disponibles) lo confirma un asesor.

const P = require('../../promociones');
const negocio = require('../../negocio');

const hoy = '2026-12-11';
const fila = (aplica_a) => ({
  id: 1, nombre: 'Feria', producto_id: 20, config_id: null, variante_id: null,
  tipo: 'porcentaje', valor: '20', fecha_inicio: '2026-12-01', fecha_fin: '2026-12-31',
  tiendas: 'Unicentro', aplica_a,
});
const sofa = (aplica_a, existencias) => ({
  nombre: 'SOFA NUBE', precio: 1000000, existencias, variantes: [],
  promociones: P.repartirPorProducto([fila(aplica_a)], null).get(20),
});

test('promoción de existencia con stock: dice cuántas hay', () => {
  const [r] = P.resumenPromociones(sofa('existencia', 2), { hoy });
  expect(r).toMatchObject({ aplica: true, en_existencia: 2, precio_promocion: 800000 });
  expect(P.lineaPromocion(r)).toMatch(/Hay 2 en existencia\./);
});

test('sin stock, o promoción solo para fabricar: no habla de unidades', () => {
  expect(P.resumenPromociones(sofa('existencia', 0), { hoy })[0].en_existencia).toBeUndefined();
  const [fab] = P.resumenPromociones(sofa('fabricar', 0), { hoy });
  expect(fab.aplica).toBe(true);
  expect(fab.en_existencia).toBeUndefined();
});

test('la nota de existencia dice cuántas hay y que el color/tela lo confirma un asesor', () => {
  const nota = negocio.notaEnExistencia({ existencias: 3 });
  expect(nota).toMatch(/hay 3 unidades/);
  expect(nota).toMatch(/color o tela/);
  expect(nota).toMatch(/asesor/);
  expect(nota).toMatch(/No digas en qué tienda/);
  expect(negocio.notaEnExistencia({ existencias: 1 })).toMatch(/hay 1 unidad\b/);
  expect(negocio.notaEnExistencia({ existencias: 0 })).toBeNull();
});
