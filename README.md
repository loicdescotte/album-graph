# Album Graph

Webapp statique : on cherche un groupe, on récupère ses sorties (pochette, titre, année) depuis
[MusicBrainz](https://musicbrainz.org) / [Cover Art Archive](https://coverartarchive.org), on les classe
par glisser-déposer, et une courbe chronologique montre le rang de chaque sortie
(rang 1 = point le plus haut). L'espacement horizontal entre sorties est constant, quel que soit l'écart en années.

- Sorties officielles uniquement (albums + EP ; compilations et live en option)
- Ajout manuel d'albums manquants (titre, année, pochette par URL ou fichier), suppression des entrées non voulues
- Classement sauvegardé dans le navigateur (localStorage), par artiste
- Lien partageable : `?band=Tool`
- Export du graphique en PNG

## Lancer en local

```sh
python3 -m http.server 8000
# puis http://localhost:8000/?band=Tool
```

## Déployer sur GitHub Pages

```sh
git remote add origin git@github.com:<utilisateur>/album-graph.git
git push -u origin main
```

Puis dans le dépôt GitHub : **Settings → Pages → Build and deployment → Source : Deploy from a branch**,
branche `main`, dossier `/ (root)`. L'app sera servie sur `https://<utilisateur>.github.io/album-graph/`.
