// Vigilancia del negocio: detectar que el agente dejó de vender EN SILENCIO.
//
// Lo que se prueba aquí es lo contrario de lo habitual: no que el sistema funcione, sino
// que AVISE cuando parece funcionar y no está sirviendo para nada. Cada caso corresponde a
// una forma real de fallar en silencio.

const vigilancia = require('../../vigilancia');

// Dependencias sanas por defecto; cada test rompe solo lo que quiere probar.
function deps(sobrescribir = {}) {
  vigilancia.reiniciarEstado();
  const alertas = [];
  const base = {
    ultimaActividad: async () => new Date(),
    contarInventario: async () => 318,
    contarNotificacionesAtascadas: async () => 0,
    estadoHorario: () => ({ abierto: true }),
    alertar: (titulo, detalle) => alertas.push({ titulo, detalle }),
    alertas,
  };
  return Object.assign(base, sobrescribir);
}

describe('Vigilancia del negocio', () => {
  test('con todo en orden no alerta de nada', async () => {
    const d = deps();
    const hallazgos = await vigilancia.revisarSaludDelNegocio(d);
    expect(hallazgos).toEqual([]);
    expect(d.alertas).toEqual([]);
  });

  test('inventario vacío: el agente responde "no encontré nada" a todos', async () => {
    const d = deps({ contarInventario: async () => 0 });
    await vigilancia.revisarSaludDelNegocio(d);
    expect(d.alertas[0].titulo).toContain('Inventario vacío');
  });

  // Martes 8 de diciembre de 2026 es festivo (Inmaculada Concepción) y los domingos no cuentan.
  const MIERCOLES = new Date('2026-12-09T15:00:00Z'); // 10 am en Bogotá

  test('días hábiles completos: no cuentan ni domingos, ni festivos, ni el día de hoy', () => {
    // Del viernes 4 al miércoles 9: sábado 5 y lunes 7 (domingo 6 y martes 8 festivo no).
    expect(vigilancia.diasHabilesEntre(new Date('2026-12-04T20:00:00Z'), MIERCOLES)).toBe(2);
    expect(vigilancia.diasHabilesEntre(new Date('2026-12-09T13:00:00Z'), MIERCOLES)).toBe(0);
  });

  test('varios días hábiles sin un solo mensaje: algo dejó de llegar', async () => {
    const d = deps({ ultimaActividad: async () => new Date('2026-11-03T23:59:00Z'), ahora: MIERCOLES, canal: 'WhatsApp' });
    await vigilancia.revisarSaludDelNegocio(d);
    expect(d.alertas[0].titulo).toMatch(/^WhatsApp: \d+ días hábiles sin mensajes/);
    expect(d.alertas[0].detalle).toContain('3 de noviembre');
  });

  test('un fin de semana con festivo no es silencio', async () => {
    const d = deps({ ultimaActividad: async () => new Date('2026-12-04T20:00:00Z'), ahora: MIERCOLES });
    expect(await vigilancia.revisarSaludDelNegocio(d)).toEqual([]);
  });

  test('el aviso de silencio sale una vez al día, no cada media hora', async () => {
    const d = deps({ ultimaActividad: async () => new Date('2026-11-03T23:59:00Z'), ahora: MIERCOLES });
    await vigilancia.revisarSaludDelNegocio(d);
    await vigilancia.revisarSaludDelNegocio({ ...d, ahora: new Date(MIERCOLES.getTime() + 30 * 60000) });
    expect(d.alertas).toHaveLength(1);
  });

  test('un agente que nunca ha recibido nada no alerta por silencio', async () => {
    const d = deps({ ultimaActividad: async () => null, ahora: MIERCOLES });
    expect(await vigilancia.revisarSaludDelNegocio(d)).toEqual([]);
  });

  test('sin mensajes FUERA de horario no alerta: se avisa cuando alguien lo pueda leer', async () => {
    const d = deps({ ultimaActividad: async () => new Date('2026-11-03T23:59:00Z'), ahora: MIERCOLES, estadoHorario: () => ({ abierto: false }) });
    const hallazgos = await vigilancia.revisarSaludDelNegocio(d);
    expect(hallazgos).toEqual([]);
  });

  test('notificaciones atascadas: hay pedidos que el equipo no está viendo', async () => {
    const d = deps({ contarNotificacionesAtascadas: async () => 4 });
    await vigilancia.revisarSaludDelNegocio(d);
    expect(d.alertas[0].titulo).toContain('4 notificación');
  });

  test('token por caducar: avisa ANTES de quedarse mudo', async () => {
    const ahora = new Date('2026-09-28T12:00:00Z');
    const enTresDias = ahora.getTime() + 3 * 86400000;
    const d = deps({ expiracionToken: async () => enTresDias, ahora });
    await vigilancia.revisarSaludDelNegocio(d);
    expect(d.alertas[0].titulo).toContain('caduca en 3 día');
  });

  test('token ya caducado: el agente no puede responder', async () => {
    const ahora = new Date('2026-09-28T12:00:00Z');
    const d = deps({ expiracionToken: async () => ahora.getTime() - 86400000, ahora });
    await vigilancia.revisarSaludDelNegocio(d);
    expect(d.alertas[0].titulo).toContain('caducado');
  });

  test('token con margen de sobra: no molesta', async () => {
    const ahora = new Date('2026-09-28T12:00:00Z');
    const d = deps({ expiracionToken: async () => ahora.getTime() + 40 * 86400000, ahora });
    expect(await vigilancia.revisarSaludDelNegocio(d)).toEqual([]);
  });

  test('varios problemas a la vez: se avisa de todos', async () => {
    const d = deps({ contarInventario: async () => 0, ultimaActividad: async () => new Date('2026-11-03T23:59:00Z'), ahora: MIERCOLES, contarNotificacionesAtascadas: async () => 2 });
    const hallazgos = await vigilancia.revisarSaludDelNegocio(d);
    expect(hallazgos).toHaveLength(3);
    expect(d.alertas).toHaveLength(3);
  });

  test('si una comprobación falla, se avisa y las demás siguen', async () => {
    const d = deps({ contarInventario: async () => { throw new Error('BD caída'); } });
    const hallazgos = await vigilancia.revisarSaludDelNegocio(d);
    expect(hallazgos[0].titulo).toContain('No se pudo comprobar el inventario');
    expect(hallazgos[0].detalle).toContain('BD caída');
  });

  describe('el otro agente', () => {
    const otro = { nombre: 'El agente de Instagram', url: 'https://ig.example/salud' };
    const caido = async () => { throw new Error('ECONNREFUSED'); };

    test('un solo fallo no alerta: puede ser Render despertando', async () => {
      const d = deps({ otro, fetchFn: caido });
      expect(await vigilancia.revisarSaludDelNegocio(d)).toEqual([]);
    });

    test('dos fallos seguidos: avisa que no responde, y luego que volvió', async () => {
      const informes = [];
      const d = deps({ otro, fetchFn: caido, informar: (t) => informes.push(t) });
      await vigilancia.revisarSaludDelNegocio(d);
      await vigilancia.revisarSaludDelNegocio(d);
      expect(d.alertas[0].titulo).toBe('El agente de Instagram no responde');
      expect(d.alertas[0].detalle).toContain('ECONNREFUSED');
      await vigilancia.revisarSaludDelNegocio({ ...d, fetchFn: async () => ({ ok: true, status: 200 }) });
      expect(informes).toEqual(['El agente de Instagram volvió a responder']);
    });

    test('un 503 también es estar caído (sin base o sin inventario)', async () => {
      const d = deps({ otro, fetchFn: async () => ({ ok: false, status: 503 }) });
      await vigilancia.revisarSaludDelNegocio(d);
      await vigilancia.revisarSaludDelNegocio(d);
      expect(d.alertas[0].detalle).toContain('respondió 503');
    });

    test('mientras siga caído no repite el aviso cada media hora', async () => {
      const d = deps({ otro, fetchFn: caido });
      for (let i = 0; i < 5; i++) await vigilancia.revisarSaludDelNegocio(d);
      expect(d.alertas).toHaveLength(1);
    });
  });

  describe('resumen de los lunes', () => {
    test('sale el lunes entre las 8 y las 9 de Colombia, una sola vez', () => {
      vigilancia.reiniciarEstado();
      const lunes8y15 = new Date('2026-12-14T13:15:00Z');
      expect(vigilancia.tocaResumen(lunes8y15)).toBe(true);
      expect(vigilancia.tocaResumen(new Date('2026-12-14T13:45:00Z'))).toBe(false);
      expect(vigilancia.tocaResumen(new Date('2026-12-14T15:15:00Z'))).toBe(false); // 10 am
      expect(vigilancia.tocaResumen(new Date('2026-12-15T13:15:00Z'))).toBe(false); // martes
    });

    test('lleva las líneas del agente, el último mensaje y cómo leer su ausencia', async () => {
      let enviado;
      await vigilancia.enviarResumenSemanal({
        resumenSemana: async () => ['Clientes que escribieron: 4 (19 mensajes)'],
        ultimaActividad: async () => new Date('2026-12-11T15:00:00Z'),
        informar: (titulo, texto) => { enviado = { titulo, texto }; },
        canal: 'WhatsApp',
      });
      expect(enviado.titulo).toBe('Resumen de la semana — WhatsApp');
      expect(enviado.texto).toContain('Clientes que escribieron: 4');
      expect(enviado.texto).toContain('11 de diciembre');
      expect(enviado.texto).toContain('Si un lunes no llega');
    });

    test('si no se pueden contar los datos, igual sale y lo dice', async () => {
      let texto;
      await vigilancia.enviarResumenSemanal({
        resumenSemana: async () => { throw new Error('BD caída'); },
        informar: (_t, x) => { texto = x; },
      });
      expect(texto).toContain('No se pudieron contar');
    });
  });

  test('iniciarVigilancia no bloquea el cierre del proceso', () => {
    const intervalo = vigilancia.iniciarVigilancia(deps(), 30);
    expect(intervalo).toBeDefined();
    clearInterval(intervalo);
  });
});
