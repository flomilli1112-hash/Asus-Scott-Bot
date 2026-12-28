# Outils Agent IA

## Standard de contrat

Chaque outil exporte un objet standard :

- `name` : identifiant unique de l'outil ;
- `params` : paramètres attendus par l'outil ;
## Règles de conception

- on ne duplique pas la logique métier ;
- on réutilise les fonctions et utilitaires déjà présents dans le projet ;
- on ajoute seulement des adaptateurs légers autour de services existants ou d'API externes sûres.

## Fonctionnalité commune : Résolution automatique de la source de texte

Tous les outils de traitement de texte (translate, summarize, correct, rewrite_professional) utilisent désormais une logique commune de résolution de la source de texte, dans cet ordre de priorité :

1. **Texte direct extrait** : le contenu séparé de l'instruction est transmis à l'outil sans les mots de commande.
2. **Message cité (reply)** : si l'utilisateur répond à un message, son texte est utilisé.
3. **Texte du message actuel** : utilisé par les commandes classiques qui n'ont pas de source explicite distincte.
4. **Mémoire de session** : dernier recours pour les appels internes sans message courant.

Cette fonctionnalité est implémentée dans `src/agent/utils/textSourceResolver.js` et est réutilisée par tous les outils concernés.

⚠️ Exception : quand l'utilisateur est en mode agent et envoie juste une instruction du type « traduis ça » SANS répondre à un message et SANS fournir de texte, `agentService.js` intercepte la demande avant d'appeler l'outil (voir `hasExternalTextSource`) et demande une clarification — sinon l'étape 2 ci-dessus retomberait sur l'instruction elle-même et l'outil la traiterait au lieu de la cible.

## Outils présents

- `play` : Lecture de médias
- `sticker` : Création de stickers
- `ocr` : Reconnaissance optique de caractères
- `analyze_image` : Description d’une image ou réponse à une question visuelle
- `translate_text` : Traduction de texte (avec résolution automatique de la source)
- `download` : Téléchargement de médias
- `weather` : Météo
- `search` : Recherche web
- `tts` : Synthèse vocale
- `summarize_text` : Résumé de texte (avec résolution automatique de la source)
- `correct_text` : Correction de texte (avec résolution automatique de la source)
- `rewrite_professional` : Réécriture professionnelle (avec résolution automatique de la source)

## Utilisation des outils avec résolution automatique

Les outils `rewrite_professional`, `translate_text`, `summarize_text` et `correct_text` peuvent être utilisés de plusieurs manières :

1. **En répondant à un message** : le texte du message cité est utilisé.
2. **En fournissant un texte entre guillemets ou après un séparateur** (« : », « -> », « => ») dans l'instruction : ce texte est extrait et traité.
3. **Sans source externe** : l'agent répond par une demande de clarification au lieu de traiter l'instruction elle-même.

## Styles de réécriture disponibles

L'outil `rewrite_professional` réécrit un texte de manière formelle et professionnelle : structure améliorée, vocabulaire enrichi, ton soutenu. Contrairement aux autres outils de traitement, il ne prend pas de paramètre de style variable (une seule transformation : « professionnel »).
