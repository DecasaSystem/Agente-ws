require('dotenv').config();
const mysql = require('mysql2/promise');
const negocio = require('./negocio');

// ─────────────────────────────────────────────
// CONFIGURACIÓN
// ─────────────────────────────────────────────

// Comprar un mueble no es una decisión de 45 minutos: el cliente arma el carrito, se va a
// almorzar y vuelve. Antes, a los 45 min se borraba el historial Y el carrito, así que
// volvía y Elena no sabía quién era ni qué quería. Ahora hay tres ventanas distintas:
//
//   VENTANA_CONVERSACION_MINUTOS — a partir de aquí se considera que el cliente "vuelve"
//     en otra visita: solo se cierran los flujos a medias (agenda en curso, comparación
//     pendiente) y se le avisa al modelo del tiempo transcurrido para que retome con
//     naturalidad. El carrito y el historial NO se tocan.
//   TIMEOUT_CARRITO_HORAS — después de esto sí se descarta el carrito y el hilo: ya no es
//     la misma intención de compra.
//   RETENCION_HISTORIAL_DIAS — barrido de fondo, igual que en el agente de Instagram.
const VENTANA_CONVERSACION_MINUTOS = negocio.ventanaConversacionMinutos;
const TIMEOUT_CARRITO_HORAS        = negocio.timeoutCarritoHoras;
const RETENCION_HISTORIAL_DIAS     = negocio.retencionHistorialDias;

// Nombre anterior, conservado porque lo usan las llamadas existentes y los tests.
const TIMEOUT_INACTIVIDAD_MINUTOS = VENTANA_CONVERSACION_MINUTOS;

// Red de seguridad para conversaciones transferidas a asesor que NADIE ha tomado aún en
// el panel de Redes (la IA pidió asesor y la tarjeta sigue pendiente): el cliente no
// debe quedar mudo para siempre, pero tampoco vale el timeout corto de limpieza general
// (45 min), porque un asesor puede tardar en atenderla sin que eso signifique abandono.
// Una vez el asesor pulsa "Tomar", NO hay timeout: la IA calla hasta que él pulse
// "Terminar" (ver verificarYLimpiarInactividad y tomadaPorAsesor).
const TIMEOUT_TRANSFERIDO_MINUTOS = negocio.timeoutTransferidoMinutos;

function parseJSONField(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return null;
}

const pool = mysql.createPool({
  host:     process.env.DB_HOST || 'localhost',
  user:     process.env.DB_USER || process.env.DB_USERNAME || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || process.env.DB_DATABASE || 'decasa_bot',
  port:     parseInt(process.env.DB_PORT || '3306'),
  ssl:      process.env.DB_HOST && process.env.DB_HOST !== 'localhost' && process.env.DB_HOST !== '127.0.0.1'
              ? { rejectUnauthorized: false }
              : undefined,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
});

// ─────────────────────────────────────────────
// USUARIO
// ─────────────────────────────────────────────

// `nombre` es el ProfileName que manda Twilio en cada webhook: el nombre con el que el
// cliente tiene configurado su WhatsApp. Antes se ignoraba y la columna quedaba vacía,
// así que las tarjetas del panel de ventas llegaban con un número pelado en vez del
// nombre de la persona.
async function getOrCreateUsuario(telefono, nombre = null) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');
  const nombreLimpio = nombre?.trim() || null;

  const [usuarios] = await pool.query(
    'SELECT * FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  let usuario;
  if (usuarios.length > 0) {
    // El nombre se refresca si cambió (el cliente puede editarlo en su WhatsApp).
    if (nombreLimpio && nombreLimpio !== usuarios[0].nombre) {
      await pool.query(
        'UPDATE clientes_wa SET nombre = ?, last_interaction = NOW() WHERE id = ?',
        [nombreLimpio, usuarios[0].id]
      );
      usuarios[0].nombre = nombreLimpio;
    } else {
      await pool.query(
        'UPDATE clientes_wa SET last_interaction = NOW() WHERE id = ?',
        [usuarios[0].id]
      );
    }
    usuario = usuarios[0];
  } else {
    const [result] = await pool.query(
      'INSERT INTO clientes_wa (telefono, nombre, created_at, last_interaction) VALUES (?, ?, NOW(), NOW())',
      [telefonoLimpio, nombreLimpio]
    );
    const [nuevoUsuario] = await pool.query(
      'SELECT * FROM clientes_wa WHERE id = ?',
      [result.insertId]
    );
    usuario = nuevoUsuario[0];
  }

  const [estados] = await pool.query(
    'SELECT 1 FROM estado_usuario WHERE usuario_id = ?',
    [usuario.id]
  );
  if (estados.length === 0) {
    await pool.query(
      'INSERT INTO estado_usuario (usuario_id) VALUES (?)',
      [usuario.id]
    );
  }

  return usuario;
}

// ─────────────────────────────────────────────
// CONVERSACIONES
// ─────────────────────────────────────────────

async function getHistorial(telefono, limite = 12) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return [];

  const usuarioId = usuarios[0].id;

  const [mensajes] = await pool.query(
    `SELECT role, contenido FROM conversaciones 
     WHERE usuario_id = ? 
     ORDER BY id DESC LIMIT ?`,
    [usuarioId, limite]
  );

  return mensajes.reverse().map(m => ({
    role: m.role,
    content: m.contenido
  }));
}

async function addMensaje(telefono, role, contenido) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) {
    const usuario = await getOrCreateUsuario(telefono);
    await pool.query(
      'INSERT INTO conversaciones (usuario_id, role, contenido, created_at) VALUES (?, ?, ?, NOW())',
      [usuario.id, role, contenido]
    );
  } else {
    await pool.query(
      'INSERT INTO conversaciones (usuario_id, role, contenido, created_at) VALUES (?, ?, ?, NOW())',
      [usuarios[0].id, role, contenido]
    );
  }
}

// ─────────────────────────────────────────────
// ESTADO DE USUARIO
// ─────────────────────────────────────────────

async function getEstado(telefono) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) {
    return _estadoVacio();
  }

  const [estados] = await pool.query(
    'SELECT * FROM estado_usuario WHERE usuario_id = ?',
    [usuarios[0].id]
  );

  if (estados.length === 0) {
    return _estadoVacio();
  }

  const estado = estados[0];
  return {
    categoria_actual: estado.categoria_actual,
    producto_pendiente: parseJSONField(estado.producto_pendiente),
    ultimo_producto: parseJSONField(estado.ultimo_producto),
    carrito: parseJSONField(estado.carrito),
    transferido: !!estado.transferido,
    greeting_sent: !!estado.greeting_sent,
    tiene_pedido: !!estado.tiene_pedido,
    agendando_cita: !!estado.agendando_cita,
    paso_agenda: estado.paso_agenda || 0,
    datos_agenda: parseJSONField(estado.datos_agenda),
    candidatos_pendientes: parseJSONField(estado.candidatos_pendientes),
    subtipo_pendiente: parseJSONField(estado.subtipo_pendiente),
    comparacion_pendiente: parseJSONField(estado.comparacion_pendiente),
    comparacion_productos: parseJSONField(estado.comparacion_productos),
    transferencia_medida_pendiente: parseJSONField(estado.transferencia_medida_pendiente),
    ultimos_mostrados: parseJSONField(estado.ultimos_mostrados),
    transferido_at: parseJSONField(estado.transferido_at),
    perfil: parseJSONField(estado.perfil),
    resumen_conversacion: parseJSONField(estado.resumen_conversacion),
    presupuesto: estado.presupuesto || null
  };
}

function _estadoVacio() {
  return {
    categoria_actual: null,
    producto_pendiente: null,
    ultimo_producto: null,
    carrito: [],
    transferido: false,
    greeting_sent: false,
    tiene_pedido: false,
    agendando_cita: false,
    paso_agenda: 0,
    datos_agenda: null,
    candidatos_pendientes: null,
    subtipo_pendiente: null,
    comparacion_pendiente: null,
    comparacion_productos: null,
    transferencia_medida_pendiente: null,
    ultimos_mostrados: null,
    transferido_at: null,
    perfil: null,
    resumen_conversacion: null,
    presupuesto: null
  };
}

