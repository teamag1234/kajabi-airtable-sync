import { getKajabiPurchases } from '../kajabi.js';
import { buscarCursoPorOfertaKajabi, buscarRenovacionPorOferta, duracionCurso, accesoSinSecuencia } from './courses.js';
import { hoyMadrid, sumarDias, sumarMeses, diferenciaDias, DIAS_VENTANA_RENOVACION } from './dates.js';
import { altaRenovacion, actualizarEstadoAlumno, pausarHasta } from './logic.js';
import { detectarAltasManuales } from './grants.js';

/** Fecha YYYY-MM-DD en hora peninsular a partir de un timestamp ISO. */
/** Días de margen: una desactivación a mano más de esto antes de la fecha prevista cuenta como baja. */
export const DIAS_MARGEN_BAJA = 10;

export function fechaMadrid(iso) {
  if (!iso) return null;
  return hoyMadrid(new Date(iso));
}

/**
 * Convierte una compra de Kajabi en un "acceso" de la tabla Renovaciones, o
 * devuelve { omitido: motivo } si no aplica.
 *
 * Reglas:
 *  - La oferta tiene que corresponder a un curso del catálogo: por nombre
 *    (título o interno) o porque da acceso a un producto principal de Kajabi
 *    (así entran también las ofertas gratuitas de transferencia o efectivo).
 *  - `deactivated_at` en Kajabi es la fecha programada de fin de acceso, así
 *    que se usa tal cual como fecha fin. Si no existe se calcula con el
 *    catálogo (o con los meses de la oferta de renovación).
 *  - Suscripciones activas (sin fecha fin): acceso vigente con fin provisional a un mes,
 *    que la importación diaria renueva; no entran en la secuencia mientras paguen.
 *  - Solo entran accesos cuya fecha fin sea hoy - 7 días o posterior.
 */
export function mapearCompra({ purchase, offer, customer, hoy = hoyMadrid() }) {
  const a = purchase.attributes || {};
  const titulo = offer ? String(offer.attributes.title || '').trim() : '';
  const interno = offer ? String(offer.attributes.internal_title || '').trim() : '';
  if (!titulo && !interno) return { omitido: 'sin oferta' };

  const renovacion = buscarRenovacionPorOferta(titulo) || buscarRenovacionPorOferta(interno);
  const productos = [
    ...((offer && offer.relationships && offer.relationships.products && offer.relationships.products.data) || []),
    ...((purchase.relationships && purchase.relationships.products && purchase.relationships.products.data) || []),
  ].map((x) => x.id);
  const curso = buscarCursoPorOfertaKajabi({ titulo, interno, productos });
  const email = customer && String(customer.attributes.email || '').trim().toLowerCase();

  // Acceso a un producto sin secuencia (Turbo Pro, Infinity): no entra en la
  // tabla como curso, pero mientras esté vigente pausa la secuencia del alumno.
  const paralelo = accesoSinSecuencia({ titulo, interno, productos });
  if (!curso && paralelo) {
    const fin = fechaMadrid(a.deactivated_at);
    if (!email) return { omitido: 'sin email', oferta: titulo };
    if (!fin) return a.payment_type === 'subscription' ? { paralelo, email, oferta: titulo || interno, fechaFin: sumarMeses(hoy, 1) } : { omitido: 'acceso paralelo sin fecha fin', oferta: titulo };
    if (diferenciaDias(hoy, fin) < 0) return { omitido: 'acceso paralelo terminado', oferta: titulo };
    return { paralelo, email, oferta: titulo || interno, fechaFin: fin };
  }
  if (!curso) return { omitido: 'oferta no catalogada', oferta: titulo || interno };
  if (!email) return { omitido: 'sin email', oferta: titulo };

  const fechaInicio = fechaMadrid(a.effective_start_at || a.created_at);
  let fechaFin = fechaMadrid(a.deactivated_at);
  let fuenteFin = 'kajabi';

  // Baja o pausa: desactivación a mano (admin, manual, cancelación) claramente
  // antes de la caducidad prevista y ya efectiva. No es un fin de acceso
  // normal, así que no debe disparar la secuencia de renovación.
  let baja = false;
  if (fechaFin && ['admin', 'manual', 'canceled'].includes(a.deactivation_reason) && diferenciaDias(fechaFin, hoy) >= 0) {
    const dur = renovacion ? (renovacion.dias ? { dias: renovacion.dias } : { meses: renovacion.meses }) : duracionCurso(curso);
    const prevista = dur ? (dur.dias ? sumarDias(fechaInicio, dur.dias) : sumarMeses(fechaInicio, dur.meses)) : null;
    if (!prevista || diferenciaDias(fechaFin, prevista) > DIAS_MARGEN_BAJA) baja = true;
  }

  if (!fechaFin && a.payment_type === 'subscription') {
    // Suscripción activa (pago mensual): el alumno tiene acceso mientras pague.
    // Se le da un fin provisional de un mes que la importación diaria va
    // empujando; cuando la suscripción se cancela, Kajabi pone la fecha real.
    fechaFin = sumarMeses(hoy, 1);
    fuenteFin = 'suscripcion';
  }
  if (!fechaFin) {
    const d = renovacion ? (renovacion.dias ? { dias: renovacion.dias } : { meses: renovacion.meses }) : duracionCurso(curso);
    if (!d) return { omitido: 'sin duración', oferta: titulo };
    fechaFin = d.dias ? sumarDias(fechaInicio, d.dias) : sumarMeses(fechaInicio, d.meses);
    fuenteFin = 'catalogo';
  }

  if (!baja && diferenciaDias(hoy, fechaFin) < -DIAS_VENTANA_RENOVACION) {
    return { omitido: 'acceso terminado fuera de ventana', oferta: titulo, fechaFin };
  }
  if (baja && diferenciaDias(hoy, fechaFin) < -90) {
    return { omitido: 'baja antigua', oferta: titulo, fechaFin };
  }

  return {
    email,
    nombre: customer ? String(customer.attributes.name || '').trim() : '',
    cursoKey: curso.key,
    curso: curso.nombre,
    fechaInicio,
    fechaFin,
    familia: curso.familia,
    baja,
    esRenovacion: Boolean(renovacion),
    oferta: titulo || interno,
    compraId: purchase.id,
    fechaCompra: fechaMadrid(a.created_at),
    importe: a.amount_in_cents != null ? a.amount_in_cents / 100 : null,
    fuenteFin,
  };
}

