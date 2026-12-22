const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

let root, db, app
const date = '2026-12-22' // mardi
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'maasterplan-horaires-'))
  Object.assign(process.env, { DATABASE_URL: `file:${root}/gtfs.db`, DATABASE_URL_GTFS: `file:${root}/gtfs.db`, DATABASE_URL_NETEX: `file:${root}/netex.db`, NODE_ENV: 'test', AUTO_IMPORT_ON_START: 'false', SIRI_VM_ENABLED: 'false', TMP_DIR: `${root}/tmp` })
  db = require('../dist/db.js')
  await db.ensureSourceDatabase('gtfs'); await db.ensureSourceDatabase('netex')
  await db.setActiveSource('gtfs')
  const p = db.prisma
  await p.stop.createMany({ data: [{ stopId: 'Z', name: 'Zone', locationType: 1, lat: 45.75, lon: 4.83 }, { stopId: 'Z1', name: 'Quai 1', parentStation: 'Z', lat: 45.75, lon: 4.83 }, { stopId: 'Z2', name: 'Quai 2', parentStation: 'Z', lat: 45.7501, lon: 4.83 }, { stopId: 'B', name: 'Bout', lat: 45.76, lon: 4.84 }] })
  await p.route.create({ data: { routeId: 'L', shortName: 'L', type: 3 } })
  await p.calendar.createMany({ data: [['sem', true, false], ['dim', false, true]].map(([serviceId, w, s]) => ({ serviceId, monday: w, tuesday: w, wednesday: w, thursday: w, friday: w, saturday: false, sunday: s, startDate: '20261201', endDate: '20261231' })) })
  // t2 double t1 ; nuit finit après minuit ; tot part avant 04:00.
  const trips = { t1: ['sem', 'Z1', '08:00:00', '08:20:00'], t2: ['sem', 'Z1', '08:05:00', '08:15:00'], t3: ['sem', 'Z2', '9:05:00', '9:25:00'], nuit: ['sem', 'Z1', '24:30:00', '24:50:00'], tot: ['sem', 'Z1', '01:10:00', '01:30:00'], dim: ['dim', 'Z1', '08:01:00', '08:21:00'] }
  await p.trip.createMany({ data: Object.entries(trips).map(([tripId, [serviceId]]) => ({ tripId, serviceId, routeId: 'L' })) })
  await p.stopTime.createMany({ data: Object.entries(trips).flatMap(([tripId, [, stopId, a, b]]) => [{ tripId, stopId, stopSequence: 1, arrivalTime: a, departureTime: a }, { tripId, stopId: 'B', stopSequence: 2, arrivalTime: b, departureTime: b }]) })
  await require('../dist/seed.js').seedDefaultEndpoints(p)
  app = await require('../dist/server.js').buildServer()
})
after(async () => { await app?.close(); await db?.prisma.$disconnect(); await fs.rm(root, { recursive: true, force: true }) })

const get = async (url) => { const r = await app.inject(url); return { code: r.statusCode, ...r.json() } }
const courses = (r) => r.stop_schedules.map((s) => s.vehicle_journey_id)

test('un arrêt ne mélange plus les calendriers', async () => {
  const r = await get(`/api/v1/arrets/Z1/horaires?date=${date}`)
  assert.equal(r.date, date)
  assert.deepEqual(courses(r), ['t1', 't2', 'nuit', 'tot'])
  assert.deepEqual(r.stop_schedules.slice(2).map((s) => s.departure_date_time), ['2026-12-23T00:30:00', '2026-12-23T01:10:00'])
  assert.deepEqual(courses(await get('/api/v1/arrets/Z1/horaires?date=2026-12-20')), ['dim', 'tot'])
})
test('une zone d’arrêts réunit ses quais, heures sur un chiffre comprises', async () => {
  assert.deepEqual(courses(await get(`/api/v1/stop_points/Z/schedules?date=${date}&from_time=08:03`)), ['t2', 't3', 'nuit', 'tot'])
})
test('après minuit, la fin de service de la veille est rendue', async () => {
  const r = await get('/api/v1/stop_points/Z1/schedules?from_datetime=2026-12-23T00:10:00&limit=2')
  assert.deepEqual(r.stop_schedules.map((s) => [s.vehicle_journey_id, s.service_date]), [['nuit', '2026-12-22'], ['tot', '2026-12-23']])
})
test('ligne et courses filtrées par jour, date illisible refusée', async () => {
  assert.equal((await get(`/api/v1/lignes/L/horaires?date=${date}`)).route_schedules.some((s) => s.vehicle_journey_id === 'dim'), false)
  assert.deepEqual((await get('/api/v1/vehicle_journeys?line_id=L&date=2026-12-20')).vehicle_journeys.map((v) => v.id), ['dim'])
  assert.equal((await get('/api/v1/arrets/Z1/horaires?date=demain')).code, 400)
  assert.equal((await get('/api/v1/arrets/absent/horaires')).code, 404)
})
test('horaires compacts : courses du jour, dépassement séparé, correspondances de zone', async () => {
  const { construitHorairesJour } = require('../dist/itineraire/horaires-jour.js')
  const h = await construitHorairesJour(db.prisma, '20261222')
  assert.equal(h.courses.includes('dim'), false); assert.equal(h.courses.length, 5)
  for (const p of h.parcours) for (let c = 1; c < p.courses.length; c++) for (let i = 0; i < p.arrets.length * 2; i++) assert.ok(p.horaires[c * p.arrets.length * 2 + i] >= p.horaires[(c - 1) * p.arrets.length * 2 + i])
  assert.equal(h.parcours.length, 3)
  assert.deepEqual([...h.parcours[0].usage], [1, 2])
  const z = ['Z1', 'Z2'].map((id) => h.arrets.findIndex((a) => a.id === id))
  assert.deepEqual([...h.correspondances], [z[0], z[1], 120, z[1], z[0], 120])
})
test('contrat d’itinéraire : valeurs par défaut et refus', () => {
  const { demandeSchema } = require('../dist/itineraire/contrat.js')
  const d = demandeSchema.parse({ from: '4.83;45.75', to: 'Z', wheelchair: 'true', forbidden_modes: 'bus,tram' })
  assert.deepEqual([d.from, d.to, d.wheelchair, d.forbidden_modes, d.count], [{ genre: 'point', lon: 4.83, lat: 45.75 }, { genre: 'arret', id: 'Z' }, true, ['bus', 'tram'], 3])
  assert.equal(demandeSchema.safeParse({ from: 'Z', to: 'B', datetime: 'demain' }).success, false)
  assert.equal(demandeSchema.safeParse({ from: 'Z', to: 'B', forbidden_modes: 'avion' }).success, false)
})
