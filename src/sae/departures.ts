import { Prisma } from '@prisma/client'
import { prisma } from '../db.js'
import { parseServiceDate, resolveServicesForDate, shiftServiceDate, todayServiceDate } from './line-day.js'

/**
 * Passages d'un arrêt ou d'une ligne à partir d'un instant, jusqu'à la fin de la journée
 * d'exploitation (04:00 le lendemain). Seules les courses qui circulent sont rendues :
 *  - la veille, pour les courses de nuit notées au-delà de 24:00 ;
 *  - le jour demandé ;
 *  - le lendemain, avant 04:00.
 */
export type Passage = {
  tripId: string
  stopId: string
  stopSequence: number
  arrivalTime: string
  departureTime: string
  headsign: string | null
  serviceDate: string
  /** Date et heure réelles : « 2026-12-22T00:10:00 », heure de Lyon */
  arrivalDateTime: string
  departureDateTime: string
}

const DAY = 86_400
const DAY_END = 4 * 3600

const iso = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`

export function toSeconds(t: string): number {
  const [h = 0, m = 0, s = 0] = t.trim().split(':').map(Number)
  return h * 3600 + m * 60 + s
}

function toClock(seconds: number) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`
}

/** Heure GTFS (25:10:00 possible) d'un jour de service → date et heure réelles. */
export function toDateTime(serviceDate: string, time: string) {
  const s = toSeconds(time)
  return `${iso(shiftServiceDate(serviceDate, Math.floor(s / DAY)))}T${toClock(s % DAY)}`
}

/** Sans heure : début de la journée d'exploitation (04:00). `date` et `from_time`, ou `from_datetime` (ISO local ou Navitia AAAAMMJJTHHMMSS). null : valeur illisible. */
export function parseMoment(q: Record<string, string | undefined>): { date: string; from: number } | null {
  let date = q.date
  let time = q.from_time
  if (q.from_datetime) {
    const m = /^(\d{4}-?\d{2}-?\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2}))?)?/.exec(q.from_datetime.trim())
    if (!m) return null
    date ??= m[1]
    if (m[2]) time ??= `${m[2]}:${m[3]}:${m[4] ?? '00'}`
  }
  const day = date ? parseServiceDate(date) : todayServiceDate()
  if (!day || (time && !/^\d{1,2}:\d{2}(:\d{2})?$/.test(time.trim()))) return null
  return { date: day, from: time ? toSeconds(time) : DAY_END }
}

type Scope = { stopIds?: string[]; routeId?: string }

export async function findDepartures(scope: Scope, moment: { date: string; from: number }, limit: number): Promise<Passage[]> {
  const inJson = (values: string[]) => Prisma.sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`
  const where = Prisma.join([
    ...(scope.stopIds ? [Prisma.sql`s.stopId IN ${inJson(scope.stopIds)}`] : []),
    ...(scope.routeId ? [Prisma.sql`t.routeId = ${scope.routeId}`] : []),
  ], ' AND ')
  // Les heures GTFS sur un chiffre (9:05:00) sont complétées pour être comparables.
  const departure = Prisma.sql`(CASE WHEN length(s.departureTime) = 7 THEN '0' || s.departureTime ELSE s.departureTime END)`

  const services = (await prisma.$queryRaw<{ serviceId: string }[]>`
    SELECT DISTINCT t.serviceId FROM StopTime s JOIN Trip t ON t.tripId = s.tripId WHERE ${where}`).map((r) => r.serviceId)
  if (!services.length) return []

  const windows = [-1, 0, 1].map((shift) => ({
    date: shiftServiceDate(moment.date, shift),
    offset: shift * DAY,
    min: moment.from - shift * DAY,
    max: DAY + DAY_END - shift * DAY,
  })).filter((w) => w.max > 0)

  const out: (Passage & { at: number })[] = []
  for (const w of windows) {
    const { active } = await resolveServicesForDate(services, w.date)
    if (!active.size) continue
    const rows = await prisma.$queryRaw<Omit<Passage, 'serviceDate' | 'arrivalDateTime' | 'departureDateTime'>[]>`
      SELECT s.tripId, s.stopId, s.stopSequence, s.arrivalTime, s.departureTime, s.headsign
      FROM StopTime s JOIN Trip t ON t.tripId = s.tripId
      WHERE ${where} AND t.serviceId IN ${inJson([...active])}
        AND ${departure} >= ${toClock(Math.max(0, w.min))} AND ${departure} < ${toClock(w.max)}
      ORDER BY ${departure}, s.id LIMIT ${limit}`
    for (const r of rows) {
      out.push({
        ...r,
        stopSequence: Number(r.stopSequence),
        serviceDate: iso(w.date),
        arrivalDateTime: toDateTime(w.date, r.arrivalTime),
        departureDateTime: toDateTime(w.date, r.departureTime),
        at: w.offset + toSeconds(r.departureTime),
      })
    }
  }
  return out.sort((a, b) => a.at - b.at || a.tripId.localeCompare(b.tripId)).slice(0, limit).map(({ at: _at, ...p }) => p)
}
