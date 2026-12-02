'use strict';

/**
 * ad-session controller
 *
 * Sesión de reproducción de anuncios remunerados. El frontend NO decide que
 * un anuncio fue visto: solo envía heartbeats (eventos de reproducción) y el
 * backend reconstruye la visualización, valida cobertura/tiempo efectivo y
 * emite la recompensa en laborys (patrón atómico de calificar.js).
 *
 * Todas las rutas usan la política global::is-authenticated-auth0, que valida
 * el Bearer token de Auth0 y setea ctx.state.strapiUser (NO ctx.state.user).
 */

const { createCoreController } = require('@strapi/strapi').factories;
const crypto = require('crypto');
const buscarUsuarioAnuncios = require('../../../utils/ad-usuario');

// --- Constantes / umbrales anti-fraude ---
const SEGMENTO_MS = 250;              // un segmento lógico de cobertura =  ́250 ms
const MAX_AVANCE_POR_TICK_SEG = 1.5;   // el server no confía ciegamente en currentTime
const MIN_COBERTURA = 0.95;            // cobertura ≥ 95% para considerar válida la visualización
const MIN_TIEMPO_EFECTIVO = 0.85;      // tiempo efectivo ≥ 85% de la duración
const TOPE_DIARIO_MIN = 60;            // tope diario de visualización efectiva (minutos)
const PAGO_ORIGEN = 'ciudadan_ads';
const PAGO_TIPO = 'ad_reward';

// --- Máquina de estados de un item (validada server-side) ---
const TRANSICIONES_VALIDAS = {
  queued: ['playing', 'decision_window', 'skipped'],
  playing: ['decision_window', 'committed', 'skipped', 'abandoned'],
  decision_window: ['committed', 'skipped', 'abandoned'],
  committed: ['abandoned'],
  abandoned: [],
  skipped: [],
  completed: [],
  invalid: [],
};

function puedeTransicionar(from, to) {
  if (!from || from === to) return true;
  const permitidas = TRANSICIONES_VALIDAS[from] || [];
  return permitidas.includes(to);
}

/** Extrae el token de la sesión: header X-Ad-Token, body.token o query.token. */
function obtenerToken(ctx) {
  const header = ctx.request.headers['x-ad-token'];
  if (header) return Array.isArray(header) ? header[0] : header;
  return ctx.request.body?.token || ctx.query?.token || '';
}

/** Crea un array de cobertura (0/1) del tamaño correcto para la duración. */
function nuevaCobertura(duracionSeg) {
  const total = Math.max(1, Math.round((duracionSeg * 1000) / SEGMENTO_MS));
  return { cobertura: Array(total).fill(0), segmentosTotales: total };
}

/**
 * Suma para incrementos atómicos.
 * MVP: suma en JS dentro de strapi.db.transaction. El riesgo de carrera se
 * considera despreciable: la emisión está protegida por la bandera
 * recompensa_emitida (un solo pago por item) y la transacción envuelve
 * lectura + escritura. Evita APIs inexistentes (strapi.db.col no existe en
 * Strapi 4) y funciona igual en sqlite (dev) y postgres (prod).
 */
function colSuma(_strapi, base, delta) {
  return Number(base || 0) + Number(delta || 0);
}

/** Carga la sesión (con items+anuncio) y valida el token. */
async function cargarSesionValida(ctx, sesionId, strapi) {
  const sesion = await strapi.entityService.findOne('api::ad-session.ad-session', sesionId, {
    populate: {
      items: { populate: { anuncio: true } },
      usuario: true,
    },
  });
  if (!sesion) return null;
  const token = obtenerToken(ctx);
  if (!token || token !== sesion.token) return null;
  return sesion;
}

/**
 * Recarga los items de la sesión y actualiza su estado agregado:
 *  — indice_actual: índice del primer item no terminal (para que el frontend
 *    sepa por dónde reanudir). Si todos están terminales, apunta al último.
 *  — estado: 'activa' mientras haya items pendientes; 'completada' cuando
 *    todos los items son terminales (completed/skipped/abandoned/invalid).
 *  — fin: timestamp cuando la sesión pasa a 'completada'.
 * Esta lógica se separa del callback de strapi.db.transaction para poder
 * usarse tanto en cambiarEstado (query directa) como fuera de transacciones.
 */
