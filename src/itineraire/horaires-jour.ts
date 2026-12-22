import type { PrismaClient } from '@prisma/client'
import { toSeconds } from '../sae/departures.js'
import { resolveServicesForDate } from '../sae/line-day.js'

/**
 * Horaires d'un jour de service, en tableaux compacts pour RAPTOR. Un « parcours » regroupe
 * les courses d'une ligne qui desservent les mêmes arrêts dans le même ordre, sans se doubler :
 * la première course à prendre s'y cherche alors par dichotomie.
 */
export type HorairesJour = {
  date: string
  arrets: { id: string; parent: string | null; lat: number; lon: number; fauteuil: number }[]
  lignes: string[]
  courses: string[]
  parcours: {
    ligne: number
    /** Indices dans `arrets` */
    arrets: Uint32Array
    /** Indices dans `courses`, par heure de départ */
    courses: Uint32Array
    /** Secondes depuis minuit : [course][arrêt] → arrivée, départ */
    horaires: Int32Array
    /** Par arrêt : 1 montée possible, 2 descente possible */
    usage: Uint8Array
  }[]
  /** Correspondances : [de, vers, secondes minimales] */
  correspondances: Uint32Array
}

type Ligne = { stopId: string; arrivalTime: string; departureTime: string; pickupType: number | null; dropOffType: number | null }
const CORRESPONDANCE = 120

export async function construitHorairesJour(client: PrismaClient, date: string): Promise<HorairesJour> {
  const services = await client.trip.findMany({ select: { serviceId: true }, distinct: ['serviceId'] })
  const { active } = await resolveServicesForDate(services.map((s) => s.serviceId), date, client)
  const courses = await client.trip.findMany({ where: { serviceId: { in: [...active] } }, select: { tripId: true, routeId: true }, orderBy: { tripId: 'asc' } })

  const stops = await client.stop.findMany({ where: { lat: { not: null }, lon: { not: null } }, orderBy: { stopId: 'asc' }, select: { stopId: true, parentStation: true, lat: true, lon: true, wheelchairBoarding: true } })
  const index = new Map(stops.map((s, i) => [s.stopId, i]))
  const lignes: string[] = []
  const rangLigne = new Map<string, number>()
  const ids: string[] = []

  type Course = { rang: number; h: number[] }
  const groupes = new Map<string, { ligne: number; arrets: number[]; usage: number[]; files: Course[][] }>()
  for (let i = 0; i < courses.length; i += 500) {
    const lot = courses.slice(i, i + 500)
    const passages = await client.stopTime.findMany({ where: { tripId: { in: lot.map((c) => c.tripId) } }, orderBy: [{ tripId: 'asc' }, { stopSequence: 'asc' }], select: { tripId: true, stopId: true, arrivalTime: true, departureTime: true, pickupType: true, dropOffType: true } })
    const parCourse = new Map<string, Ligne[]>()
    for (const p of passages) {
      if (!index.has(p.stopId)) continue
      const l = parCourse.get(p.tripId)
      if (l) l.push(p)
      else parCourse.set(p.tripId, [p])
    }
    for (const c of lot) {
      const l = parCourse.get(c.tripId)
      if (!l || l.length < 2) continue
      let ligne = rangLigne.get(c.routeId)
      if (ligne === undefined) { ligne = lignes.push(c.routeId) - 1; rangLigne.set(c.routeId, ligne) }
      const arrets = l.map((p) => index.get(p.stopId)!)
      const usage = l.map((p, k) => (p.pickupType === 1 || k === l.length - 1 ? 0 : 1) | (p.dropOffType === 1 || k === 0 ? 0 : 2))
      const cle = `${ligne}|${arrets.join()}|${usage.join('')}`
      let g = groupes.get(cle)
      if (!g) { g = { ligne, arrets, usage, files: [[]] }; groupes.set(cle, g) }
      g.files[0].push({ rang: ids.push(c.tripId) - 1, h: l.flatMap((p) => [toSeconds(p.arrivalTime), toSeconds(p.departureTime)]) })
    }
  }

  const parcours: HorairesJour['parcours'] = []
  for (const g of groupes.values()) {
    // Une course qui en double une autre ouvre une nouvelle file.
    const files: Course[][] = []
    for (const c of g.files[0].sort((a, b) => a.h[1] - b.h[1] || a.rang - b.rang)) {
      const f = files.find((q) => q[q.length - 1].h.every((v, i) => v <= c.h[i]))
      if (f) f.push(c)
      else files.push([c])
    }
    for (const f of files) parcours.push({ ligne: g.ligne, arrets: Uint32Array.from(g.arrets), courses: Uint32Array.from(f, (c) => c.rang), horaires: Int32Array.from(f.flatMap((c) => c.h)), usage: Uint8Array.from(g.usage) })
  }

  const liens: number[] = []
  const vus = new Set<string>()
  for (const t of await client.transfer.findMany()) {
    const a = index.get(t.fromStopId); const b = index.get(t.toStopId)
    if (a === undefined || b === undefined || a === b) continue
    vus.add(`${a},${b}`)
    if (t.transferType !== 3) liens.push(a, b, t.minTransferTime ?? CORRESPONDANCE)
  }
  // Quais d'une même zone d'arrêts, sauf règle contraire du jeu de données.
  const zones = new Map<string, number[]>()
  stops.forEach((s, i) => { if (s.parentStation) zones.set(s.parentStation, [...(zones.get(s.parentStation) ?? []), i]) })
  for (const z of zones.values()) for (const a of z) for (const b of z) if (a !== b && !vus.has(`${a},${b}`)) liens.push(a, b, CORRESPONDANCE)

  return { date, arrets: stops.map((s) => ({ id: s.stopId, parent: s.parentStation, lat: s.lat!, lon: s.lon!, fauteuil: s.wheelchairBoarding ?? 0 })), lignes, courses: ids, parcours, correspondances: Uint32Array.from(liens) }
}