async function updateEstado(telefono, datos) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) {
    await getOrCreateUsuario(telefono);
    return updateEstado(telefono, datos);
  }

  const usuarioId = usuarios[0].id;
  const campos = [];
  const valores = [];

  const camposJSON = ['producto_pendiente', 'carrito', 'datos_agenda', 'candidatos_pendientes',
    'subtipo_pendiente', 'comparacion_pendiente', 'comparacion_productos',
    'ultimo_producto', 'transferencia_medida_pendiente', 'ultimos_mostrados', 'transferido_at',
    'perfil', 'resumen_conversacion'];

  const camposBool = ['transferido', 'greeting_sent', 'tiene_pedido', 'agendando_cita'];

  const camposDirectos = ['categoria_actual', 'paso_agenda', 'presupuesto'];

  for (const [key, val] of Object.entries(datos)) {
    if (camposJSON.includes(key)) {
      campos.push(`${key} = ?`);
      valores.push(val !== null && val !== undefined ? JSON.stringify(val) : null);
    } else if (camposBool.includes(key)) {
      campos.push(`${key} = ?`);
      valores.push(val ? 1 : 0);
    } else if (camposDirectos.includes(key)) {
      campos.push(`${key} = ?`);
      valores.push(val !== undefined ? val : null);
    }
  }

  if (campos.length === 0) return;

  valores.push(usuarioId);

  await pool.query(
    `UPDATE estado_usuario SET ${campos.join(', ')} WHERE usuario_id = ?`,
    valores
  );
}

// ─────────────────────────────────────────────
// CARRITO
// ─────────────────────────────────────────────

// `extra`: datos de la línea que no cambian su identidad, p. ej. { promocion } (la
// promoción con la que entró; el precio ya viene rebajado).
async function agregarAlCarrito(telefono, producto, precio, cantidad = 1, extra = undefined) {
  const estado = await getEstado(telefono);
  const carrito = estado.carrito || [];

  const itemExistente = carrito.find(item => item.producto === producto);
  if (itemExistente) {
    itemExistente.cantidad = (itemExistente.cantidad || 1) + cantidad;
  } else {
    carrito.push({ producto, precio, cantidad, ...(extra || {}) });
  }

  await updateEstado(telefono, { carrito });
  return true;
}

async function verCarrito(telefono) {
  const estado = await getEstado(telefono);
  return estado.carrito || [];
}

async function limpiarCarrito(telefono) {
  await updateEstado(telefono, { carrito: [] });
}

// ─────────────────────────────────────────────
// PRODUCTO PENDIENTE
// ─────────────────────────────────────────────

async function guardarProductoPendiente(telefono, producto, precio, cantidad = null) {
  await updateEstado(telefono, { producto_pendiente: { producto, precio, cantidad } });
}

async function getProductoPendiente(telefono) {
  const estado = await getEstado(telefono);
  return estado.producto_pendiente;
}

async function clearProductoPendiente(telefono) {
  await updateEstado(telefono, { producto_pendiente: null });
}

// ─────────────────────────────────────────────
// TRANSFERENCIA Y ESTADO
// ─────────────────────────────────────────────

async function setTransferenciaMedidaPendiente(telefono, producto) {
  await updateEstado(telefono, { transferencia_medida_pendiente: producto });
}

async function getTransferenciaMedidaPendiente(telefono) {
  const estado = await getEstado(telefono);
  return estado.transferencia_medida_pendiente;
}

async function clearTransferenciaMedidaPendiente(telefono) {
  await updateEstado(telefono, { transferencia_medida_pendiente: null });
}

async function estaTransferida(telefono) {
  const estado = await getEstado(telefono);
  return estado.transferido;
}

// true si un asesor tiene este chat TOMADO desde el panel de Redes: hay una tarjeta en
// estado 'tomada' en conversaciones_wa (tabla del sistema de ventas; este agente y
// decasa-api comparten la misma base de datos, ver RedesController::silenciarBot).
// Si la tabla no existe (BD de desarrollo) se asume que no y el bot sigue como antes.
async function tomadaPorAsesor(telefono) {
  try {
    const [rows] = await pool.query(
      "SELECT 1 FROM conversaciones_wa WHERE telefono = ? AND estado = 'tomada' LIMIT 1",
      [telefono.replace('whatsapp:', '')]
    );
    return rows.length > 0;
  } catch (e) {
    console.warn('[DB] no se pudo consultar conversaciones_wa:', e.message);
    return false;
  }
}

// true si este cliente ya tiene una solicitud de asesor sin atender en el panel (tarjeta
// 'pendiente' de tipo asesor/personalización de los últimos 3 días — el margen cubre un
// fin de semana). Sirve para no crear una tarjeta nueva cada vez que el cliente vuelve a
// pedir asesor fuera de horario mientras sigue hablando con la IA.
async function solicitudAsesorPendiente(telefono) {
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM conversaciones_wa
       WHERE telefono = ? AND estado = 'pendiente' AND tipo IN ('asesor', 'personalizacion')
         AND created_at > NOW() - INTERVAL 3 DAY
       LIMIT 1`,
      [telefono.replace('whatsapp:', '')]
    );
    return rows.length > 0;
  } catch (e) {
    console.warn('[DB] no se pudo consultar conversaciones_wa:', e.message);
    return false;
  }
}

// true si un asesor humano está atendiendo el chat AHORA MISMO: transferido y con la
// tarjeta tomada en el panel. Se consulta justo antes de que la IA envíe algo, porque
// el asesor puede pulsar "Tomar" mientras la IA todavía está generando la respuesta.
async function asesorAtendiendo(telefono) {
  const estado = await getEstado(telefono);
  if (!estado.transferido) return false;
  return tomadaPorAsesor(telefono);
}

// Registra un evento de negocio para métricas (fire-and-forget desde el caller). Se
// guarda solo el teléfono limpio, el tipo y un detalle corto — nada sensible.
async function registrarEvento(telefono, tipo, detalle = null) {
  const tel = telefono ? String(telefono).replace('whatsapp:', '') : null;
  await pool.query(
    'INSERT INTO wa_eventos (telefono, tipo, detalle) VALUES (?, ?, ?)',
    [tel, tipo, detalle ? String(detalle).substring(0, 255) : null]
  );
}

async function marcarTransferida(telefono) {
  // Se guarda el momento de la transferencia para poder detectar la reactivación:
  // cuando el asesor libera la conversación (botón "Terminar" o timeout), la IA debe
  // retomar reconociendo que el cliente ya venía siendo atendido, no arrancar de cero.
  await updateEstado(telefono, { transferido: true, transferido_at: Date.now() });
}

// Detecta si la IA está retomando una conversación que hace poco tenía un asesor.
// Devuelve true una sola vez (consume la marca) si: ya NO está transferida y la marca
// de transferencia es reciente (dentro de maxHoras). Limpia marcas viejas o ya usadas.
// No funciona con lo que el asesor escribió (en WhatsApp el asesor responde desde su
// propio número vía wa.me, así que esos mensajes no llegan a este agente), pero sí
// permite retomar con contexto sin repetir el saludo largo.
// Devuelve null si no hay reactivación que anunciar, o { atendido } indicando si un
// asesor llegó a tomar el chat. Importa distinguirlo: cuando nadie tomó la tarjeta y la
// red de seguridad la liberó, preguntarle "¿cómo quedaste con el asesor?" es absurdo —
// nunca habló con nadie y lo que toca es disculparse por la demora.
async function consumirReactivacionAsesor(telefono, maxHoras = 12) {
  const estado = await getEstado(telefono);
  const ts = estado.transferido_at;
  if (estado.transferido || !ts) return null;
  await updateEstado(telefono, { transferido_at: null });
  if (Date.now() - Number(ts) > maxHoras * 60 * 60 * 1000) return null;
  return { atendido: await fueAtendidaPorAsesor(telefono) };
}

// true si alguna tarjeta de este cliente llegó a estado 'tomada' o 'terminada' en los
// últimos días: es la señal de que un asesor humano sí estuvo en la conversación.
async function fueAtendidaPorAsesor(telefono, dias = 3) {
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM conversaciones_wa
       WHERE telefono = ? AND estado IN ('tomada', 'terminada')
         AND created_at > NOW() - INTERVAL ? DAY
       LIMIT 1`,
      [telefono.replace('whatsapp:', ''), dias]
    );
    return rows.length > 0;
  } catch (e) {
    console.warn('[DB] no se pudo saber si un asesor atendió:', e.message);
    return false;
  }
}

