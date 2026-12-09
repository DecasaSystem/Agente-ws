// Sedes, horario y días especiales desde Gestión del sistema de ventas (core/sedes-horario.js).
//
// Lo importante: que el agente diga lo mismo que copia el asesor en Herramientas, y que si
// el sistema de ventas todavía no tiene esos datos (o están mal), siga con negocio.json.

const sh = require('../../sedes-horario');
const fechas = require('../../fechas');

// Lo que hay en producción el 2026-12-10, más las columnas nuevas de la migración.
const TIENDAS = [
  { id: 1, nombre: 'Decasa Norte', ciudad: 'Armenia', direccion: 'Avenida Bolívar # 16 N 26, Armenia, Quindío', telefono: '321', activa: 1, es_fabrica: 0, es_independientes: 0, visible_publico: 1, nombre_publico: 'Av. Bolívar', maps_url: null, horario: null },
  { id: 2, nombre: 'Decasa Vía El Edén', ciudad: 'Armenia', direccion: 'Km 2 vía El Edén, Armenia, Quindío', activa: 1, es_fabrica: 0, es_independientes: 0, visible_publico: 1, nombre_publico: 'Vía El Edén', maps_url: 'https://maps.app.goo.gl/eden', horario: null },
  { id: 4, nombre: 'Decasa Unicentro Pereira', ciudad: 'Pereira', direccion: 'CC Unicentro, Cra. 14 #11-93, Pereira, Risaralda', activa: 1, es_fabrica: 0, es_independientes: 0, visible_publico: 1, nombre_publico: 'Unicentro', maps_url: null,
    horario: JSON.stringify({ lunes_a_viernes: { abre: '10:00', cierra: '20:00', ultima_cita: '19:00' }, sabado: { abre: '10:00', cierra: '20:00' }, domingo: null }) },
  { id: 5, nombre: 'Decasa Circunvalar', ciudad: 'Pereira', direccion: 'Cra. 14 #11 - 93', activa: 0, es_fabrica: 0, es_independientes: 0, visible_publico: 0 },
  { id: 6, nombre: 'Bodega Fábrica', ciudad: null, direccion: null, activa: 1, es_fabrica: 1, es_independientes: 0, visible_publico: 0 },
  { id: 7, nombre: 'Tienda Virtual', ciudad: null, direccion: null, activa: 1, es_fabrica: 0, es_independientes: 0, visible_publico: 0 },
  // Marcada por error: igual no sale, es la de independientes.
  { id: 8, nombre: 'Independientes', ciudad: 'Armenia', direccion: 'x', activa: 1, es_fabrica: 0, es_independientes: 1, visible_publico: 1 },
];
const HORARIO = {
  lunes_a_viernes: { abre: '08:00', cierra: '17:00', ultima_cita: '16:00' },
  sabado: { abre: '08:00', cierra: '12:00', ultima_cita: '11:00' },
  domingo: null,
  cerrado_en_festivos: true,
};

function poolFalso({ tiendas = TIENDAS, horario = HORARIO, dias = [], sinTablaDias = false } = {}) {
  return {
    async query(sql) {
      if (/FROM tiendas/.test(sql)) return [tiendas];
      if (/FROM configuracion/.test(sql)) return [horario ? [{ valor: typeof horario === 'string' ? horario : JSON.stringify(horario) }] : []];
      if (/FROM dias_especiales/.test(sql)) {
        if (sinTablaDias) throw Object.assign(new Error('no existe'), { code: 'ER_NO_SUCH_TABLE' });
        return [dias];
      }
      throw new Error('consulta inesperada: ' + sql);
    },
  };
}

// negocio.js es un objeto único: cada prueba que lo modifica usa uno recién cargado.
function negocioNuevo() {
  let n;
  jest.isolateModules(() => { n = require('../../negocio'); });
  return n;
}

