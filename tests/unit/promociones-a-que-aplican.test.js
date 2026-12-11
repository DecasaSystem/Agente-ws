'use strict';
// ¿A qué aplica cada promoción? (sistema de ventas, 2026-12-10: `promociones.aplica_a`).
// Solo existencia, una pieza puntual con cupo, existencia y sobre pedido, o solo sobre
// pedido. Antes el agente daba todas por "solo existencia".

const P = require('../../promociones');

const hoy = '2026-12-10';
const fila = (id, aplica_a, extra = {}) => ({
  id, nombre: `Promo ${aplica_a}`, producto_id: 20, config_id: null, variante_id: null,
  tipo: 'porcentaje', valor: '10', fecha_inicio: '2026-12-01', fecha_fin: '2026-12-31',
  tiendas: 'Unicentro', aplica_a, ...extra,
});
const objetivo = (promocion_id) => ({ promocion_id, producto_id: 20, config_id: null, variante_id: null, sin_versiones: 0 });
const comedor = (rows, existencias) => ({
  nombre: 'COMEDOR ROMA', precio: 1000000, existencias, variantes: [],
  promociones: P.repartirPorProducto(rows, rows.map(r => objetivo(r.id))).get(20) ?? [],
});

describe('a qué aplica una promoción', () => {
  test('solo existencia: con stock aplica; sobre pedido no', () => {
    const rows = [fila(1, 'existencia')];
    expect(P.promoPara(comedor(rows, 2), null, { hoy })).toMatchObject({ aplica: true, precioPromo: 900000 });
    const sinStock = P.promoPara(comedor(rows, 0), null, { hoy });
    expect(sinStock.aplica).toBe(false);
    expect(sinStock.nota).toMatch(/solo para lo que está en existencia/);
  });

  test('todo: aplica con stock y sobre pedido', () => {
    const rows = [fila(1, 'todo')];
    expect(P.promoPara(comedor(rows, 2), null, { hoy }).aplica).toBe(true);
    expect(P.promoPara(comedor(rows, 0), null, { hoy }).aplica).toBe(true);
  });

  test('solo fabricar: sobre pedido sí; en existencia no', () => {
    const rows = [fila(1, 'fabricar')];
    expect(P.promoPara(comedor(rows, 0), null, { hoy }).aplica).toBe(true);
    expect(P.promoPara(comedor(rows, 3), null, { hoy })).toMatchObject({ aplica: false });
  });

  test('la pieza puntual dice dónde está y cuántas quedan, y gana sobre las demás', () => {
    const rows = [
      fila(1, 'existencia'),
      fila(2, 'pieza', { valor: '30', tienda_origen: 'El Edén', cupo: 1, cupo_usado: 0, nota: 'Exhibición' }),
    ];
    const prod = comedor(rows, 2);
    expect(P.promoPara(prod, null, { hoy })).toMatchObject({ aplica: true, precioPromo: 700000 });
    const r = P.resumenPromociones(prod, { hoy }).find(x => x.nombre === 'Promo pieza');
    expect(r).toMatchObject({ aplica: true, aplica_a: 'pieza puntual, en El Edén (queda 1)', detalle: 'Exhibición' });
    expect(P.lineaPromocion(r)).toMatch(/pieza puntual, en El Edén \(queda 1\).*Exhibición/);
  });

  test('la pieza ya vendida no se ofrece y vuelve la de existencia', () => {
    const rows = [
      fila(1, 'existencia'),
      fila(2, 'pieza', { valor: '30', tienda_origen: 'El Edén', cupo: 1, cupo_usado: 1 }),
    ];
    const prod = comedor(rows, 2);
    expect(P.promoPara(prod, null, { hoy })).toMatchObject({ aplica: true, precioPromo: 900000 });
    const pieza = P.resumenPromociones(prod, { hoy }).find(x => x.nombre === 'Promo pieza');
    expect(pieza).toMatchObject({ aplica: false });
    expect(pieza.nota).toMatch(/ya se vendió/);
    // Y no sale entre las que se dicen con el catálogo.
    expect(P.promocionesDeProductos([prod], { hoy }).join(' ')).not.toMatch(/Promo pieza/);
  });

  test('la consulta con alcance trae las columnas nuevas; sin alcance, la de antes', () => {
    expect(P.sqlPromociones(true)).toMatch(/pr\.aplica_a, pr\.cupo, pr\.nota/);
    expect(P.sqlPromociones(true)).toMatch(/AS cupo_usado/);
    expect(P.sqlPromociones(false)).not.toMatch(/aplica_a/);
  });
});