/** Agrupa accesos por alumno y familia de curso quedándose con el que termina más tarde. */
export function consolidarAccesos(accesos) {
  const porClave = new Map();
  for (const acc of accesos) {
    const clave = `${acc.email}|${acc.familia || acc.cursoKey}`;
    const actual = porClave.get(clave);
    if (!actual) { porClave.set(clave, acc); continue; }
    if (actual.baja && !acc.baja) { porClave.set(clave, acc); continue; }
    if (!actual.baja && acc.baja) continue;
    const dif = diferenciaDias(actual.fechaFin, acc.fechaFin);
    if (dif > 0) { porClave.set(clave, acc); continue; }
    // Mismo fin (Kajabi apila el acceso de una renovación sobre la compra
    // anterior y deja a ambas la misma caducidad): manda la compra más reciente,
    // que es la que trae la renovación que hay que registrar.
    if (dif === 0 && String(acc.fechaCompra || '') > String(actual.fechaCompra || '')) porClave.set(clave, acc);
  }
  return [...porClave.values()];
}

/**
 * Importa desde Kajabi a la tabla Renovaciones.
 *  - desde: fecha mínima (YYYY-MM-DD) de creación (o actualización si
 *    incremental=true) de las compras a revisar.
 *  - dryRun: calcula sin escribir.
 *  - aprobados: Map email → fecha de examen (YYYY-MM-DD o null). Se marca
 *    Aprobado solo si la fecha de examen es posterior al inicio del acceso;
 *    sin fecha, se anota en Notas pero no se marca.
 */