describe('Sedes y horario desde el sistema de ventas', () => {
  test('el horario se convierte a la forma del agente y a los mismos textos de siempre', () => {
    const h = sh.horarioDelSistema(HORARIO);
    expect(h.semana).toEqual({ abre: '08:00', cierra: '17:00', ultimaCita: 16 });
    expect(h.sabado).toEqual({ abre: '08:00', cierra: '12:00', ultimaCita: 11 });
    expect(h.domingoCerrado).toBe(true);
    const t = sh.textosHorario(h);
    expect(t.texto).toBe('Lunes-Viernes 8am-5pm | Sábado 8am-12pm | Domingos y festivos cerrado');
    expect(t.textoPublico).toBe('🕐 Lunes a viernes 8am-5pm y sábados 8am-12pm (domingos y festivos cerrado)');
  });

  test('un horario sin sentido se rechaza (el agente sigue con el anterior)', () => {
    expect(() => sh.horarioDelSistema({ ...HORARIO, lunes_a_viernes: { abre: '17:00', cierra: '08:00' } })).toThrow(/cierra antes/);
    expect(() => sh.horarioDelSistema({ ...HORARIO, sabado: { abre: '08:00', cierra: '12:00', ultima_cita: '13:00' } })).toThrow(/última cita/);
    expect(() => sh.horarioDelSistema({ ...HORARIO, lunes_a_viernes: null })).toThrow();
  });

  test('sin última cita: una hora antes del cierre', () => {
    expect(sh.horarioDelSistema({ ...HORARIO, lunes_a_viernes: { abre: '08:00', cierra: '16:35' } }).semana.ultimaCita).toBe(15);
  });

  test('solo salen las sedes públicas: ni cerradas, ni fábrica, ni virtual, ni independientes', async () => {
    const datos = await sh.leer(poolFalso(), { empresa: 'Decasa' });
    expect(datos.sedes.map(s => s.id)).toEqual([1, 2, 4]);
    const bolivar = datos.sedes[0];
    expect(bolivar.corta).toBe('Avenida Bolívar # 16 N 26, Armenia');
    expect(bolivar.nombre).toBe('Decasa Av. Bolívar — Avenida Bolívar # 16 N 26, Armenia');
    expect(JSON.stringify(datos.sedes)).not.toContain('321'); // el teléfono es interno
    expect(datos.sedes[2].horario.semana.abre).toBe('10:00'); // Unicentro con horario propio
  });

  test('el texto de sedes agrupa por ciudad y pone el mapa solo si Gestión lo tiene', async () => {
    const { sedes } = await sh.leer(poolFalso());
    expect(sh.textoSedes(sedes)).toBe(
      '📍 Armenia: Avenida Bolívar # 16 N 26 · Km 2 vía El Edén\n' +
      '📍 Pereira: CC Unicentro, Cra. 14 #11-93\n' +
      '🗺️ Vía El Edén: https://maps.app.goo.gl/eden');
  });

  test('sin las columnas nuevas, sin la clave ni la tabla: no se toca nada', async () => {
    const viejas = TIENDAS.map(({ visible_publico, nombre_publico, maps_url, horario, ...t }) => t);
    const datos = await sh.leer(poolFalso({ tiendas: viejas, horario: null, sinTablaDias: true }));
    expect(datos).toEqual({ sedes: null, horario: null, diasEspeciales: null, problemas: [] });
    const n = negocioNuevo();
    const antes = { texto: n.horarioTexto, sedes: n.sedesPublico, citas: JSON.stringify(n.horarioCitas) };
    expect(sh.aplicar(n, datos)).toEqual([]);
    expect({ texto: n.horarioTexto, sedes: n.sedesPublico, citas: JSON.stringify(n.horarioCitas) }).toEqual(antes);
  });

  test('un JSON dañado se reporta y no se aplica', async () => {
    const datos = await sh.leer(poolFalso({ horario: '{"lunes_a_viernes": 5' }));
    expect(datos.horario).toBeNull();
    expect(datos.problemas[0]).toMatch(/no es válido/);
  });

  test('si nadie marcó una tienda como pública, se sigue con negocio.json y se avisa', async () => {
    const datos = await sh.leer(poolFalso({ tiendas: TIENDAS.map(t => ({ ...t, visible_publico: 0 })) }));
    expect(datos.sedes).toBeNull();
    expect(datos.problemas[0]).toMatch(/visible al público/);
  });

  test('aplicar cambia en su sitio lo que ya usan el prompt, las citas y los comentarios', async () => {
    const n = negocioNuevo();
    const sedesRef = n.sedes, horarioRef = n.horario;
    const cambios = sh.aplicar(n, await sh.leer(poolFalso(), { empresa: n.nombreEmpresa }));
    expect(cambios).toEqual(expect.arrayContaining(['horario']));
    expect(n.sedes).toBe(sedesRef);          // el mismo arreglo: listaSedes, sedesAbiertas
    expect(n.horario).toBe(horarioRef);      // el mismo objeto: horario.js, contacto-programado
    expect(n.horarioTexto).toBe('Lunes-Viernes 8am-5pm | Sábado 8am-12pm | Domingos y festivos cerrado');
    expect(n.horarioCitas.semana).toEqual({ desde: 8, ultima: 16, cierra: '5pm' });
    expect(n.sedesAbiertas().map(s => s.id)).toEqual([1, 2, 4]);
    expect(n.sedeValida(3)).toBe(false);     // Vía Jardines no vino como pública
    expect(n.sedeValida(5)).toBe(false);     // Circunvalar sigue cerrada
    expect(n.SEDE_NOMBRE[5]).toContain('Circunvalar'); // pero nombra las citas viejas
    expect(n.listaSedes({ indent: '' })).toBe('1. Avenida Bolívar # 16 N 26, Armenia\n2. Km 2 vía El Edén, Armenia\n4. CC Unicentro, Cra. 14 #11-93, Pereira');
    expect(n.horarioCitasDe(4).semana).toEqual({ desde: 10, ultima: 19, cierra: '8pm' });
    expect(n.horarioCitasDe(1)).toBe(n.horarioCitas);
  });

  describe('días especiales', () => {
    const DIAS = [
      { fecha: '2026-12-24', tienda_id: null, cerrado: 0, abre: '08:00', cierra: '12:00', nota: 'Nochebuena' },
      { fecha: '2026-12-26', tienda_id: null, cerrado: 1, abre: null, cierra: null, nota: 'Inventario' },
      { fecha: '2026-12-26', tienda_id: 4, cerrado: 0, abre: '10:00', cierra: '18:00', nota: null },
    ];
    let n;
    beforeEach(async () => {
      n = negocioNuevo();
      sh.aplicar(n, await sh.leer(poolFalso({ dias: DIAS })));
    });

    test('el de la sede manda sobre el general', () => {
      const dia26 = fechas.fechaCivil(2026, 12, 26);
      expect(n.diaEspecial(dia26).cerrado).toBe(true);
      expect(n.diaEspecial(dia26, 4).abre).toBe('10:00');
      expect(n.diaEspecial(fechas.fechaCivil(2026, 12, 23))).toBeNull();
    });

    test('las citas: cerrado se rechaza y el horario especial manda', () => {
      const ref = fechas.fechaCivil(2026, 12, 21);
      const op = sede => ({ referencia: ref, horario: n.horarioCitasDe(sede), diaEspecial: f => n.diaEspecial(f, sede) });
      expect(fechas.validarFechaHoraCita('sábado 26 de diciembre de 2026', '10:00', op(1)).error).toMatch(/cerrada \(Inventario\)/);
      expect(fechas.validarFechaHoraCita('sábado 26 de diciembre de 2026', '15:00', op(4)).ok).toBe(true);
      const tarde = fechas.validarFechaHoraCita('jueves 24 de diciembre de 2026', '14:00', op(1));
      expect(tarde.error).toMatch(/horario especial \(Nochebuena\): de 8am a 12pm \(última cita 11:00 am\)/);
      expect(fechas.validarFechaHoraCita('jueves 24 de diciembre de 2026', '10:00', op(1)).ok).toBe(true);
    });

    test('"¿hay alguien atendiendo?" respeta el día especial', () => {
      const { estadoHorario } = require('../../horario');
      // Jueves 24, 1 pm en Bogotá: un día normal estaría abierto; hoy cierra a mediodía.
      expect(estadoHorario(n, 0, new Date('2026-12-24T18:00:00Z')).abierto).toBe(false);
      expect(estadoHorario(n, 0, new Date('2026-12-24T15:00:00Z')).abierto).toBe(true);
      // Viernes 25 (Navidad) y sábado 26 (inventario) cerrados: vuelve el lunes 28.
      expect(estadoHorario(n, 0, new Date('2026-12-24T18:00:00Z')).proximaApertura).toBe('el lunes a partir de las 8am');
    });

    test('la lista de próximos días los marca para el modelo', () => {
      const b = fechas.bloqueFechaParaPrompt(new Date('2026-12-22T15:00:00Z'), { diaEspecial: f => n.diaEspecial(f) });
      expect(b).toContain('jueves 24 de diciembre de 2026 (HORARIO ESPECIAL 8am-12pm: Nochebuena)');
      expect(b).toContain('sábado 26 de diciembre de 2026 (CERRADO: Inventario)');
      expect(b).toContain('viernes 25 de diciembre de 2026 (FESTIVO');
    });

    test('para el cliente, solo los generales de las próximas semanas', () => {
      expect(n.proximosDiasEspeciales({ ahora: new Date('2026-12-20T15:00:00Z') })).toEqual([
        'jueves 24 de diciembre: 8am-12pm (Nochebuena)',
        'sábado 26 de diciembre: cerrado (Inventario)',
      ]);
      expect(n.proximosDiasEspeciales({ ahora: new Date('2027-01-10T15:00:00Z') })).toEqual([]);
    });
  });
});
