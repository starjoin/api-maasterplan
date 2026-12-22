# Calculateur d'itinéraire : préparation

Rien n'est encore exposé. Sont prêts : le contrat (`src/itineraire/contrat.ts`), les horaires compacts d'un jour (`src/itineraire/horaires-jour.ts`) et leurs tests.

## Base de départ

Le projet local `calculateur-itineraire` contient déjà RAPTOR, McRAPTOR, un graphe de rues OSM binaire et l'isochrone. On reprend ses algorithmes, pas son serveur ni son import GTFS.

| À reprendre | Usage ici | À changer |
| --- | --- | --- |
| `routing/RaptorRouter`, `McRaptorRouter` | transport | indices entiers et `HorairesJour` au lieu de `Map` par identifiant ; minuit de Paris au lieu d'UTC ; veille et lendemain pour les courses de nuit |
| `routing/GraphPathfinder`, `model/streetGraphBinary` | marche | poids fauteuil (escaliers interdits) |
| `providers/PbfStreetGraphImporter` | préparation du graphe | hors serveur, fichier publié avec le jeu de données |
| `scoring/ParetoFilter` | choix des trajets | arrivée, correspondances, marche |

## Données

1. **Horaires** : construits après chaque import, dans le worker, pour une fenêtre de jours, puis écrits à côté de `dataset.db` et publiés avec lui.
2. **Rues** : graphe piéton OSM, un fichier binaire par secteur.
3. **Bouches et stations** : accès réglés dans `visite-avec-tcl` (`station-access-config.json` : lignes et sens desservis, ascenseur, sens d'entrée, pannes) et géométrie de `stations-sous-sol.json`. Une bouche est reliée aux rues, puis à chaque quai desservi. Les bouches fermées et les ascenseurs en panne sont retirés à l'heure du trajet.
4. **Temps réel** : retards SIRI et perturbations, appliqués par-dessus les horaires sans les réécrire.

## Exécution

Le serveur HTTP a un heap de 384 Mo dans un conteneur de 2 300 Mo : le calcul va dans un `worker_thread`, avec les tableaux dans des `ArrayBuffer`. Une file bornée et un délai maximal par requête protègent le reste de l'API.

## Route

`GET /api/v1/itineraires`, preset `journeys` du Designer. `from` et `to` : `lon;lat` ou identifiant d'arrêt.

## Étapes

1. Écriture et lecture du fichier d'horaires ; mesure de sa taille et de son temps de chargement sur l'import RFU réel.
2. RAPTOR sur `HorairesJour`, départ puis arrivée à heure fixe.
3. Graphe piéton, bouches et cheminements en station.
4. Preset, route et documentation OpenAPI.
5. Temps réel et pannes.

**Fini quand** : sur 200 trajets tirés au hasard, l'heure d'arrivée égale ou bat celle de Navitia dans 95 % des cas, chaque écart restant est expliqué, et le 95e percentile reste sous 300 ms sur le serveur cible.