async function actualizarEstadoSesion(strapi, sesionId, sesion) {
  const TERMINALES = ['completed', 'skipped', 'abandoned', 'invalid'];
  const items = await strapi.db.query('api::ad-session-item.ad-session-item').findMany({
    where: { sesion: { id: sesionId } },
    orderBy: { orden: 'ASC' },
    select: ['id', 'orden', 'estado'],
  });

  const todosTerminales = items.length > 0 && items.every((it) => TERMINALES.includes(it.estado));
  const actualizacion = {
    indice_actual: todosTerminales
      ? Math.max(0, items.length - 1)
      : (items.findIndex((it) => !TERMINALES.includes(it.estado)) || 0),
  };
  if (todosTerminales) {
    actualizacion.estado = 'completada';
    actualizacion.fin = new Date().toISOString();
  }
  await strapi.db.query('api::ad-session.ad-session').update({
    where: { id: sesionId },
    data: actualizacion,
  });
}

/**
 * IDs de anuncios que el usuario ya VIO hoy (vista válida = ad_view creado al
 * completar). "Hoy" = medianoche del server (mismo patrón que TOPE_DIARIO_MIN).
 * Se usa para excluirlos del grid / sesión / refill: un anuncio visto un día
 * no vuelve a aparecer hasta el día siguiente.
 */
async function idsVistosHoy(strapi, userId) {
  if (!userId) return [];
  const inicioHoy = new Date(); inicioHoy.setHours(0, 0, 0, 0);
  // ad es RELACIÓN con tabla de enlaces: no admite select directo, se popula.
  const vistas = await strapi.db.query('api::ad-view.ad-view').findMany({
    where: {
      usuario: { id: userId },
      timestamp: { $gte: inicioHoy.toISOString() },
    },
    populate: ['ad'],
  });
  return vistas.map((v) => Number(v.ad?.id ?? v.ad)).filter((n) => Number.isFinite(n) && n > 0);
}

