const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
process.env.RFU_API_TOKEN = 'fixture'
process.env.NODE_ENV = 'production'
process.env.CF_ACCESS_TEAM_DOMAIN = 'team.cloudflareaccess.com'
process.env.CF_ACCESS_AUD = 'aud-dashboard'
const Fastify = require('fastify')
const { isPublicPath, verifyAccessJwt, registerCloudflareAccess } = require('../dist/auth/cloudflare-access.js')

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
function sign(claims, { key = privateKey, kid = 'k1', alg = 'RS256' } = {}) {
  const head = b64({ alg, kid })
  const body = b64(claims)
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')
  return `${head}.${body}.${sig}`
}
const now = () => Math.floor(Date.now() / 1000)
const good = () => ({ aud: ['aud-dashboard'], iss: 'https://team.cloudflareaccess.com', exp: now() + 600, email: 'a@mobilites-lyonnaises.fr' })
const getKey = async (kid) => (kid === 'k1' ? publicKey : undefined)
const verify = (t) => verifyAccessJwt(t, 'team.cloudflareaccess.com', 'aud-dashboard', getKey)

test('public paths match the Access bypass application only', () => {
  for (const p of ['/api/v1', '/api/v1/lignes?limit=1', '/docs', '/docs/catalog', '/openapi.json', '/health']) assert.ok(isPublicPath(p), p)
  for (const p of ['/', '/admin/dashboard', '/api-designer', '/api', '/api/v1x', '/docsx', '/health/x', '/assets/index.js',
    '/api/v1/../../admin/dashboard', '/api/v1/%2e%2e/%2e%2e/admin/source', '//admin']) assert.ok(!isPublicPath(p), p)
})

test('valid Access JWT is accepted', async () => {
  assert.equal((await verify(sign(good()))).email, 'a@mobilites-lyonnaises.fr')
})

test('forged, expired or foreign JWTs are rejected', async () => {
  await assert.rejects(verify(sign(good(), { key: other.privateKey })), /Signature/)
  await assert.rejects(verify(sign(good(), { kid: 'nope' })), /Clé/)
  await assert.rejects(verify(sign(good(), { alg: 'HS256' })), /Algorithme/)
  await assert.rejects(verify(sign({ ...good(), aud: ['autre-app'] })), /Audience/)
  await assert.rejects(verify(sign({ ...good(), iss: 'https://evil.cloudflareaccess.com' })), /Émetteur/)
  await assert.rejects(verify(sign({ ...good(), exp: now() - 3600 })), /expiré/)
  await assert.rejects(verify('a.b'), /mal formé/)
})

test('hook blocks protected routes without a token and leaves the public API open', async () => {
  const app = Fastify()
  registerCloudflareAccess(app)
  app.get('/admin/dashboard', async () => ({ ok: true }))
  app.get('/api/v1/lignes', async () => ({ ok: true }))
  app.get('/health', async () => ({ ok: true }))
  assert.equal((await app.inject('/admin/dashboard')).statusCode, 401)
  assert.equal((await app.inject({ url: '/admin/dashboard', headers: { 'cf-access-jwt-assertion': 'x.y.z' } })).statusCode, 403)
  assert.equal((await app.inject('/api/v1/lignes')).statusCode, 200)
  assert.equal((await app.inject('/health')).statusCode, 200)
  await app.close()
})