export async function importarDesdeKajabi({ desde, incremental = false, dryRun = false, hoy = hoyMadrid(), aprobados = null, altasManuales = false, log = console.log } = {}) {
  const fechaDesde = desde || sumarMeses(hoy, -14);
  const { purchases, included } = await getKajabiPurchases({
    desde: fechaDesde,
    orden: incremental ? '-updated_at' : '-created_at',
    onPage: ({ pagina, acumuladas }) => log(`Kajabi: página ${pagina}, ${acumuladas} compras`),
  });

  const resumen = { hoy, desde: fechaDesde, incremental, dryRun, compras: purchases.length, candidatos: 0, creados: 0, actualizados: 0, sinCambios: 0, aprobadosMarcados: 0, errores: 0, omitidos: {}, porCurso: {}, detalle: [] };

  const accesos = [];
  const paralelos = new Map(); // email → { fechaFin, oferta } del acceso sin secuencia que termina más tarde
  for (const purchase of purchases) {
    const offer = included.get(`offers:${purchase.relationships?.offer?.data?.id}`);
    const customer = included.get(`customers:${purchase.relationships?.customer?.data?.id}`);
    const r = mapearCompra({ purchase, offer, customer, hoy });
    if (r.paralelo) {
      const actual = paralelos.get(r.email);
      if (!actual || diferenciaDias(actual.fechaFin, r.fechaFin) > 0) paralelos.set(r.email, { fechaFin: r.fechaFin, oferta: r.oferta, paralelo: r.paralelo });
      continue;
    }
    if (r.omitido) {
      const k = r.omitido === 'oferta no catalogada' ? `no catalogada: ${r.oferta}` : r.omitido;
      resumen.omitidos[k] = (resumen.omitidos[k] || 0) + 1;
      continue;
    }
    accesos.push(r);
  }

  const consolidados = consolidarAccesos(accesos);
  resumen.candidatos = consolidados.length;
  for (const acc of consolidados) resumen.porCurso[acc.curso] = (resumen.porCurso[acc.curso] || 0) + 1;

  for (const acc of consolidados) {
    let notas = `Kajabi: ${acc.oferta} (compra ${acc.compraId}, fin según ${acc.fuenteFin})`;
    const fechaAprobado = aprobados && aprobados.has(acc.email) ? aprobados.get(acc.email) : undefined;
    const marcarAprobado = fechaAprobado !== undefined && fechaAprobado && diferenciaDias(acc.fechaInicio, fechaAprobado) >= 0;
    if (fechaAprobado !== undefined && !marcarAprobado) notas += ` · consta Aprobado en CURSOS KAJABI${fechaAprobado ? ` (${fechaAprobado}, anterior a este acceso)` : ' (sin fecha)'}`;
    if (dryRun) {
      resumen.detalle.push({ ...acc, accion: 'simulado' });
      continue;
    }
    try {
      const r = await altaRenovacion({ email: acc.email, nombre: acc.nombre, curso: acc.cursoKey, fechaInicio: acc.fechaInicio, fechaFin: acc.fechaFin, origen: 'kajabi-import', notas: acc.baja ? `${notas} · Baja: acceso retirado a mano el ${acc.fechaFin}` : notas, esRenovacion: acc.esRenovacion, importe: acc.importe, oferta: acc.oferta, fechaCompra: acc.fechaCompra, baja: acc.baja });
      if (r.baja) resumen.bajas = (resumen.bajas || 0) + 1;
      if (r.reinscripcion) resumen.reinscripciones = (resumen.reinscripciones || 0) + 1;
      if (r.accion === 'creado') resumen.creados++;
      else if (r.accion === 'actualizado') resumen.actualizados++;
      else resumen.sinCambios++;
      if (marcarAprobado && r.accion !== 'sin-cambios') {
        await actualizarEstadoAlumno({ email: acc.email, curso: acc.cursoKey, aprobado: true });
        resumen.aprobadosMarcados++;
      }
      if (r.renovadoDesdeEmail) resumen.renovadosDesdeEmail = (resumen.renovadosDesdeEmail || 0) + 1;
      resumen.detalle.push({ email: acc.email, curso: acc.curso, fechaFin: acc.fechaFin, accion: r.accion, baja: acc.baja || undefined, renovacion: acc.esRenovacion || undefined, reinscripcion: r.reinscripcion || undefined, desdeEmail: r.renovadoDesdeEmail || undefined });
      await new Promise((res) => setTimeout(res, 220));
    } catch (error) {
      resumen.errores++;
      resumen.detalle.push({ email: acc.email, curso: acc.curso, accion: 'error', motivo: error.message });
    }
  }

  // Alumnos con un acceso paralelo vigente: pausar su secuencia hasta que termine
  resumen.pausados = 0;
  for (const [email, par] of paralelos) {
    if (dryRun) { resumen.detalle.push({ email, accion: 'pausaría', hasta: par.fechaFin, motivo: par.oferta }); continue; }
    try {
      const r = await pausarHasta({ email, hasta: par.fechaFin, motivo: `Acceso a ${par.paralelo} (${par.oferta}) hasta ${par.fechaFin}: secuencia en pausa` });
      if (r.accion === 'pausado') { resumen.pausados++; resumen.detalle.push({ email, accion: 'pausado', hasta: par.fechaFin, motivo: par.oferta }); }
    } catch (error) {
      resumen.errores++;
      resumen.detalle.push({ email, accion: 'error', motivo: error.message });
    }
  }

  log(`Importación Kajabi: ${resumen.compras} compras, ${resumen.candidatos} accesos, ${resumen.creados} creados, ${resumen.actualizados} actualizados, ${resumen.sinCambios} sin cambios, ${resumen.pausados} pausados por acceso paralelo, ${resumen.bajas || 0} bajas, ${resumen.errores} errores`);

  if (altasManuales) {
    try {
      resumen.altasManuales = await detectarAltasManuales({ dryRun, hoy, log });
      resumen.altasManuales.detalle = resumen.altasManuales.detalle.filter((d) => d.accion !== 'ignorado');
    } catch (error) {
      console.error('Error detectando altas manuales:', error.message);
      resumen.altasManuales = { error: error.message };
    }
  }
  return resumen;
}
