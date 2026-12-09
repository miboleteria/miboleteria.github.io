/* Mi Boletería: alta automática, prueba de 30 días y cobro mensual con Mercado Pago.
   Solo tocan boleterías creadas desde la app (autoAlta: true). Las cargadas a mano por soporte
   (como Boletería 24, 25 y 26) no se cobran ni se pausan solas. */
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret } = require('firebase-functions/params');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();
const MP_TOKEN = defineSecret('MP_TOKEN');
setGlobalOptions({ region: 'southamerica-east1', maxInstances: 3 });

/* PRECIOS: los mismos que la página (index.html). Si cambiás el dólar o el descuento, cambialo en los dos lados.
   Las suscripciones ya hechas siguen con su monto; para cambiarles el monto hay que hacerlo en Mercado Pago. */
const DOLAR = 1645, DESCUENTO = 25;
const PLANES = {
  '3':     { nombre: 'Hasta 3 vendedoras', usd: 32, tope: 3 },
  '6':     { nombre: 'Hasta 6 vendedoras', usd: 40, tope: 6 },
  'libre': { nombre: 'Sin límite de vendedoras', usd: 56, tope: 0 }
};
const normal = id => Math.round(PLANES[id].usd * DOLAR / 400) * 400;
const conPromo = id => Math.round(normal(id) * (100 - DESCUENTO) / 100);
const CUPOS_PROMO = 10, MESES_PROMO = 12;
/* ¿Le toca el precio de lanzamiento? Si ya lo tenía lo conserva; si no, solo mientras queden cupos de los 10 */
async function tienePromo(b) {
  if (!DESCUENTO) return false;
  if (b.cobro && b.cobro.promoUsada) return !!b.cobro.promo;
  const q = await db.collection('boleterias').where('cobro.promoUsada', '==', true).count().get();
  return q.data().count < CUPOS_PROMO;
}
const precio = (id, promo) => promo ? conPromo(id) : normal(id);
const DIAS_PRUEBA = 30, DIAS_GRACIA = 5, DIA = 86400000;
const APP_URL = 'https://miboleteriafacil.com.ar/app.html';

const txt = (s, max) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, max);
const slug = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
const mailDe = req => {
  const a = req.auth;
  if (!a || !a.token.email) throw new HttpsError('unauthenticated', 'Tenés que entrar con tu cuenta.');
  if (!a.token.email_verified) throw new HttpsError('failed-precondition', 'Primero confirmá tu correo.');
  return a.token.email.toLowerCase();
};