async function haEnviadoSaludo(telefono) {
  const estado = await getEstado(telefono);
  return estado.greeting_sent;
}

async function marcarSaludoEnviado(telefono) {
  await updateEstado(telefono, { greeting_sent: true });
}

// ─────────────────────────────────────────────
// CATEGORÍA Y PRODUCTO ACTIVO
// ─────────────────────────────────────────────

async function getCategoriaActual(telefono) {
  const estado = await getEstado(telefono);
  return estado.categoria_actual;
}

async function setCategoriaActual(telefono, categoria) {
  const catString = typeof categoria === 'string'
    ? categoria
    : (categoria?.nombre || categoria?.categoria || String(categoria) || null);
  await updateEstado(telefono, { categoria_actual: catString });
}

async function getUltimoProducto(telefono) {
  const estado = await getEstado(telefono);
  return estado.ultimo_producto;
}

async function setUltimoProducto(telefono, producto) {
  await updateEstado(telefono, { ultimo_producto: producto });
}

// Guarda (compacto) los productos que se le acaban de mostrar al cliente, con marca de
// tiempo, para poder resolver "esa / la segunda / la de $X" en el mensaje siguiente.
async function setUltimosMostrados(telefono, productos) {
  await updateEstado(telefono, { ultimos_mostrados: { ts: Date.now(), productos } });
}

// Devuelve la lista de productos recién mostrados si sigue vigente (maxMinutos), o null.
async function getUltimosMostrados(telefono, maxMinutos = 15) {
  const estado = await getEstado(telefono);
  const v = estado.ultimos_mostrados;
  if (!v?.ts || Date.now() - v.ts > maxMinutos * 60 * 1000) return null;
  return Array.isArray(v.productos) ? v.productos : null;
}

// ─────────────────────────────────────────────
// CANDIDATOS Y SUBTIPO
// ─────────────────────────────────────────────

async function guardarCandidatosPendientes(telefono, candidatos, mensajeOriginal) {
  await updateEstado(telefono, {
    candidatos_pendientes: { candidatos, mensajeOriginal, timestamp: Date.now() }
  });
}

async function getCandidatosPendientes(telefono) {
  const estado = await getEstado(telefono);
  return estado.candidatos_pendientes;
}

async function clearCandidatosPendientes(telefono) {
  await updateEstado(telefono, { candidatos_pendientes: null });
}

async function setSubtipoPendiente(telefono, categoriaPadre) {
  await updateEstado(telefono, {
    subtipo_pendiente: { categoriaPadre, timestamp: Date.now() }
  });
}

async function getSubtipoPendiente(telefono) {
  const estado = await getEstado(telefono);
  if (!estado.subtipo_pendiente) return null;
  const MAX_AGE_MS = 15 * 60 * 1000; // 15 min (era 10)
  if (Date.now() - estado.subtipo_pendiente.timestamp > MAX_AGE_MS) {
    await clearSubtipoPendiente(telefono);
    return null;
  }
  return estado.subtipo_pendiente;
}

async function clearSubtipoPendiente(telefono) {
  await updateEstado(telefono, { subtipo_pendiente: null });
}

// ─────────────────────────────────────────────
// COMPARACIÓN
// ─────────────────────────────────────────────

async function setComparacionPendiente(telefono, datos) {
  await updateEstado(telefono, {
    comparacion_pendiente: { ...datos, timestamp: Date.now() }
  });
}

async function getComparacionPendiente(telefono) {
  const estado = await getEstado(telefono);
  if (!estado.comparacion_pendiente) return null;
  const MAX_AGE_MS = 15 * 60 * 1000;
  if (Date.now() - estado.comparacion_pendiente.timestamp > MAX_AGE_MS) {
    await clearComparacionPendiente(telefono);
    return null;
  }
  return estado.comparacion_pendiente;
}

async function clearComparacionPendiente(telefono) {
  await updateEstado(telefono, { comparacion_pendiente: null });
}

async function setComparacionProductos(telefono, productos) {
  await updateEstado(telefono, {
    comparacion_productos: { items: productos, timestamp: Date.now() }
  });
}

async function getComparacionProductos(telefono) {
  const estado = await getEstado(telefono);
  const comp = estado.comparacion_productos;
  if (!comp) return null;
  // Compatible con formato anterior (array directo) y nuevo (objeto con timestamp)
  if (Array.isArray(comp)) return comp;
  const MAX_AGE_MS = 15 * 60 * 1000;
  if (Date.now() - (comp.timestamp || 0) > MAX_AGE_MS) {
    await clearComparacionProductos(telefono);
    return null;
  }
  return comp.items || null;
}

async function clearComparacionProductos(telefono) {
  await updateEstado(telefono, { comparacion_productos: null });
}

// ─────────────────────────────────────────────
// PEDIDOS
// ─────────────────────────────────────────────

async function guardarPedido(telefono, producto, precio, cantidad = 1) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return false;

  await pool.query(
    'INSERT INTO pedidos (usuario_id, producto, precio, cantidad) VALUES (?, ?, ?, ?)',
    [usuarios[0].id, producto, precio, cantidad]
  );

  return true;
}

async function getPedidos(telefono) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return [];

  const [pedidos] = await pool.query(
    'SELECT producto, precio, cantidad, estado, created_at FROM pedidos WHERE usuario_id = ? ORDER BY created_at DESC',
    [usuarios[0].id]
  );

  return pedidos;
}

async function tienePedido(telefono) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return false;

  const [estados] = await pool.query(
    'SELECT tiene_pedido FROM estado_usuario WHERE usuario_id = ?',
    [usuarios[0].id]
  );

  if (estados.length === 0) return false;
  return !!estados[0].tiene_pedido;
}

async function marcarPedidoConfirmado(telefono) {
  await updateEstado(telefono, { tiene_pedido: true });
}

// ─────────────────────────────────────────────
// AGENDACIÓN
// ─────────────────────────────────────────────

async function iniciarAgendacion(telefono) {
  await updateEstado(telefono, {
    agendando_cita: true,
    paso_agenda: 1,
    datos_agenda: { nombre: '', ubicacion: null, dia: '', hora: '', razon: '', esSabado: false }
  });
}

async function cancelarAgendacion(telefono) {
  await updateEstado(telefono, {
    agendando_cita: false,
    paso_agenda: 0,
    datos_agenda: null
  });
}

async function getEstaAgendando(telefono) {
  const estado = await getEstado(telefono);
  return !!estado.agendando_cita;
}

async function getPasoAgendacion(telefono) {
  const estado = await getEstado(telefono);
  return estado.paso_agenda || 0;
}

async function setPasoAgendacion(telefono, paso) {
  await updateEstado(telefono, { paso_agenda: paso });
}

async function getDatosAgendacion(telefono) {
  const estado = await getEstado(telefono);
  return estado.datos_agenda || { nombre: '', ubicacion: null, dia: '', hora: '', razon: '', esSabado: false };
}

async function guardarDatosAgendacion(telefono, datos) {
  await updateEstado(telefono, { datos_agenda: datos });
}

