'use strict';
// Promociones de varios productos (sistema de ventas, 2026-10-28: tabla
// `promocion_productos`). Antes el agente leía las columnas viejas de `promociones`,
// que solo guardan el primer producto: de una feria de 10 productos ofrecía uno.

const P = require('../../promociones');

const hoy = '2026-12-10';
const promo = (id, extra) => ({
  id, nombre: null, producto_id: null, config_id: null, variante_id: null,
  tipo: 'porcentaje', valor: '10.00', fecha_inicio: '2026-12-01', fecha_fin: '2026-12-31',
  tiendas: 'Unicentro|El Edén', ...extra,
});
const fila = (promocion_id, producto_id, extra = {}) => ({
  promocion_id, producto_id, config_id: null, variante_id: null, sin_versiones: 0, ...extra,
});
const producto = (mapa, id, precio, variantes = []) => ({
  nombre: `P${id}`, precio, existencias: 1, variantes, promociones: mapa.get(id) ?? [],
});

describe('promociones de varios productos', () => {
  test('cada producto de la promoción la recibe, no solo el primero', () => {
    const mapa = P.repartirPorProducto(
      [promo(1, { producto_id: 10 })],
      [fila(1, 10), fila(1, 11), fila(1, 12)],
    );
    expect([...mapa.keys()]).toEqual([10, 11, 12]);
    expect(P.promoPara(producto(mapa, 12, 1000000), null, { hoy }).precioPromo).toBe(900000);
    expect(mapa.get(11)[0].tiendas).toEqual(['Unicentro', 'El Edén']);
  });

  test('"solo algunas versiones": rebaja esas y no las demás', () => {
    const mapa = P.repartirPorProducto(
      [promo(2, { tipo: 'monto', valor: '100000' })],
      [fila(2, 30, { config_id: 301 }), fila(2, 30, { config_id: 302 })],
    );
    const v = [
      { configId: 301, precio: 900000, etiqueta: '1.40' },
      { configId: 302, precio: 1100000, etiqueta: '1.60' },
      { configId: 303, precio: 1300000, etiqueta: '2.00' },
    ];
    const p = producto(mapa, 30, 900000, v);
    expect(P.promoPara(p, v[0], { hoy }).precioPromo).toBe(800000);
    expect(P.promoPara(p, v[1], { hoy }).precioPromo).toBe(1000000);
    expect(P.promoPara(p, v[2], { hoy })).toBeNull();
  });

  test('"solo sin opciones": aplica sin opción y no a una versión', () => {
    const mapa = P.repartirPorProducto(
      [promo(3, { tipo: 'precio', valor: '500000' })],
      [fila(3, 40, { sin_versiones: 1 })],
    );
    const baul = { configId: 401, precio: 950000, etiqueta: 'con baúl' };
    const p = producto(mapa, 40, 800000, [baul]);
    expect(P.promoPara(p, null, { hoy }).precioPromo).toBe(500000);
    expect(P.promoPara(p, baul, { hoy })).toBeNull();
    expect(P.resumenPromociones(p, { hoy })[0].version).toBe('sin opciones ni tela');
  });

  test('sin la columna aplica_a todo es "solo existencia", como antes', () => {
    const mapa = P.repartirPorProducto([promo(5, { producto_id: 60 })], null);
    expect(mapa.get(60)[0].aplica_a).toBe('existencia');
  });

  test('sin la tabla nueva usa las columnas viejas (el primer producto)', () => {
    const mapa = P.repartirPorProducto([promo(4, { producto_id: 50, config_id: 501 })], null);
    expect([...mapa.keys()]).toEqual([50]);
    expect(mapa.get(50)[0]).toMatchObject({ config_id: 501, sin_versiones: false });
  });
});