async function mp(path, opts = {}) {
  const r = await fetch('https://api.mercadopago.com' + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + MP_TOKEN.value(), 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { console.error('MP', path, r.status, JSON.stringify(j)); throw new Error('mp ' + r.status + ' ' + (j.message || '') + (j.cause ? ' ' + JSON.stringify(j.cause).slice(0, 200) : '')); }
  return j;
}

/* Hasta cuándo puede usar la app sin pagar: fin de la prueba o último pago + 1 mes, más unos días de gracia */
const habilitadaHasta = b => Math.max(b.pruebaHasta || 0, (b.cobro && b.cobro.pagadoHasta) || 0) + DIAS_GRACIA * DIA;

/* 1) Crear la boletería sola: la persona entra con su cuenta y completa nombre, ciudad y plan */
exports.crearBoleteria = onCall(async req => {
  const email = mailDe(req);
  const d = req.data || {};
  const nombre = txt(d.nombre, 60), ciudad = txt(d.ciudad, 40), persona = txt(d.persona, 50), plan = String(d.plan || '');
  if (nombre.length < 3) throw new HttpsError('invalid-argument', 'Poné el nombre de la boletería.');
  if (!PLANES[plan]) throw new HttpsError('invalid-argument', 'Elegí un plan.');
  const uRef = db.doc('usuarios/' + email);
  return db.runTransaction(async t => {
    const u = await t.get(uRef);
    if (u.exists) throw new HttpsError('already-exists', 'Esta cuenta ya tiene una boletería.');
    const id = (slug(nombre) || 'boleteria') + '-' + Math.random().toString(36).slice(2, 6);
    const ahora = Date.now();
    t.set(db.doc('boleterias/' + id), {
      nombre, ciudad, activa: true, funciones: {}, creada: ahora, maxVend: PLANES[plan].tope, vendedoras: [],
      autoAlta: true, plan, pruebaHasta: ahora + DIAS_PRUEBA * DIA, duenaEmail: email,
      cobro: { estado: 'prueba' }
    });
    t.set(uRef, { nombre: persona || email, rol: 'duena', vendedoraId: '', boleteriaId: id, activo: true, ts: ahora, quien: 'Alta automática' });
    return { id };
  });
});

/* Busca la boletería de la dueña que llama */
async function boleteriaDeDuena(email) {
  const u = await db.doc('usuarios/' + email).get();
  const p = u.exists ? u.data() : null;
  if (!p || p.rol !== 'duena' || p.activo === false || !p.boleteriaId) throw new HttpsError('permission-denied', 'Solo la dueña puede ver el pago.');
  const ref = db.doc('boleterias/' + p.boleteriaId);
  const b = await ref.get();
  if (!b.exists) throw new HttpsError('not-found', 'No encontramos la boletería.');
  return { ref, b: b.data() };
}

/* 2) Estado del pago (sirve aunque la boletería esté pausada) */
exports.miCobro = onCall({ secrets: [MP_TOKEN] }, async req => {
  let { ref, b } = await boleteriaDeDuena(mailDe(req));
  if (b.autoAlta && b.cobro && b.cobro.id && b.cobro.estado !== 'authorized') {
    try { await aplicarSuscripcion(await mp('/preapproval/' + b.cobro.id)); b = (await ref.get()).data(); } catch (e) { console.error('miCobro', e.message); }
  }
  return {
    id: ref.id, nombre: b.nombre || '', autoAlta: !!b.autoAlta, activa: b.activa !== false, pausaMotivo: b.pausaMotivo || '',
    plan: b.plan || '', pruebaHasta: b.pruebaHasta || 0, cobro: b.cobro || {},
    planes: await (async () => { const pr = await tienePromo(b); return Object.fromEntries(Object.entries(PLANES).map(([k, p]) => [k, { nombre: p.nombre, precio: precio(k, pr), tope: p.tope }])); })()
  };
});

/* 3) Suscribirse: arma la suscripción en Mercado Pago y devuelve el link para pagar.
   Si todavía está en la prueba, el primer cobro es el día que termina la prueba (no pierde días). */
exports.suscribir = onCall({ secrets: [MP_TOKEN] }, async req => {
  const email = mailDe(req);
  const { ref, b } = await boleteriaDeDuena(email);
  if (!b.autoAlta) throw new HttpsError('failed-precondition', 'Esta boletería no se cobra desde la app.');
  const plan = PLANES[req.data && req.data.plan] ? req.data.plan : b.plan;
  if (!PLANES[plan]) throw new HttpsError('invalid-argument', 'Elegí un plan.');
  const mpMail = txt(req.data && req.data.mpEmail, 120).toLowerCase() || email;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mpMail)) throw new HttpsError('invalid-argument', 'Revisá el correo de Mercado Pago.');
  const ahora = Date.now(), promo = await tienePromo(b);
  const inicio = Math.max(ahora + 10 * 60000, b.pruebaHasta || 0, (b.cobro && b.cobro.pagadoHasta) || 0);
  let s;
  try { s = await mp('/preapproval', {
    method: 'POST',
    body: JSON.stringify({
      reason: 'Mi Boletería - ' + PLANES[plan].nombre,
      external_reference: ref.id,
      payer_email: mpMail,
      back_url: APP_URL,
      status: 'pending',
      auto_recurring: { frequency: 1, frequency_type: 'months', start_date: new Date(inicio).toISOString(), transaction_amount: precio(plan, promo), currency_id: 'ARS' }
    })
  }); } catch (e) { throw new HttpsError('failed-precondition', 'Mercado Pago no aceptó el pedido: ' + String(e.message || '').replace(/^mp /, '')); }
  await ref.update({ plan, maxVend: PLANES[plan].tope, cobro: { ...(b.cobro || {}), estado: 'esperando', id: s.id, monto: precio(plan, promo), mpEmail: mpMail, actualizado: ahora, promo, promoUsada: promo || !!(b.cobro && b.cobro.promoUsada), promoHasta: promo ? ((b.cobro && b.cobro.promoHasta) || inicio + MESES_PROMO * 30.5 * DIA) : 0 } });
  return { url: s.init_point };
});