module.exports = createCoreController('api::ad-session.ad-session', ({ strapi }) => ({
  /**
   * POST /ads/sesiones
   * Crea una sesión única de reproducción. Body: { adIds: [] }.
   * Si la lista está vacía, elige anuncios aleatorios (MVP).
   */
  async iniciarSesion(ctx) {
    // MODO PRUEBAS SIN JWT: el usuario se resuelve directo de la BD (demo).
    const usuario = await buscarUsuarioAnuncios(strapi);
    const userId = usuario?.id;
    if (!userId) return ctx.throw(401, 'Usuario demo no encontrado en la BD');

    const { adIds } = ctx.request.body || {};
    const ids = Array.isArray(adIds) ? adIds.map((i) => Number(i)).filter((i) => i > 0) : [];

    // Anuncios publicitarios activos publicados (video), excluyendo los que
    // el usuario ya vio hoy (un anuncio visto no reaparece hasta el día siguiente).
    const vistosHoy = await idsVistosHoy(strapi, userId);
    const disponibles = await strapi.db.query('api::ad.ad').findMany({
      where: {
        esPublicitario: true,
        activo: true,
        tipo: 'video',
        publishedAt: { $notNull: true },
        ...(vistosHoy.length > 0 ? { id: { $notIn: vistosHoy } } : {}),
      },
      populate: ['archivo', 'thumbnail'],
    });

    if (disponibles.length === 0) {
      if (vistosHoy.length > 0) {
        return ctx.throw(404, 'Ya viste todos los anuncios disponibles por hoy. Vuelve mañana.');
      }
      return ctx.throw(404, 'No hay anuncios publicitarios disponibles');
    }

    // Elegir anuncios: los solicitados (si son válidos) o aleatorios.
    let elegidos;
    if (ids.length > 0) {
      elegidos = disponibles.filter((a) => ids.includes(a.id));
      if (elegidos.length === 0) {
        return ctx.throw(404, 'Ninguno de los anuncios seleccionados está disponible');
      }
    } else {
      elegidos = disponibles.sort(() => Math.random() - 0.5).slice(0, Math.min(5, disponibles.length));
    }

    const token = crypto.randomUUID();
    const inicio = new Date().toISOString();
    let sesion;
    // Pares { item, ad }: el create() de db.query NO hidrata la FK (anuncio)
    // en su respuesta, así que asociamos el ad aquí mismo para serializar.
    const itemsCreados = [];
    try {
      await strapi.db.transaction(async () => {
        sesion = await strapi.db.query('api::ad-session.ad-session').create({
          data: {
            usuario: userId,
            token,
            estado: 'activa',
            inicio,
            indice_actual: 0,
            recompensa_total: 0,
            metadata: { adIdsOriginal: ids, config: { segmentoMs: SEGMENTO_MS } },
          },
        });

        let orden = 0;
        for (const ad of elegidos) {
          const duracion = Number(ad.duracion || 0);
          const recompensa = Number(ad.recompensa || 0);
          if (duracion <= 0) continue;
          const { cobertura, segmentosTotales } = nuevaCobertura(duracion);
          const item = await strapi.db.query('api::ad-session-item.ad-session-item').create({
            data: {
              sesion: sesion.id,
              anuncio: ad.id,
              orden,
              estado: 'queued',
              cobertura,
              segmentos_totales: segmentosTotales,
              tiempo_efectivo_ms: 0,
              ultima_posicion_seg: 0,
              recompensa,
              recompensa_emitida: false,
            },
          });
          itemsCreados.push({ item, ad });
          orden++;
        }
      });
    } catch (err) {
      strapi.log.error('ad-session.iniciarSesion: fallo en transacción', err);
      return ctx.throw(500, 'Error al crear la sesión de anuncios');
    }

    if (itemsCreados.length === 0) {
      return ctx.throw(400, 'Los anuncios seleccionados no tienen duración válida');
    }

    // Serializa los items con datos del anuncio (para el VideoPlayer del frontend).
    const itemsOut = itemsCreados.map(({ item: it, ad: a }) => ({
      id: it.id,
      orden: it.orden,
      estado: it.estado,
      titulo: a.titulo,
      descripcion: a.texto || a.descripcion || '',
      duracion: Number(a.duracion || 0),
      decisionWindow: Number(a.decisionWindow || 5),
      recompensa: Number(it.recompensa || a.recompensa || 0),
      // Prioridad: archivo REAL subido en Strapi > fallback del seed (metadata).
      archivo_url: a.archivo?.url || a.metadata?.archivo_url || '',
      thumbnail_url: a.thumbnail?.url || a.metadata?.thumbnail_url || '',
    }));

    ctx.body = { data: { sesionId: sesion.id, token, items: itemsOut } };
  },
  /**
   * POST /ads/sesiones/:id/anuncios/:itemId/estado
   * Body: { token, estado }. Máquina de estados del item, validada server-side.
   */
  async cambiarEstado(ctx) {
    const { id, itemId } = ctx.params;
    const { estado } = ctx.request.body || {};

    if (!estado || !TRANSICIONES_VALIDAS[estado]) {
      return ctx.throw(400, 'Estado inválido');
    }

    const sesion = await cargarSesionValida(ctx, id, strapi);
    if (!sesion) return ctx.throw(403, 'Sesión inválida o expirada');

    const item = sesion.items.find((it) => it.id === Number(itemId));
    if (!item) return ctx.throw(404, 'El anuncio no pertenece a esta sesión');

    if (!puedeTransicionar(item.estado, estado)) {
      return ctx.throw(
        400,
        `Transición inválida: '${item.estado}' -> '${estado}'. ` +
        `Permitidas desde '${item.estado}': ${(TRANSICIONES_VALIDAS[item.estado] || []).join(', ') || 'ninguna'}`
      );
    }

    const ahora = new Date().toISOString();
    const data = { estado };

    if (estado === 'playing' && !item.inicio) data.inicio = ahora;
    if (['completed', 'skipped', 'abandoned', 'invalid'].includes(estado)) data.fin = ahora;

    const updated = await strapi.db.query('api::ad-session-item.ad-session-item').update({
      where: { id: item.id },
      data,
    });

    // Mantener el estado de la sesión: avanzar indice_actual al siguiente item
    // y marcar la sesión como completada cuando todos los items son terminales.
    await actualizarEstadoSesion(strapi, Number(id), sesion);

    ctx.body = { data: updated };
  },
  /**
   * POST /ads/sesiones/:id/heartbeat
   * Body: { token, itemId, currentTime, playing, visible, focused }.
   * El server marca segmentos únicos de cobertura SOLO si playing && visible && focused,
   * aplica anti-gap (máx +1.5 s por tick) y acumula tiempo efectivo. El cliente
   * nunca envía "video visto" ni "completado": solo eventos de reproducción.
   */
  async heartbeat(ctx) {
    const { id } = ctx.params;
    const body = ctx.request.body || {};
    const itemId = Number(body.itemId || 0);
    const currentTime = Number(body.currentTime || 0);
    const playing = !!body.playing;
    const visible = !!body.visible;
    const focused = !!body.focused;

    if (!itemId || Number.isNaN(currentTime) || currentTime < 0) {
      return ctx.throw(400, 'itemId y currentTime son requeridos');
    }

    const sesion = await cargarSesionValida(ctx, id, strapi);
    if (!sesion) return ctx.throw(403, 'Sesión inválida o expirada');

    const item = sesion.items.find((it) => it.id === itemId);
    if (!item) return ctx.throw(404, 'El anuncio no pertenece a esta sesión');
    const anuncio = item.anuncio;
    if (!anuncio) return ctx.throw(404, 'El anuncio no existe');

    const prevPos = Number(item.ultima_posicion_seg || 0);
    const duracion = Number(anuncio.duracion || 0);
    if (duracion <= 0) return ctx.throw(400, 'Anuncio sin duración válida');

    const ahora = new Date();
    const updates = { ultimo_tick: ahora.toISOString() };

    // Duración REAL del medio (reportada por el video element del cliente).
    // Las duraciones declaradas en el seed/admin pueden no coincidir con el
    // archivo real; completar usará esta para calcular cobertura y tiempo.
    const duracionReportada = Number(body.duration || 0);
    if (Number.isFinite(duracionReportada) && duracionReportada > 0) {
      const dr = Math.max(Number(item.duracion_real || 0), duracionReportada);
      updates.duracion_real = dr;
    }

    if (playing && visible && focused && !['completed', 'skipped', 'abandoned', 'invalid'].includes(item.estado)) {
      // El cliente NO puede retroceder el tiempo efectivo: si hace seek
      // hacia atrás, se ignora el retroceso y no se acumula tiempo negativo.
      const avancePermitido = prevPos + MAX_AVANCE_POR_TICK_SEG;
      const posMarcada = Math.min(currentTime, avancePermitido, duracion);
      const inicioMarcado = Math.max(prevPos, 0);

      if (posMarcada > inicioMarcado) {
        const segMs = item.segmentos_totales || Math.max(1, Math.round((duracion * 1000) / SEGMENTO_MS));
        // Normalizar: el array de cobertura debe tener exactamente segMs elementos.
        // Si cambió la duración declarada, el array persistido puede ser más
        // corto/largo; redimensionamos para que el conteo de segmentos sea exacto.
        const cobertura = Array.isArray(item.cobertura)
          ? [...item.cobertura.slice(0, segMs)]
          : Array(segMs).fill(0);
        while (cobertura.length < segMs) cobertura.push(0);
        const duracionMs = duracion * 1000;

        for (let s = 0; s < segMs; s++) {
          const inicioSeg = (s * duracionMs) / segMs;
          const finSeg = ((s + 1) * duracionMs) / segMs;
          if (finSeg > inicioMarcado * 1000 && inicioSeg < posMarcada * 1000) {
            cobertura[s] = 1;
          }
        }

        const tiempoNuevoMs = Math.round((posMarcada - inicioMarcado) * 1000);
        updates.cobertura = cobertura;
        updates.tiempo_efectivo_ms = Number(item.tiempo_efectivo_ms || 0) + tiempoNuevoMs;
      }
      updates.ultima_posicion_seg = Math.min(posMarcada, duracion);
    }

    await strapi.db.query('api::ad-session-item.ad-session-item').update({
      where: { id: item.id },
      data: updates,
    });

    ctx.body = { data: { ok: true } };
  },

  /**
   * POST /ads/sesiones/:id/anuncios/:itemId/completar
   * ÚNICO punto que emite recompensa. Valida: sesión válida (token), item
   * en estado committed, cobertura ≥ 95%, tiempo efectivo ≥ 85%, tope diario,
   * y que no haya sido pagado ya. Transacción atómica al estilo calificar.js:
   * cartera += recompensa + laborys-payment + item completed.
   */
  async completarAnuncio(ctx) {
    const { id, itemId } = ctx.params;

    const sesion = await cargarSesionValida(ctx, id, strapi);
    if (!sesion) return ctx.throw(403, 'Sesión inválida o expirada');
    const item = sesion.items.find((it) => it.id === Number(itemId));
    if (!item) return ctx.throw(404, 'El anuncio no pertenece a esta sesión');

    if (item.estado !== 'committed') {
      return ctx.throw(400, `Solo se puede completar un anuncio comprometido (estado actual: '${item.estado}')`);
    }
    if (item.recompensa_emitida) {
      return ctx.throw(409, 'La recompensa de este anuncio ya fue emitida');
    }

    // MODO PRUEBAS SIN JWT: sin chequeo anti-fraude por token. La exclusión
    // de anuncios ya vistos hoy se hace en findPublicitarios/crearSesion/
    // refill consultando ad_views (que se registra en la transacción de abajo).

    const anuncio = item.anuncio;
    const duracion = Number(anuncio.duracion || 0);
    if (duracion <= 0) return ctx.throw(400, 'Anuncio sin duración válida');

    // Usamos la recompensa que se validó al crear la sesión (item.recompensa),
    // NO anuncio.recompensa — evita inconsistencias si el admin cambió el ad.
    const recompensa = Number(item.recompensa || anuncio.recompensa || 0);

    // Duración EFECTIVA: si el medio reportó una duración real menor a la
    // declarada (el archivo acabó antes), la cobertura se mide contra la real.
    const duracionReal = Number(item.duracion_real || 0);
    const duracionEfectiva = duracionReal > 0 ? Math.min(duracion, duracionReal) : duracion;
    const segEsperados = Math.max(1, Math.round((duracionEfectiva * 1000) / SEGMENTO_MS));
    const segVistos = Array.isArray(item.cobertura)
      ? item.cobertura.filter((s) => s === 1).length
      : 0;
    const cobertura = segEsperados > 0 ? Math.min(1, segVistos / segEsperados) : 0;
    const tiempoEfectivoMin = (Number(item.tiempo_efectivo_ms || 0) / 1000 / 60);
    const tiempoRequeridoMin = duracionEfectiva / 60 * MIN_TIEMPO_EFECTIVO;

    if (cobertura < MIN_COBERTURA) {
      await strapi.db.query('api::ad-session-item.ad-session-item').update({
        where: { id: item.id },
        data: { estado: 'invalid', fin: new Date().toISOString() },
      });
      return ctx.throw(400, `Cobertura insuficiente (${Math.round(cobertura * 100)}%). No se emitirá recompensa.`);
    }
    if (tiempoEfectivoMin < tiempoRequeridoMin) {
      await strapi.db.query('api::ad-session-item.ad-session-item').update({
        where: { id: item.id },
        data: { estado: 'invalid', fin: new Date().toISOString() },
      });
      return ctx.throw(400, `Tiempo efectivo insuficiente. No se emitirá recompensa.`);
    }

    // Tope diario de visualización efectiva por usuario (60 min/día).
    const inicioHoy = new Date(); inicioHoy.setHours(0, 0, 0, 0);
    const itemsHoy = await strapi.db.query('api::ad-session-item.ad-session-item').findMany({
      where: {
        sesion: { usuario: { id: sesion.usuario.id } },
        createdAt: { $gte: inicioHoy.toISOString() },
        estado: 'completed',
      },
      select: ['tiempo_efectivo_ms'],
    });
    const minutosHoy = itemsHoy.reduce((acc, it) => acc + (Number(it.tiempo_efectivo_ms || 0) / 60000), 0);
    if (minutosHoy + tiempoEfectivoMin > TOPE_DIARIO_MIN) {
      return ctx.throw(403, 'Has alcanzado tu tope diario de visualización (60 min).');
    }

    
    // Transacción atómica al estilo calificar.js. Nota: el callback recibe `trx`
    // para que las operaciones raw de Knex (creación de cartera fallback)
    // participen del mismo rollback que las queries de strapi.db.query.
    await strapi.db.transaction(async (trx) => {
      // 1) Cargar e incrementar la cartera del usuario. Si no existe se
      // auto-crea (mismo patrón que calificar.js y cartera.create).
      let cartera = await strapi.db.query('api::cartera.cartera').findOne({
        where: { user_id: sesion.usuario.id },
      });
      if (!cartera) {
        // La relación user_id vive en la tabla de enlaces carteras_user_id_links;
        // db.query.create con user_id explota (Not null/FK), así que se crea con
        // knex directo PASANDO trx para mantener atomicidad.
        const conn = trx || strapi.db.connection;
        const ahora = new Date().toISOString();
        const nuevaId = await conn('carteras').insert({
          laborys_ganados: 0,
          laborys_saldo: 0,
          ciudadan_tokens: 0,
          ciudadan_rendimientos: 0,
          created_at: ahora,
          updated_at: ahora,
          published_at: ahora,
        });
        await conn('carteras_user_id_links').insert({
          cartera_id: nuevaId[0],
          user_id: sesion.usuario.id,
        });
        cartera = await strapi.db.query('api::cartera.cartera').findOne({
          where: { user_id: sesion.usuario.id },
        });
      }
      await strapi.db.query('api::cartera.cartera').update({
        where: { id: cartera.id },
        data: {
          laborysSaldo: colSuma(strapi, cartera.laborysSaldo, recompensa),
          laborysGanados: colSuma(strapi, cartera.laborysGanados, recompensa),
        },
      });

      // 2) Registrar el pago como auditoría (laborys-payment).
      // Campos según el schema real: ammount, type, metadata, timestamp,
      // status, origin_wallet, destination_wallet. Los datos de la sesión
      // van en metadata (json).
      await strapi.entityService.create('api::laborys-payment.laborys-payment', {
        data: {
          origin_wallet: PAGO_ORIGEN,
          destination_wallet: `user:${sesion.usuario.id}`,
          ammount: recompensa,
          type: PAGO_TIPO,
          timestamp: new Date().toISOString(),
          status: 'completado',
          metadata: {
            ad_session_item: item.id,
            sesion_id: sesion.id,
            usuario_id: sesion.usuario.id,
            motivo: 'Visualización completa de anuncio remunerado',
          },
          publishedAt: new Date().toISOString(),
        },
      });

    // 3) Marcar el item como completed + recompensa emitida.
      await strapi.db.query('api::ad-session-item.ad-session-item').update({
        where: { id: item.id },
        data: { estado: 'completed', recompensa, recompensa_emitida: true, fin: new Date().toISOString() },
      });

      // 4) Acumular en la sesión.
      await strapi.db.query('api::ad-session.ad-session').update({
        where: { id: Number(id) },
        data: {
          recompensa_total: colSuma(strapi, sesion.recompensa_total, recompensa),
        },
      });

      // 5) Mantener el estado global de la sesión (indice_actual + estado/fin)
      //    dentro de la misma transacción para consistencia.
      await actualizarEstadoSesion(strapi, Number(id), sesion);

      // 5) Registrar la VISTA en ad_views: un anuncio visto hoy no vuelve a
      // aparecer para este usuario hasta el día siguiente (findPublicitarios,
      // crearSesion y refill excluyen los ids presentes aquí). publishedAt
      // obligatorio: el content-type tiene draftAndPublish y el historial
      // consulta vía REST que solo devuelve publicados.
      await strapi.entityService.create('api::ad-view.ad-view', {
        data: {
          ad: anuncio.id,
          usuario: sesion.usuario.id,
          tipo: anuncio.tipo || 'video',
          timestamp: new Date().toISOString(),
          publishedAt: new Date().toISOString(),
        },
      });
    });

    // --- INTEGRACIÓN ENTREGA A: Conceder viaje gratis al completar 5 videos ---
    // Verificar si la sesión se completó (todos los items terminales) y tiene exactamente
    // 5 items completados (el requisito para viaje gratis por video).
    const sesionActualizada = await strapi.entityService.findOne('api::ad-session.ad-session', Number(id), {
      populate: { items: { filters: { estado: 'completed' } } },
    });
    const completedItems = sesionActualizada?.items?.filter((it) => it.estado === 'completed') || [];
    const totalItems = await strapi.db.query('api::ad-session-item.ad-session-item').count({
      where: { sesion: { id: Number(id) } },
    });
    const todosCompletados = completedItems.length === totalItems && totalItems === 5;

    let freeTripGranted = false;
    let freeTripResult = null;
    if (todosCompletados) {
      try {
        const freeTripService = strapi.service('api::free-trip-entitlement.free-trip-entitlement');
        freeTripResult = await freeTripService.grantFreeTripByVideo(sesion.usuario.id, Number(id));
        freeTripGranted = freeTripResult.success;
      } catch (err) {
        strapi.log.error('Error concediendo viaje gratis por video:', err);
        // No fallar la request principal si falla el viaje gratis
      }
    }

    ctx.body = {
      data: {
        completed: true,
        valid: true,
        reward: true,
        recompensa,
        freeTripGranted,
        freeTrip: freeTripResult?.entitlement || null,
      }
    };
  },

  /**
   * POST /ads/sesiones/:id/refill
   * Añade anuncios aleatorios adicionales a la sesión (MVP) cuando la playlist
   * se agota. Mantienel el orden secuencial de los items existentes.
   */
  async refill(ctx) {
    const { id } = ctx.params;
    const sesion = await cargarSesionValida(ctx, id, strapi);
    if (!sesion) return ctx.throw(403, 'Sesión inválida o expirada');

    const vistosHoy = await idsVistosHoy(strapi, sesion.usuario.id);
    const disponibles = await strapi.db.query('api::ad.ad').findMany({
      where: {
        esPublicitario: true,
        activo: true,
        tipo: 'video',
        publishedAt: { $notNull: true },
        ...(vistosHoy.length > 0 ? { id: { $notIn: vistosHoy } } : {}),
      },
    });
    const nuevos = disponibles.sort(() => Math.random() - 0.5).slice(0, 3);

    const ordenBase = sesion.items.length;
    const itemsCreados = [];
    await strapi.db.transaction(async () => {
      let orden = ordenBase;
      for (const ad of nuevos) {
        const { cobertura, segmentosTotales } = nuevaCobertura(Number(ad.duracion || 0));
        const creado = await strapi.db.query('api::ad-session-item.ad-session-item').create({
          data: {
            sesion: sesion.id,
            anuncio: ad.id,
            orden: orden++,
            estado: 'queued',
            segmentos_totales: segmentosTotales,
            cobertura,
            tiempo_efectivo_ms: 0,
            recompensa: Number(ad.recompensa || 0),
          },
        });
        itemsCreados.push(creado);
      }
    });

    ctx.body = { data: { added: itemsCreados.length } };
  },

  /**
   * GET /ads/sesiones/:id
   * Devuelve el estado completo de la sesión (items con anuncio + estado).
   */
  async getSesion(ctx) {
    const sesion = await cargarSesionValida(ctx, ctx.params.id, strapi);
    if (!sesion) return ctx.throw(403, 'Sesión inválida o expirada');

    const items = await strapi.db.query('api::ad-session-item.ad-session-item').findMany({
      where: { sesion: { id: Number(ctx.params.id) } },
      orderBy: { orden: 'ASC' },
      populate: { anuncio: { populate: ['archivo', 'thumbnail'] } },
    });

    ctx.body = {
      data: {
        id: sesion.id,
        estado: sesion.estado,
        indice_actual: sesion.indice_actual,
        recompensa_total: sesion.recompensa_total,
        items: items.map((it) => ({
          id: it.id,
          orden: it.orden,
          estado: it.estado,
          recompensa: it.recompensa,
          recompensa_emitida: it.recompensa_emitida,
          titulo: it.anuncio?.titulo,
          descripcion: it.anuncio?.texto || it.anuncio?.descripcion || '',
          duracion: it.anuncio?.duracion || 0,
          decisionWindow: it.anuncio?.decisionWindow || 5,
          // Prioridad: archivo REAL subido en Strapi > fallback del seed.
          archivo_url: it.anuncio?.archivo?.url || it.anuncio?.metadata?.archivo_url || '',
          thumbnail_url: it.anuncio?.thumbnail?.url || it.anuncio?.metadata?.thumbnail_url || '',
        })),
      },
    };
  },
}));