async function guardarCita(telefono, datos) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return false;

  // `fecha` (DATE) es la versión estructurada de `dia` (texto): permite ordenar,
  // detectar duplicados y que el panel de ventas la trate como fecha real.
  const [res] = await pool.query(
    `INSERT INTO citas_agentes (usuario_id, telefono, nombre, dia, fecha, hora, razon, ubicacion)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [usuarios[0].id, telefonoLimpio, datos.nombre, datos.dia, datos.fecha ?? null, datos.hora, datos.razon, datos.ubicacion]
  );

  await cancelarAgendacion(telefono);
  // El id viaja en el aviso al sistema de ventas (datos_cita.cita_agente_id): es lo que
  // enlaza esta cita con la del módulo Citas, para cancelarla después sin adivinar.
  return res.insertId || true;
}

// Citas del cliente que siguen en pie (no canceladas) de hoy en adelante, de la más
// próxima a la más lejana. Sin esto no había forma de cancelar ni de mover una cita:
// "quiero cancelar mi visita" quedaba a criterio del modelo, que como mucho transfería.
async function getCitasVigentes(telefono) {
  try {
    const [rows] = await pool.query(
      `SELECT id, nombre, dia, fecha, hora, ubicacion, razon, estado
       FROM citas_agentes
       WHERE telefono = ? AND estado <> 'cancelada'
         AND (fecha IS NULL OR fecha >= CURDATE())
       ORDER BY fecha IS NULL, fecha ASC, hora ASC`,
      [telefono.replace('whatsapp:', '')]
    );
    return rows;
  } catch (e) {
    console.warn('[DB] no se pudieron leer las citas vigentes:', e.message);
    return [];
  }
}

// Marca una cita como cancelada. Devuelve true si de verdad se canceló una fila del
// cliente (el id se valida contra su teléfono: nadie puede cancelar la cita de otro).
async function cancelarCita(telefono, citaId) {
  const [res] = await pool.query(
    "UPDATE citas_agentes SET estado = 'cancelada' WHERE id = ? AND telefono = ? AND estado <> 'cancelada'",
    [citaId, telefono.replace('whatsapp:', '')]
  );
  return res.affectedRows > 0;
}

// true si el cliente ya tiene una cita sin cancelar para esa fecha (ISO yyyy-mm-dd).
async function existeCitaPendiente(telefono, fechaIso) {
  try {
    const [rows] = await pool.query(
      `SELECT 1 FROM citas_agentes
       WHERE telefono = ? AND fecha = ? AND estado <> 'cancelada' LIMIT 1`,
      [telefono.replace('whatsapp:', ''), fechaIso]
    );
    return rows.length > 0;
  } catch (e) {
    console.warn('[DB] no se pudo comprobar cita duplicada:', e.message);
    return false;
  }
}

// ─────────────────────────────────────────────
// INACTIVIDAD Y LIMPIEZA
// ─────────────────────────────────────────────

async function limpiarConversaciones(telefono) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return false;

  await pool.query(
    'DELETE FROM conversaciones WHERE usuario_id = ?',
    [usuarios[0].id]
  );

  return true;
}

async function resetearEstadoSinPedido(telefono) {
  await updateEstado(telefono, {
    categoria_actual: null,
    producto_pendiente: null,
    carrito: [],
    transferido: false,
    greeting_sent: false,
    tiene_pedido: false,
    agendando_cita: false,
    paso_agenda: 0,
    datos_agenda: null,
    candidatos_pendientes: null,
    subtipo_pendiente: null,
    comparacion_pendiente: null,
    comparacion_productos: null,
    transferencia_medida_pendiente: null,
    transferido_at: null
  });
}

async function verificarYLimpiarInactividad(telefono, timeoutMinutos = TIMEOUT_INACTIVIDAD_MINUTOS) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  // El diff se calcula DENTRO de MySQL (TIMESTAMPDIFF), no restando un `new Date()` de
  // Node contra una fecha ya parseada del driver: el servidor de Node corre en horario
  // de Bogotá y la sesión de MySQL en Aiven es UTC, así que comparar objetos Date de
  // ambos lados quedaba desfasado ~5 horas (el timeout "de 45 min" terminaba disparando
  // como a las 5h45).
  const [usuarios] = await pool.query(
    'SELECT id, TIMESTAMPDIFF(MINUTE, last_interaction, NOW()) AS diff_minutos FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return;

  const diffMinutos = usuarios[0].diff_minutos;

  // Si un asesor TOMÓ la conversación en el panel de Redes, no se toca nada: la IA se
  // queda callada hasta que él pulse "Terminar", sin timeout. Antes se liberaba sola
  // tras 6 h sin mensajes del cliente — contadas desde su ÚLTIMO mensaje, que "Tomar"
  // no actualiza — así que bastaba con tomar una solicitud de la noche anterior para
  // que la limpieza programada (o el primer mensaje del cliente) soltara el flag y la
  // IA se metiera en la conversación del asesor.
  //
  // Si está transferida pero nadie ha tomado la tarjeta (la IA pidió asesor y sigue
  // pendiente), queda la red de seguridad larga: el asesor puede tardar en atenderla
  // sin que eso signifique abandono, pero el cliente tampoco debe quedar mudo para
  // siempre.
  const estado = await getEstado(telefono);
  if (estado?.transferido && await tomadaPorAsesor(telefono)) return;

  // Transferida y sin que nadie tomara la tarjeta: al pasar la red de seguridad se
  // libera la IA para que el cliente no quede mudo, pero NO se le borra el carrito ni el
  // hilo — sigue siendo la misma intención de compra.
  if (estado?.transferido) {
    if (diffMinutos >= TIMEOUT_TRANSFERIDO_MINUTOS) {
      await updateEstado(telefono, { transferido: false });
      console.log(`[DB] ⏰ ${telefonoLimpio} llevaba ${diffMinutos} min esperando asesor sin que nadie la tomara → la IA retoma`);
    }
    return;
  }

  const tienePedidoConfirmado = await tienePedido(telefono);
  if (tienePedidoConfirmado) {
    console.log(`[DB] ⏭️ ${telefonoLimpio} inactivo ${diffMinutos} min pero tiene pedido confirmado`);
    return;
  }

  // Pasadas las horas del carrito, ya no es la misma compra: se descarta todo.
  if (diffMinutos >= TIMEOUT_CARRITO_HORAS * 60) {
    await limpiarConversaciones(telefono);
    await resetearEstadoSinPedido(telefono);
    console.log(`[DB] 🧹 ${telefonoLimpio} inactivo ${Math.round(diffMinutos / 60)} h → carrito e historial descartados`);
    return;
  }

  // Entre la ventana de conversación y el límite del carrito: solo se cierran los flujos
  // a medias. El carrito, el último producto y el historial se conservan.
  if (diffMinutos >= timeoutMinutos) {
    await limpiarFlujosEnCurso(telefono);
  }
}

// Cierra los flujos que quedaron a medias (agenda sin terminar, comparación pendiente,
// candidatos por elegir) sin tocar el carrito, el último producto ni el historial: si el
// cliente vuelve horas después, "sí, la quiero" no debe resolverse contra una pregunta de
// hace medio día, pero su carrito sí debe seguir ahí.
async function limpiarFlujosEnCurso(telefono) {
  await updateEstado(telefono, {
    agendando_cita: false,
    paso_agenda: 0,
    datos_agenda: null,
    candidatos_pendientes: null,
    subtipo_pendiente: null,
    comparacion_pendiente: null,
    comparacion_productos: null,
    transferencia_medida_pendiente: null,
    ultimos_mostrados: null,
  });
}

// Minutos desde el último mensaje del cliente. Sirve para avisarle al modelo de que el
// cliente vuelve tras un rato y debe retomar en vez de seguir como si nada.
async function minutosDesdeUltimaInteraccion(telefono) {
  try {
    const [rows] = await pool.query(
      'SELECT TIMESTAMPDIFF(MINUTE, last_interaction, NOW()) AS min FROM clientes_wa WHERE telefono = ?',
      [telefono.replace('whatsapp:', '')]
    );
    const min = rows[0]?.min;
    return Number.isFinite(min) ? min : null;
  } catch {
    return null;
  }
}

// Barrido de fondo del historial antiguo (el hilo ya no se borra por inactividad corta).
async function limpiarHistorialAntiguo(dias = RETENCION_HISTORIAL_DIAS) {
  try {
    const [res] = await pool.query(
      'DELETE FROM conversaciones WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)',
      [dias]
    );
    if (res.affectedRows) console.log(`[DB] limpieza historial: ${res.affectedRows} mensajes de más de ${dias} días`);
  } catch (e) {
    console.error('[DB] error limpiando historial antiguo:', e.message);
  }
}

async function actualizarLastInteraction(telefono) {
  const telefonoLimpio = telefono.replace('whatsapp:', '');

  const [usuarios] = await pool.query(
    'SELECT id FROM clientes_wa WHERE telefono = ?',
    [telefonoLimpio]
  );

  if (usuarios.length === 0) return;

  await pool.query(
    'UPDATE clientes_wa SET last_interaction = NOW() WHERE id = ?',
    [usuarios[0].id]
  );
}

async function limpiarConversacionesInactivas(timeoutMinutos = TIMEOUT_INACTIVIDAD_MINUTOS) {
  try {
    const [usuarios] = await pool.query(
      `SELECT telefono FROM clientes_wa 
       WHERE last_interaction < NOW() - INTERVAL ? MINUTE`,
      [timeoutMinutos]
    );

    for (const usuario of usuarios) {
      await verificarYLimpiarInactividad(usuario.telefono, timeoutMinutos);
    }

    if (usuarios.length > 0) {
      console.log(`[DB] 🧹 Limpieza programada: ${usuarios.length} usuarios inactivos`);
    }
  } catch (error) {
    console.error('[DB] Error en limpieza programada:', error.message);
  }
}

// ─────────────────────────────────────────────
// DEDUPLICACIÓN DURABLE DE MENSAJES DE TWILIO
// ─────────────────────────────────────────────

// Devuelve true si el SID es nuevo (hay que procesarlo), false si ya se procesó. Antes
// esto vivía solo en un Set en memoria: tras cada redeploy de Render (frecuentes), un
// reintento de Twilio volvía a procesar un mensaje ya contestado y el cliente recibía la
// respuesta dos veces. Ante un fallo de BD se prefiere procesar (arriesgar un duplicado)
// antes que perder el mensaje del cliente en silencio.
async function registrarSid(sid) {
  if (!sid) return true;
  try {
    await pool.query('INSERT INTO wa_sids_procesados (sid) VALUES (?)', [sid]);
    return true;
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return false;
    console.error('[DB] registrarSid falló, se procesa igual:', e.message);
    return true;
  }
}

// ─────────────────────────────────────────────
// GASTO EN EL MODELO, POR CLIENTE Y DÍA
// ─────────────────────────────────────────────

// Suma lo gastado en un turno y devuelve el acumulado del día. Sin esto, un solo número
// podía mandar cientos de mensajes y quemar el presupuesto de OpenAI sin que nadie lo viera
// hasta la factura.
async function registrarGasto(telefono, usd, tokensEntrada = 0, tokensSalida = 0) {
  const tel = String(telefono).replace('whatsapp:', '');
  try {
    await pool.query(
      `INSERT INTO wa_gasto_diario (telefono, dia, usd, tokens_entrada, tokens_salida, turnos)
       VALUES (?, CURDATE(), ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE
         usd = usd + VALUES(usd),
         tokens_entrada = tokens_entrada + VALUES(tokens_entrada),
         tokens_salida  = tokens_salida + VALUES(tokens_salida),
         turnos = turnos + 1`,
      [tel, Number(usd) || 0, tokensEntrada, tokensSalida]
    );
  } catch (e) {
    console.warn('[gasto] no se pudo registrar:', e.message);
  }
}

async function getGastoHoy(telefono) {
  try {
    const [rows] = await pool.query(
      'SELECT usd, turnos FROM wa_gasto_diario WHERE telefono = ? AND dia = CURDATE()',
      [String(telefono).replace('whatsapp:', '')]
    );
    return { usd: Number(rows[0]?.usd ?? 0), turnos: Number(rows[0]?.turnos ?? 0) };
  } catch (e) {
    // Ante un fallo de lectura se asume que no ha gastado: es peor dejar de atender a un
    // cliente legítimo por un problema de base de datos.
    console.warn('[gasto] no se pudo leer:', e.message);
    return { usd: 0, turnos: 0 };
  }
}

// Pedidos que confirmó el cliente en las últimas horas (eventos 'pedido'): sirve para el
// tope de pedidos por día (negocio.json → operacion.maxPedidosDiarios).
async function contarPedidosRecientes(telefono, horas = 24) {
  try {
    const [rows] = await pool.query(
      "SELECT COUNT(*) AS n FROM wa_eventos WHERE telefono = ? AND tipo = 'pedido' AND created_at > NOW() - INTERVAL ? HOUR",
      [String(telefono).replace('whatsapp:', ''), horas]
    );
    return Number(rows[0]?.n ?? 0);
  } catch (e) {
    // Ante la duda no se bloquea una venta.
    console.warn('[pedidos] no se pudieron contar:', e.message);
    return 0;
  }
}

async function limpiarGastoAntiguo(dias = 60) {
  try {
    await pool.query('DELETE FROM wa_gasto_diario WHERE dia < DATE_SUB(CURDATE(), INTERVAL ? DAY)', [dias]);
  } catch (e) {
    console.warn('[gasto] no se pudo limpiar:', e.message);
  }
}

// ─────────────────────────────────────────────
// MEMORIA DEL CLIENTE (perfil y resumen)
// ─────────────────────────────────────────────

async function getPerfil(telefono) {
  const estado = await getEstado(telefono);
  return estado.perfil ?? null;
}

async function setPerfil(telefono, perfil) {
  await updateEstado(telefono, { perfil });
}

async function getResumenConversacion(telefono) {
  const estado = await getEstado(telefono);
  return estado.resumen_conversacion ?? null;
}

async function setResumenConversacion(telefono, resumen) {
  await updateEstado(telefono, { resumen_conversacion: resumen });
}

// ─────────────────────────────────────────────
// SEGUIMIENTOS (mensajes por iniciativa del agente)
// ─────────────────────────────────────────────

// Programa un seguimiento. Uno solo por (cliente, tipo, referencia): si ya había uno
// pendiente, se ACTUALIZA con los datos y la hora nuevos en vez de crear otro. Así el
// carrito abandonado habla del último producto que agregó, no del primero (antes se
// conservaba el viejo). Si el anterior ya se envió o se descartó, este lo reemplaza.
// La referencia nunca debe ser NULL para los de "uno por cliente" (carrito, interés): en
// MySQL dos NULL no chocan en un índice único y cada llamada creaba una fila nueva.
async function programarSeguimiento({ destinatario, tipo, referencia = null, cuando, datos = {} }) {
  const tel = String(destinatario).replace('whatsapp:', '');
  const [res] = await pool.query(
    `INSERT INTO wa_seguimientos (telefono, tipo, referencia, datos, programado_para, estado, posposiciones)
     VALUES (?, ?, ?, ?, ?, 'pendiente', 0)
     ON DUPLICATE KEY UPDATE
       posposiciones   = IF(estado = 'pendiente', posposiciones, 0),
       datos           = VALUES(datos),
       programado_para = VALUES(programado_para),
       estado          = 'pendiente'`,
    [tel, tipo, referencia, JSON.stringify(datos), new Date(cuando)]
  );
  return res.affectedRows > 0;
}

async function getSeguimientosPendientes(limite = 20) {
  const [rows] = await pool.query(
    `SELECT id, telefono AS destinatario, tipo, referencia, datos, posposiciones
     FROM wa_seguimientos
     WHERE estado = 'pendiente' AND programado_para <= NOW()
     ORDER BY programado_para ASC LIMIT ?`,
    [limite]
  );
  return rows;
}

async function marcarSeguimiento(id, estado, motivo = null) {
  await pool.query(
    'UPDATE wa_seguimientos SET estado = ?, motivo = ? WHERE id = ?',
    [estado, motivo ? String(motivo).substring(0, 120) : null, id]
  );
}

async function posponerSeguimiento(id, minutos) {
  await pool.query(
    `UPDATE wa_seguimientos
     SET programado_para = DATE_ADD(NOW(), INTERVAL ? MINUTE), posposiciones = posposiciones + 1
     WHERE id = ?`,
    [minutos, id]
  );
}

// Cancela los pendientes cuando el motivo desaparece (la cita se canceló, el carrito se
// confirmó). Lo ya enviado no se toca.
async function cancelarSeguimientos({ destinatario, tipo = null, referencia = null }) {
  const tel = String(destinatario).replace('whatsapp:', '');
  const condiciones = ['telefono = ?', "estado = 'pendiente'"];
  const valores = [tel];
  if (tipo)       { condiciones.push('tipo = ?');       valores.push(tipo); }
  if (referencia) { condiciones.push('referencia = ?'); valores.push(String(referencia)); }
  const [res] = await pool.query(
    `UPDATE wa_seguimientos SET estado = 'descartado', motivo = 'cancelado' WHERE ${condiciones.join(' AND ')}`,
    valores
  );
  return res.affectedRows;
}

// ─────────────────────────────────────────────
// MÉTRICAS DE NEGOCIO
// ─────────────────────────────────────────────

// El embudo del agente en los últimos N días. Mismo formato que el del agente de
// Instagram, para poder sumarlos en un panel único: conversaciones → productos vistos →
// carritos → pedidos, más citas, transferencias y consultas que no se pudieron resolver.
async function getMetricas(dias = 30) {
  const [totales] = await pool.query(
    `SELECT tipo, COUNT(*) AS n FROM wa_eventos
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY tipo`,
    [dias]
  );
  const [topProductos] = await pool.query(
    `SELECT detalle AS nombre, COUNT(*) AS veces FROM wa_eventos
     WHERE tipo = 'producto_visto' AND detalle IS NOT NULL
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY detalle ORDER BY veces DESC LIMIT 10`,
    [dias]
  );
  const [topBusquedas] = await pool.query(
    `SELECT detalle AS termino, COUNT(*) AS veces FROM wa_eventos
     WHERE tipo = 'busqueda' AND detalle IS NOT NULL
       AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
     GROUP BY detalle ORDER BY veces DESC LIMIT 10`,
    [dias]
  );
  const [clientes] = await pool.query(
    `SELECT COUNT(DISTINCT telefono) AS n FROM wa_eventos
     WHERE created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)`,
    [dias]
  );

  const totalesObj = {};
  for (const r of totales) totalesObj[r.tipo] = r.n;
  const conversaciones = totalesObj.conversacion ?? 0;
  const pedidos        = totalesObj.pedido ?? 0;
  const transferencias = totalesObj.transferencia ?? 0;

  return {
    canal: 'whatsapp',
    dias,
    clientes_unicos: clientes[0].n,
    totales: totalesObj,
    tasa_conversion:     conversaciones ? +(pedidos / conversaciones * 100).toFixed(1) : 0,
    // Cuántas conversaciones acaban en manos de una persona: si sube mucho, el agente
    // está dejando de resolver cosas que antes resolvía.
    tasa_transferencia:  conversaciones ? +(transferencias / conversaciones * 100).toFixed(1) : 0,
    top_productos: topProductos,
    top_busquedas: topBusquedas,
  };
}

// ─────────────────────────────────────────────
// SEÑALES DE VIDA (las usa core/vigilancia.js)
// ─────────────────────────────────────────────

// Conversaciones iniciadas en las últimas N horas. Si esto es 0 en pleno horario de
// atención, algo se rompió sin avisar (webhook caído, número desconectado...).
async function contarConversacionesRecientes(horas = 2) {
  const [rows] = await pool.query(
    "SELECT COUNT(*) AS n FROM wa_eventos WHERE tipo = 'conversacion' AND created_at >= NOW() - INTERVAL ? HOUR",
    [horas]
  );
  return rows[0]?.n ?? 0;
}

// Último mensaje de un CLIENTE (no de Elena). La vigilancia avisa si pasan varios días
// hábiles sin ninguno: del 3 de noviembre al 9 de diciembre de 2026 no llegó nada y nadie
// se enteró.
async function ultimaActividadClientes() {
  const [rows] = await pool.query("SELECT MAX(created_at) AS t FROM conversaciones WHERE role = 'user'");
  return rows[0]?.t ?? null;
}

// Líneas del resumen de los lunes (últimos 7 días). Las tarjetas de Redes de WhatsApp son
// las que no empiezan por ig_ (el teléfono de Instagram es ig_<psid>).
async function resumenSemana() {
  const [[c]] = await pool.query(
    "SELECT COUNT(DISTINCT usuario_id) AS clientes, COUNT(*) AS mensajes FROM conversaciones WHERE role = 'user' AND created_at > NOW() - INTERVAL 7 DAY");
  const [[t]] = await pool.query(
    "SELECT COUNT(*) AS n, SUM(estado = 'pendiente') AS sin_tomar FROM conversaciones_wa WHERE telefono NOT LIKE 'ig\\_%' AND created_at > NOW() - INTERVAL 7 DAY");
  const [[p]] = await pool.query("SELECT COUNT(*) AS n FROM pedidos WHERE created_at > NOW() - INTERVAL 7 DAY");
  const [[k]] = await pool.query("SELECT COUNT(*) AS n FROM citas_agentes WHERE created_at > NOW() - INTERVAL 7 DAY");
  const n = v => Number(v ?? 0);
  return [
    `Clientes que escribieron: ${n(c.clientes)} (${n(c.mensajes)} mensajes)`,
    `Tarjetas enviadas a Redes: ${n(t.n)}${n(t.sin_tomar) ? ` (${n(t.sin_tomar)} siguen sin tomar)` : ''}`,
    `Pedidos armados con Elena: ${n(p.n)} · Citas: ${n(k.n)}`,
  ];
}

// Notificaciones al sistema de ventas que llevan varios intentos sin lograr entregarse:
// son pedidos, citas y solicitudes de asesor que el equipo no está viendo.
async function contarNotificacionesAtascadas(minIntentos = 3) {
  const [rows] = await pool.query(
    'SELECT COUNT(*) AS n FROM wa_notificaciones_pendientes WHERE intentos >= ?',
    [minIntentos]
  );
  return rows[0]?.n ?? 0;
}

// ── Mensajes de Elena (ver la migración wa-2026-10-29-mensajes-enviados) ─────────────

// Nunca lanza: perder esto solo quita contexto cuando el cliente responde a una foto.
async function registrarMensajeEnviado({ sid, telefono, producto = null, imagenUrl = null, texto = null }) {
  if (!sid || !telefono) return;
  try {
    await pool.query(
      'INSERT IGNORE INTO wa_mensajes_enviados (sid, telefono, producto, imagen_url, texto) VALUES (?, ?, ?, ?, ?)',
      [String(sid), String(telefono), producto?.substring(0, 255) ?? null, imagenUrl ?? null, texto?.substring(0, 600) ?? null]
    );
  } catch (e) {
    console.warn('[DB] no se pudo registrar el mensaje enviado:', e.message);
  }
}

// El mensaje de Elena con ese SID, solo si se le mandó a ESE cliente (un SID ajeno no
// debe revelar lo que se le envió a otro). null si no está.
async function getMensajeEnviado(sid, telefono) {
  try {
    const [rows] = await pool.query(
      'SELECT producto, imagen_url, texto FROM wa_mensajes_enviados WHERE sid = ? AND telefono = ?',
      [String(sid), String(telefono)]
    );
    return rows[0] ?? null;
  } catch (e) {
    console.warn('[DB] no se pudo leer el mensaje enviado:', e.message);
    return null;
  }
}

async function purgarMensajesEnviados(dias = 30) {
  const [r] = await pool.query('DELETE FROM wa_mensajes_enviados WHERE creado < NOW() - INTERVAL ? DAY', [dias]);
  return r?.affectedRows ?? 0;
}

async function limpiarSidsAntiguos(dias = 2) {
  try {
    const [res] = await pool.query(
      'DELETE FROM wa_sids_procesados WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)', [dias]
    );
    if (res.affectedRows) console.log(`[DB] limpieza sids: ${res.affectedRows} eliminados`);
  } catch (e) {
    console.error('[DB] error limpiando sids:', e.message);
  }
}

// ─────────────────────────────────────────────
// HASH DE IMÁGENES DE PRODUCTOS
// ─────────────────────────────────────────────

async function getHashesProductos() {
  const [rows] = await pool.query(
    'SELECT producto_nombre, imagen_url, hash FROM producto_imagen_hash'
  );
  return rows;
}

async function upsertHashProducto(nombre, imagenUrl, hash) {
  await pool.query(
    `INSERT INTO producto_imagen_hash (producto_nombre, imagen_url, hash) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE imagen_url = VALUES(imagen_url), hash = VALUES(hash)`,
    [nombre, imagenUrl, hash]
  );
}

// Nombre con el que el cliente tiene configurado su WhatsApp, para que las
// notificaciones al panel de ventas no lleguen solo con el número.
async function getNombreCliente(telefono) {
  try {
    const [rows] = await pool.query(
      'SELECT nombre FROM clientes_wa WHERE telefono = ?',
      [telefono.replace('whatsapp:', '')]
    );
    return rows[0]?.nombre || null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────
// COLA DE NOTIFICACIONES PENDIENTES
// ─────────────────────────────────────────────

// Guarda una notificación al sistema de ventas que no se pudo entregar, para que el
// worker la reintente. El primer reintento va con un minuto de retraso: si la API está
// reiniciando, ya habrá vuelto.
async function encolarNotificacion(telefono, tipo, payload, retrasoSegundos = 60) {
  await pool.query(
    `INSERT INTO wa_notificaciones_pendientes (telefono, tipo, payload, proximo_envio)
     VALUES (?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))`,
    [telefono, tipo, JSON.stringify(payload), retrasoSegundos]
  );
}

async function getNotificacionesPendientes(limite = 10) {
  const [rows] = await pool.query(
    `SELECT id, telefono, tipo, payload, intentos FROM wa_notificaciones_pendientes
     WHERE proximo_envio <= NOW() ORDER BY proximo_envio ASC LIMIT ?`,
    [limite]
  );
  return rows.map(r => ({ ...r, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload }));
}

async function eliminarNotificacion(id) {
  await pool.query('DELETE FROM wa_notificaciones_pendientes WHERE id = ?', [id]);
}

// Backoff exponencial entre reintentos: 2, 4, 8, 16... minutos, con tope en 2 horas.
async function reprogramarNotificacion(id, intentos, error) {
  const minutos = Math.min(2 ** intentos, 120);
  await pool.query(
    `UPDATE wa_notificaciones_pendientes
     SET intentos = ?, ultimo_error = ?, proximo_envio = DATE_ADD(NOW(), INTERVAL ? MINUTE)
     WHERE id = ?`,
    [intentos, String(error).substring(0, 500), minutos, id]
  );
}

// ─────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────

module.exports = {
  pool,
  getHashesProductos,
  upsertHashProducto,
  getNombreCliente,
  encolarNotificacion,
  getNotificacionesPendientes,
  eliminarNotificacion,
  reprogramarNotificacion,
  getOrCreateUsuario,
  getHistorial,
  addMensaje,
  getEstado,
  updateEstado,
  agregarAlCarrito,
  verCarrito,
  limpiarCarrito,
  guardarProductoPendiente,
  getProductoPendiente,
  clearProductoPendiente,
  estaTransferida,
  tomadaPorAsesor,
  solicitudAsesorPendiente,
  asesorAtendiendo,
  marcarTransferida,
  consumirReactivacionAsesor,
  fueAtendidaPorAsesor,
  limpiarFlujosEnCurso,
  minutosDesdeUltimaInteraccion,
  limpiarHistorialAntiguo,
  registrarSid,
  registrarGasto,
  getGastoHoy,
  limpiarGastoAntiguo,
  contarPedidosRecientes,
  getPerfil,
  setPerfil,
  getResumenConversacion,
  setResumenConversacion,
  getMetricas,
  programarSeguimiento,
  getSeguimientosPendientes,
  marcarSeguimiento,
  posponerSeguimiento,
  cancelarSeguimientos,
  ultimaActividadClientes,
  resumenSemana,
  contarConversacionesRecientes,
  contarNotificacionesAtascadas,
  limpiarSidsAntiguos,
  registrarMensajeEnviado,
  getMensajeEnviado,
  purgarMensajesEnviados,
  VENTANA_CONVERSACION_MINUTOS,
  TIMEOUT_CARRITO_HORAS,
  registrarEvento,
  haEnviadoSaludo,
  marcarSaludoEnviado,
  getCategoriaActual,
  setCategoriaActual,
  getUltimoProducto,
  setUltimoProducto,
  setUltimosMostrados,
  getUltimosMostrados,
  guardarPedido,
  getPedidos,
  limpiarConversaciones,
  tienePedido,
  marcarPedidoConfirmado,
  resetearEstadoSinPedido,
  verificarYLimpiarInactividad,
  actualizarLastInteraction,
  iniciarAgendacion,
  cancelarAgendacion,
  getEstaAgendando,
  getPasoAgendacion,
  setPasoAgendacion,
  getDatosAgendacion,
  guardarDatosAgendacion,
  guardarCita,
  existeCitaPendiente,
  getCitasVigentes,
  cancelarCita,
  limpiarConversacionesInactivas,
  setTransferenciaMedidaPendiente,
  getTransferenciaMedidaPendiente,
  clearTransferenciaMedidaPendiente,
  guardarCandidatosPendientes,
  getCandidatosPendientes,
  clearCandidatosPendientes,
  setSubtipoPendiente,
  getSubtipoPendiente,
  clearSubtipoPendiente,
  setComparacionPendiente,
  getComparacionPendiente,
  clearComparacionPendiente,
  setComparacionProductos,
  getComparacionProductos,
  clearComparacionProductos,
  getInventarioFromDB,
  consultarStock
};

// ─────────────────────────────────────────────
// INVENTARIO DESDE BD
// ─────────────────────────────────────────────

// Mapa de categorías crudas de la BD a las claves canónicas, y sus nombres legibles:
// ambos vienen de negocio.json (mapaCategoriasBD y categorias).
const SUBCATEGORIA_KEY_MAP = negocio.mapaCategoriasBD;
const NOMBRES_CATEGORIA    = negocio.CATEGORIAS;

function formatearPrecioFromDB(n) {
  return '$' + parseInt(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// Unidades LIBRES por tienda: disponible − reservada, la misma cuenta que usa el sistema
// de ventas (CotizacionController, DevolucionController). Antes se miraba solo
// cantidad_disponible y el agente decía "hay en tienda" de piezas que ya estaban
// apartadas para la orden de otro cliente. Se sigue llamando cantidad_disponible para
// no cambiar a quien lo usa.
async function consultarStock(nombreProducto) {
  const like = `%${nombreProducto}%`;
  const [rows] = await pool.query(
    `SELECT t.nombre AS tienda, t.es_fabrica,
            (i.cantidad_disponible - COALESCE(i.cantidad_reservada, 0)) AS cantidad_disponible
     FROM inventario i
     JOIN productos p ON i.producto_id = p.id
     JOIN tiendas t   ON i.tienda_id   = t.id
     WHERE p.nombre LIKE ? AND p.activo = 1 AND t.activa = 1
       AND i.cantidad_disponible - COALESCE(i.cantidad_reservada, 0) > 0
     ORDER BY t.es_fabrica ASC, t.nombre ASC`,
    [like]
  );
  return rows;
}

// Unidades libres por producto (disponible − reservada) sumando las sedes activas, la
// misma cuenta de consultarStock. La usa la regla del descuento: el 5 % por efectivo o
// transferencia solo aplica a lo que hay en existencia (dueño, 2026-10-20). Si la consulta
// falla se devuelve null y el agente no ofrece la cifra con descuento.
// Promociones del sistema de ventas (Inventario → Promociones) que están encendidas y no
// han terminado, agrupadas por producto, con los nombres de sus tiendas activas. La fecha
// de hoy se mira al usarlas (core/promociones.js), no aquí. Si la tabla no existe (la
// migración no ha corrido) o la consulta falla, no hay promociones: se vende a precio de
// lista, como hace Nueva orden cuando no puede leerlas.
// Qué rebaja cada una sale de `promocion_productos` (varios productos por promoción desde
// 2026-10-28); antes se leían las columnas viejas y solo se veía el primer producto.
// Desde 2026-12-10 también a qué aplica cada una (existencia, pieza con cupo, todo, fabricar).
async function getPromocionesPorProducto() {
  const P = require('./promociones');
  try {
    let rows;
    try {
      [rows] = await pool.query(P.sqlPromociones(true));
    } catch (e) {
      if (e.code !== 'ER_BAD_FIELD_ERROR') throw e;
      // Base sin las columnas de alcance todavía: como antes (solo existencia).
      [rows] = await pool.query(P.sqlPromociones(false));
    }
    let objetivos = null;
    if (rows.length) {
      try {
        [objetivos] = await pool.query(
          `SELECT promocion_id, producto_id, config_id, variante_id, sin_versiones
           FROM promocion_productos WHERE promocion_id IN (?) ORDER BY id`,
          [rows.map(r => r.id)]
        );
      } catch (e) {
        console.warn('[inventario] sin promocion_productos: cada promoción con su primer producto:', e.message);
      }
    }
    return require('./promociones').repartirPorProducto(rows, objetivos);
  } catch (e) {
    console.warn('[inventario] no se pudieron leer las promociones:', e.message);
    return new Map();
  }
}

async function getExistenciasPorProducto() {
  try {
    const [rows] = await pool.query(
      `SELECT i.producto_id,
              SUM(GREATEST(i.cantidad_disponible - COALESCE(i.cantidad_reservada, 0), 0)) AS libres
       FROM inventario i
       JOIN tiendas t ON i.tienda_id = t.id
       WHERE t.activa = 1
       GROUP BY i.producto_id`
    );
    return new Map(rows.map(r => [r.producto_id, Number(r.libres) || 0]));
  } catch (e) {
    console.warn('[inventario] no se pudieron leer las existencias:', e.message);
    return null;
  }
}

async function getInventarioFromDB() {
  let rows;
  try {
    // Esquema Laravel: precio_base, foto_url, categoria
    [rows] = await pool.query(
      `SELECT id,
              nombre,
              precio_base AS precio,
              foto_url    AS imagen,
              foto_url_2  AS imagen2,
              medidas, material,
              categoria   AS subcategoria,
              descripcion,
              piezas_por_juego AS piezasPorJuego,
              precio_pieza     AS precioPieza
       FROM productos
       WHERE activo = 1
       ORDER BY categoria, nombre`
    );
  } catch {
    // Fallback: esquema anterior del agente (precio, imagen, subcategoria)
    [rows] = await pool.query(
      `SELECT nombre, precio, imagen, medidas, material, subcategoria
       FROM productos
       WHERE activo IS NULL OR activo = 1
       ORDER BY subcategoria, nombre`
    );
  }

  const variantesPorProducto = await getVariantesPorProducto();
  const existencias = await getExistenciasPorProducto();
  const promociones = await getPromocionesPorProducto();

  const inventario = {};
  for (const row of rows) {
    const key = SUBCATEGORIA_KEY_MAP[row.subcategoria] || row.subcategoria;
    if (!inventario[key]) {
      inventario[key] = { nombre: NOMBRES_CATEGORIA[key] || key, productos: [] };
    }
    inventario[key].productos.push({
      nombre:   row.nombre,
      medidas:  row.medidas || '',
      material: row.material || '',
      precio:   formatearPrecioFromDB(row.precio),
      imagen:   row.imagen || '',
      // La foto adicional de Inventario. Se leía en el SELECT pero no pasaba al producto:
      // enviar_foto nunca mandaba la segunda por WhatsApp (en Instagram sí). 2026-10-30.
      imagen2:  row.imagen2 || null,
      descripcion: row.descripcion || '',
      // Venta por juego (ver precio-variantes.js → infoVentaPorJuego).
      piezasPorJuego: row.piezasPorJuego ?? null,
      precioPieza:    row.precioPieza ?? null,
      variantes: variantesPorProducto.get(row.id) ?? [],
      // null = no se sabe (ver getExistenciasPorProducto); 0 = se fabrica sobre pedido.
      existencias: existencias && row.id != null ? (existencias.get(row.id) ?? 0) : null,
      promociones: promociones.get(row.id) ?? []
    });
  }
  return inventario;
}

// ─────────────────────────────────────────────
// VARIANTES DE PRODUCTO
// ─────────────────────────────────────────────

// Un mismo producto puede venderse en varias medidas/acabados con PRECIOS DISTINTOS.
// Sin esto los agentes cotizaban siempre el precio_base: para el COLCHON SOPHIA decían
// $760.000 cuando la medida de 1.40 vale $960.000, comprometiendo un precio por debajo
// del real, y para la CAMA CHOCOLATINA cotizaban $500.000 de más.
//
// Hay dos mecanismos en la base de datos, sin solaparse entre sí:
//
//   1. producto_variante_configs — el actual (45 productos). Enlaza producto con un
//      tipo de variante ("Cama Miami medidas", "Puestos") y sus opciones ("1.60",
//      "4 pts"). OJO con el nombre de la columna: `precio_adicional` NO es un
//      incremento sobre el precio base, es el PRECIO ABSOLUTO de esa variante; cuando
//      vale 0 se usa el precio_base. Así lo calcula el sistema de ventas en
//      NuevaOrdenView.vue (`precioAdicional > 0 ? precioAdicional : precio_base`), y
//      por eso hay opciones más baratas que el precio base.
//
//   2. producto_variantes — la tabla anterior (solo los 3 colchones para precios), con
//      la medida y su precio absoluto en `precio_variante`. Esa misma tabla guarda
//      además variantes de TELA sin precio (marca/color), que aquí se ignoran porque
//      no cambian cuánto cuesta el producto.
//
// `afecta_precio = 0` marca variantes cosméticas (p.ej. color del mantel): son opciones
// reales que conviene ofrecer, pero todas cuestan lo mismo.
async function getVariantesPorProducto() {
  const mapa = new Map();
  try {
    const [rows] = await pool.query(`
      SELECT cfg.producto_id                                   AS producto_id,
             o.nombre                                          AS etiqueta,
             CASE WHEN cfg.precio_adicional > 0
                  THEN cfg.precio_adicional
                  ELSE p.precio_base END                       AS precio,
             tv.nombre                                         AS tipo,
             tv.afecta_precio                                  AS afecta_precio,
             CASE WHEN cfg.precio_adicional > 0 THEN 1 ELSE 0 END AS precio_propio,
             cfg.id                                            AS config_id,
             NULL                                              AS variante_id
      FROM producto_variante_configs cfg
      JOIN productos p              ON p.id  = cfg.producto_id AND p.activo = 1
      JOIN tipos_variante tv        ON tv.id = cfg.tipo_variante_id AND tv.activo = 1
      JOIN tipo_variante_opciones o ON o.id  = cfg.opcion_id   AND o.activo = 1

      UNION ALL

      SELECT v.producto_id, v.medida, v.precio_variante, 'Medidas', 1, 1, NULL, v.id
      FROM producto_variantes v
      JOIN productos p ON p.id = v.producto_id AND p.activo = 1
      WHERE v.activo = 1
        AND v.precio_variante IS NOT NULL
        AND v.medida IS NOT NULL
    `);

    for (const r of rows) {
      if (!mapa.has(r.producto_id)) mapa.set(r.producto_id, []);
      mapa.get(r.producto_id).push({
        etiqueta: String(r.etiqueta ?? '').trim(),
        precio:   Number(r.precio ?? 0),
        tipo:     r.tipo ?? 'Opciones',
        afectaPrecio: Number(r.afecta_precio ?? 0) === 1,
        // precio_adicional > 0: esta opción tiene precio propio (ver precio-variantes.js).
        precioPropio: Number(r.precio_propio ?? 1) === 1,
        // A qué apunta una promoción de esta opción o tela (core/promociones.js).
        configId:   r.config_id ?? null,
        varianteId: r.variante_id ?? null,
      });;
    }

    // De menor a mayor precio: al cliente se le muestra "desde X" y así la lista queda
    // en el orden en que la va a leer.
    for (const lista of mapa.values()) lista.sort((a, b) => a.precio - b.precio);

    // Piezas del juego por OPCIÓN (migración piezas_por_juego_por_opcion, 2026-10-08): una
    // opción puede ser "juego de 6" aunque el producto sea de 4. Va en una consulta
    // APARTE a propósito: si la columna no existe todavía, la de arriba —la de los
    // precios— no puede caerse con ella.
    try {
      const [piezas] = await pool.query(`
        SELECT cfg.producto_id, o.nombre AS etiqueta, cfg.piezas_por_juego AS piezas
        FROM producto_variante_configs cfg
        JOIN tipo_variante_opciones o ON o.id = cfg.opcion_id
        WHERE cfg.piezas_por_juego > 1
      `);
      for (const p of piezas) {
        const v = (mapa.get(p.producto_id) ?? []).find(x => x.etiqueta === String(p.etiqueta ?? '').trim());
        if (v) v.piezasPorJuego = Number(p.piezas);
      }
    } catch {
      // Sin la columna: cada opción usa las piezas del producto.
    }
  } catch (e) {
    // Si las tablas de variantes no existen (BD antigua), se sigue con precio único.
    console.warn('[VARIANTES] no se pudieron cargar:', e.message);
  }
  return mapa;
}