/* 4) Aviso de Mercado Pago: nunca se cree lo que llega; se vuelve a consultar a Mercado Pago con la clave */
async function aplicarSuscripcion(s, extra = {}) {
  const bid = s.external_reference;
  if (!bid) return;
  const ref = db.doc('boleterias/' + bid);
  await db.runTransaction(async t => {
    const d = await t.get(ref);
    if (!d.exists || !d.data().autoAlta) return;
    const b = d.data(), c = { ...(b.cobro || {}) };
    if (c.id && c.id !== s.id && s.status !== 'authorized') return; // una suscripción vieja no pisa a la nueva
    c.id = s.id; c.estado = s.status; c.actualizado = Date.now();
    if (s.auto_recurring && s.auto_recurring.transaction_amount) c.monto = s.auto_recurring.transaction_amount;
    if (extra.pagadoHasta) c.pagadoHasta = Math.max(c.pagadoHasta || 0, extra.pagadoHasta);
    if (extra.ultimoPago) c.ultimoPago = extra.ultimoPago;
    const upd = { cobro: c };
    if (b.activa === false && b.pausaMotivo === 'pago' && habilitadaHasta({ ...b, cobro: c }) > Date.now()) { upd.activa = true; upd.pausaMotivo = ''; }
    t.update(ref, upd);
  });
}

exports.mpAviso = onRequest({ secrets: [MP_TOKEN] }, async (req, res) => {
  try {
    const tipo = (req.body && (req.body.type || req.body.topic)) || req.query.type || req.query.topic || '';
    const id = (req.body && req.body.data && req.body.data.id) || req.query['data.id'] || req.query.id;
    if (!id || !/^[\w-]+$/.test(String(id))) { res.status(200).send('ok'); return; }
    if (tipo === 'subscription_preapproval' || tipo === 'preapproval') {
      await aplicarSuscripcion(await mp('/preapproval/' + id));
    } else if (tipo === 'subscription_authorized_payment' || tipo === 'authorized_payment') {
      const pago = await mp('/authorized_payments/' + id);
      const s = await mp('/preapproval/' + pago.preapproval_id);
      const ok = pago.payment && pago.payment.status === 'approved';
      const fecha = Date.parse(pago.debit_date || pago.date_created) || Date.now();
      await aplicarSuscripcion(s, ok ? { pagadoHasta: fecha + 31 * DIA, ultimoPago: { fecha, monto: pago.transaction_amount || 0 } } : {});
    }
    res.status(200).send('ok');
  } catch (e) {
    console.error(e);
    res.status(500).send('error'); // Mercado Pago reintenta más tarde
  }
});

/* 5) Todos los días a las 6: pausa las que terminaron la prueba o dejaron de pagar (con 5 días de gracia) */
exports.revisarPagos = onSchedule({ schedule: 'every day 06:00', timeZone: 'America/Argentina/Buenos_Aires', secrets: [MP_TOKEN] }, async () => {
  const q = await db.collection('boleterias').where('autoAlta', '==', true).get();
  const ahora = Date.now();
  for (const d of q.docs) {
    let b = d.data();
    if (b.cobro && b.cobro.id) {
      try {
        const s = await mp('/preapproval/' + b.cobro.id);
        const pagos = await mp('/authorized_payments/search?preapproval_id=' + b.cobro.id).catch(() => ({ results: [] }));
        const ok = (pagos.results || []).filter(p => p.payment && p.payment.status === 'approved').map(p => Date.parse(p.debit_date || p.date_created) || 0);
        await aplicarSuscripcion(s, ok.length ? { pagadoHasta: Math.max(...ok) + 31 * DIA } : {});
        b = (await d.ref.get()).data();
        // Terminó el precio de lanzamiento: pasa al precio normal (Mercado Pago le avisa por mail)
        const c = b.cobro || {};
        if (c.promo && c.promoHasta && c.promoHasta < ahora && c.estado === 'authorized' && PLANES[b.plan] && +c.monto < normal(b.plan)) {
          await mp('/preapproval/' + c.id, { method: 'PUT', body: JSON.stringify({ auto_recurring: { transaction_amount: normal(b.plan), currency_id: 'ARS' } }) });
          await d.ref.update({ 'cobro.monto': normal(b.plan), 'cobro.promo': false, 'cobro.promoTermino': ahora });
        }
      } catch (e) { console.error('revisar', d.id, e.message); }
    }
    if (b.activa !== false && habilitadaHasta(b) < ahora) await d.ref.update({ activa: false, pausaMotivo: 'pago' });
  }
});
