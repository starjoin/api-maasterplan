import { z } from 'zod'

/**
 * Contrat du calculateur d'itinéraire (docs/ITINERAIRE.md). Le calcul n'est pas encore écrit :
 * aucune route publique ne l'expose. Ce fichier fixe ce qu'il recevra et rendra.
 */
const point = z.string().regex(/^-?\d+(\.\d+)?;-?\d+(\.\d+)?$/, 'lon;lat attendu').transform((v) => {
  const [lon, lat] = v.split(';').map(Number)
  return { genre: 'point' as const, lon, lat }
}).refine((p) => Math.abs(p.lon) <= 180 && Math.abs(p.lat) <= 90, 'Coordonnées hors limites')
const arret = z.string().min(1).transform((id) => ({ genre: 'arret' as const, id }))
const booleen = z.enum(['true', 'false']).transform((v) => v === 'true')

export const MODES = ['metro', 'funiculaire', 'tram', 'bus', 'navette_fluviale', 'train'] as const
export type Mode = (typeof MODES)[number]

export const demandeSchema = z.object({
  from: z.union([point, arret]),
  to: z.union([point, arret]),
  /** Heure de Lyon, sans décalage : 2026-12-22T18:30[:00]. Défaut : maintenant. */
  datetime: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/).optional(),
  datetime_represents: z.enum(['departure', 'arrival']).default('departure'),
  /** Accès par ascenseur ou de plain-pied, ascenseurs en panne écartés. */
  wheelchair: booleen.default('false'),
  max_transfers: z.coerce.number().int().min(0).max(6).default(4),
  max_walking: z.coerce.number().int().min(0).max(5000).default(1200),
  walking_speed: z.coerce.number().min(0.4).max(2).default(1.2),
  forbidden_modes: z.string().transform((v) => v.split(',').filter(Boolean)).pipe(z.array(z.enum(MODES))).optional(),
  count: z.coerce.number().int().min(1).max(6).default(3),
})
export type Demande = z.output<typeof demandeSchema>

export type Coord = { lat: number; lon: number }
export type Lieu = { id: string | null; nom: string; coord: Coord }

export type Section =
  | { type: 'marche'; de: Lieu; a: Lieu; depart: string; arrivee: string; metres: number; trace: [number, number][] }
  /** Dans une station : bouche, couloirs, quai. */
  | { type: 'station'; de: Lieu; a: Lieu; depart: string; arrivee: string; acces: string | null; ascenseur: boolean }
  | { type: 'attente'; a: Lieu; depart: string; arrivee: string }
  | {
      type: 'transport'; de: Lieu; a: Lieu; depart: string; arrivee: string
      ligne: { id: string; code: string; couleur: string | null; mode: Mode }
      direction: string; course: string; arrets: (Lieu & { depart: string })[]; trace: [number, number][]
      /** Retard appliqué, en secondes ; null : horaire théorique. */
      retard: number | null
    }

export type Trajet = {
  depart: string
  arrivee: string
  duree: number
  correspondances: number
  marche: number
  accessible: boolean
  sections: Section[]
}
export type Reponse = { trajets: Trajet[]; jeu_de_donnees: { source: string; importe_le: string | null } }

/** Implémentation attendue : RAPTOR dans un processus séparé du serveur HTTP. */
export interface Calculateur {
  calcule(demande: Demande, signal?: AbortSignal): Promise<Reponse>
}
