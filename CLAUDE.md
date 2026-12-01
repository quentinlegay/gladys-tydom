# CLAUDE.md

Déclencheurs, actions de scène et widgets (obligatoire) :

- Sauf pour une intégration de type `calendar` ou `ai` (champ `type` du manifeste) : Gladys n'a ni déclencheurs, ni actions de scène, ni widgets pour ces types. Ne pas en écrire, retirer les exemples du modèle (entrées du manifeste, code, tests, documentation) et ignorer le reste de cette section.
- Pour les autres types que `device` (`communication`, `weather`, `provider`, `tts`…) : ces entrées sont facultatives. En écrire seulement si elles sont vraiment utiles (un `provider` doit en déclarer au moins une) ; sinon retirer les exemples du modèle (entrées du manifeste, code, tests, documentation).
- Le modèle n'en a que des exemples (`motion_detected`, `identify_device`, `demo_status`) : les **remplacer** par ceux de cette intégration, jamais les supprimer sans rien mettre à la place.
- `scene_triggers` : au moins un déclencheur pour chaque événement utile du service ou des appareils (alerte, changement d'état, nouvelle donnée, appareil hors ligne…), avec des `fields` pour filtrer et des `variables` pour la scène.
- `scene_actions` : une action pour chaque commande utile du service (rafraîchir, envoyer, activer…), avec ses `fields` et `outputs`.
- `widgets` : au moins un widget de tableau de bord qui montre l'essentiel de l'intégration (état, dernières valeurs, raccourcis).
- Coder chaque entrée avec les fonctions du SDK prévues pour ça (voir son README) : un déclencheur doit vraiment être émis, une action vraiment exécutée, un widget vraiment rempli.
- Les tester avec le faux Gladys du SDK, et les décrire dans les 4 fichiers `docs/*.md` (section « Scènes et tableaux de bord »).
- Seule exception : le service n'a vraiment aucun événement, aucune commande ou rien à afficher. L'expliquer alors dans ton compte rendu final.

Manifeste : transports, pays et langues (obligatoire) :

- `transports` : `["local"]`, `["cloud"]` ou les deux, selon ce que l'intégration utilise vraiment (local = réseau de la maison, cloud = service en ligne). Ne jamais garder la valeur du modèle sans vérifier. Avec les deux, Gladys affiche le choix « préférer la connexion locale » (clé `GLADYS_PREFER_LOCAL`) : le code doit le lire.
- `countries` : codes pays ISO à 2 lettres (`["FR", "BE"]`) quand le service ne marche que dans certains pays (fournisseur d'énergie, opérateur, service national…). Sinon pas de champ (= monde entier) et le dire dans ton compte rendu final. Avec `countries`, `gladys_version` doit valoir au moins `>=5.3.0`.
- Langues : chaque texte multilingue du manifeste (`description`, `label`, `placeholder`, options, sections, déclencheurs, actions, widgets…) en `en`, `fr`, `de` et `es`. Pareil pour les textes montrés par le code (contenu des widgets, messages), quand le SDK le permet.
- `SECURITY.md` : le garder juste pour cette intégration (nom, lien vers l'onglet Security du dépôt).
