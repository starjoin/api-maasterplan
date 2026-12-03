import crypto from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config.js'

/**
 * Cloudflare Access protège tout le site sauf l’API publique. Comme le serveur
 * reste joignable directement par son IP, l’application vérifie elle-même le
 * jeton signé que Cloudflare ajoute à chaque requête authentifiée.
 * Ces chemins doivent rester alignés sur l’application Access « API publique ».
 */
const PUBLIC_PREFIXES = ['/api/v1', '/docs']
const PUBLIC_EXACT = ['/openapi.json', '/health']

export function isPublicPath(rawUrl: string): boolean {
  const raw = rawUrl.split('?')[0]
  let pathname: string
  try {
    pathname = new URL(raw, 'http://local').pathname
  } catch {
    return false
  }
  // Toute normalisation (.., %2e, //) ⇒ traité comme protégé.
  if (pathname !== raw) return false
  if (PUBLIC_EXACT.includes(pathname)) return true
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'))
}

type Jwk = crypto.JsonWebKey & { kid?: string }
let keys = new Map<string, crypto.KeyObject>()
let keysFetchedAt = 0
const KEYS_TTL_MS = 60 * 60 * 1000

async function fetchKeys(teamDomain: string) {
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`)
  if (!res.ok) throw new Error(`Clés Cloudflare Access indisponibles (HTTP ${res.status})`)
  const body = (await res.json()) as { keys?: Jwk[] }
  const next = new Map<string, crypto.KeyObject>()
  for (const jwk of body.keys ?? []) {
    if (jwk.kid) next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }))
  }
  keys = next
  keysFetchedAt = Date.now()
}

async function keyFor(teamDomain: string, kid: string) {
  if (!keys.has(kid) || Date.now() - keysFetchedAt > KEYS_TTL_MS) await fetchKeys(teamDomain)
  return keys.get(kid)
}

function decodePart<T>(part: string): T {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T
}

export async function verifyAccessJwt(
  token: string,
  teamDomain: string,
  audience: string,
  getKey: (kid: string) => Promise<crypto.KeyObject | undefined> = (kid) => keyFor(teamDomain, kid),
): Promise<{ email?: string }> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('Jeton mal formé')
  const header = decodePart<{ alg?: string; kid?: string }>(parts[0])
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Algorithme non autorisé')
  const key = await getKey(header.kid)
  if (!key) throw new Error('Clé de signature inconnue')
  const valid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${parts[0]}.${parts[1]}`),
    key,
    Buffer.from(parts[2], 'base64url'),
  )
  if (!valid) throw new Error('Signature invalide')
  const claims = decodePart<{ aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string }>(parts[1])
  const now = Math.floor(Date.now() / 1000)
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!aud.includes(audience)) throw new Error('Audience invalide')
  if (claims.iss !== `https://${teamDomain}`) throw new Error('Émetteur invalide')
  if (typeof claims.exp !== 'number' || claims.exp < now - 30) throw new Error('Jeton expiré')
  if (typeof claims.nbf === 'number' && claims.nbf > now + 30) throw new Error('Jeton pas encore valide')
  return { email: claims.email }
}

export function registerCloudflareAccess(app: FastifyInstance) {
  const teamDomain = config.CF_ACCESS_TEAM_DOMAIN
  const audience = config.CF_ACCESS_AUD
  const enabled = Boolean(teamDomain && audience)

  if (!enabled) {
    if (config.NODE_ENV === 'production') {
      app.log.error('[Access] CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD absents : dashboard et /admin refusés')
    } else {
      app.log.warn('[Access] Vérification Cloudflare Access désactivée (hors production)')
    }
  }

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method === 'OPTIONS' || isPublicPath(req.url)) return
    if (!enabled) {
      if (config.NODE_ENV !== 'production') return
      return reply.status(503).send({ error: 'Authentification non configurée' })
    }
    const token = req.headers['cf-access-jwt-assertion']
    if (typeof token !== 'string' || !token) {
      return reply.status(401).send({ error: 'Authentification requise' })
    }
    try {
      await verifyAccessJwt(token, teamDomain!, audience!)
    } catch (err) {
      req.log.warn(`[Access] Jeton refusé : ${err instanceof Error ? err.message : err}`)
      return reply.status(403).send({ error: 'Accès refusé' })
    }
  })
}
