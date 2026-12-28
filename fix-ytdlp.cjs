#!/usr/bin/env node
/**
 * fix-ytdlp.cjs (v3)
 * ------------------------------------------------------------------
 * Remplace le binaire téléchargé par `youtube-dl-exec` par le build
 * "onedir" officiel de yt-dlp (asset "yt-dlp_linux.zip") : un dossier
 * déjà extrait (exécutable + dépendances .so dans _internal/), plutôt
 * que le build "onefile" (asset "yt-dlp_linux") qui doit se
 * ré-extraire lui-même dans /tmp à CHAQUE lancement.
 *
 * Installe aussi un binaire QuickJS (qjs) à côté, pour servir de
 * runtime JS aux défis anti-bot YouTube — voir le commentaire sur
 * JS_RUNTIMES dans src/utils/youtube.js pour le pourquoi (Node.js
 * consomme trop de RAM sur un hébergement contraint et se fait tuer
 * par l'OOM killer, code de sortie -9).
 *
 * Corrige, dans l'ordre chronologique où ces problèmes sont apparus :
 *   1. ImportError: unsupported Python version           (v1 du script)
 *   2. [PYI-xx:ERROR] Failed to extract .../*.so:
 *      decompression resulted in return code -1          (v2)
 *   3. Error running node process (returncode: -9)
 *      → résolution des défis JS tuée par manque de RAM   (v3, ici)
 *
 * Le #2 vient du mécanisme d'auto-extraction du build "onefile" qui
 * échoue sur cet hébergement (quota /tmp, redémarrages en cours
 * d'extraction, etc.). Le build "onedir" n'a plus besoin de s'auto-
 * extraire : le correctif est donc définitif pour cette classe
 * d'erreur, quelle qu'en soit la cause exacte côté serveur.
 *
 * Depuis la v4 : télécharge en priorité depuis le canal MASTER de yt-dlp
 * (yt-dlp-master-builds) plutôt que le canal stable. TikTok casse son
 * extracteur plus vite que les releases stables ne sortent (stable :
 * environ une fois par mois : master : plusieurs fois par semaine,
 * parfois par jour) — un correctif TikTok peut donc être disponible côté
 * master plusieurs jours, voire semaines, avant d'atterrir dans une
 * release stable. En repli automatique si master est injoignable
 * (panne GitHub ponctuelle, etc.) : retour sur le canal stable, pour ne
 * jamais rester bloqué sans binaire du tout.
 *
 * Dépendance : "adm-zip" (pure JS, aucune compilation native) doit
 * être dans package.json → dependencies. `npm install` s'en charge.
 *
 * Installation :
 *   `youtube-dl-exec` ne télécharge pas son binaire pendant `npm install`.
 *   boot.mjs lance ce script après l’installation des dépendances : une
 *   limite GitHub ne peut donc pas bloquer Baileys ni le démarrage du bot.
 * ------------------------------------------------------------------
 */

const fs = require('fs');
const path = require('path');
const https = require('https');

// Ordre d'essai : master (correctifs plus rapides) puis stable (filet de
// sécurité si master est injoignable). Voir le commentaire au-dessus de
// ce bloc pour le pourquoi de cet ordre.
const RELEASE_SOURCES = [
  {
    label: 'master',
    apiUrl: 'https://api.github.com/repos/yt-dlp/yt-dlp-master-builds/releases/latest',
    // L'URL d'asset ne passe pas par l'API GitHub. Elle est donc utilisable
    // lorsqu'une IP mutualisée a épuisé son quota API (cas AdKyNet).
    directUrl: 'https://github.com/yt-dlp/yt-dlp-master-builds/releases/latest/download/yt-dlp_linux.zip',
  },
  {
    label: 'stable',
    apiUrl: 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest',
    directUrl: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux.zip',
  },
];
const ASSET_NAME = 'yt-dlp_linux.zip';

// Binaire statique QuickJS-NG, ne nécessite aucun build ni dépendance
// système. Le nom du fichier doit être exactement "qjs" pour que yt-dlp
// le détecte automatiquement (sinon il faut passer le chemin complet, ce
// que fait déjà youtube.js).
const QJS_DOWNLOAD_URL =
  'https://github.com/quickjs-ng/quickjs/releases/latest/download/qjs-linux-x86_64';

function findYoutubeDlExecBinDir(startDir) {
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    const pkgDir = path.join(dir, 'node_modules', 'youtube-dl-exec');
    const candidate = path.join(pkgDir, 'bin');
    if (fs.existsSync(candidate)) return candidate;
    // Depuis la 1.82.27 le script d'installation de youtube-dl-exec est
    // désactivé : après un `npm install` neuf, le paquet existe mais son
    // dossier bin/ n'a jamais été créé. Avant, ce cas répondait « rien à
    // corriger » et le bot restait SANS binaire (ENOENT à chaque
    // téléchargement). On crée donc le dossier.
    if (fs.existsSync(pkgDir)) {
      fs.mkdirSync(candidate, { recursive: true });
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Essaie chaque source dans RELEASE_SOURCES dans l'ordre (master d'abord,
 * stable en repli) et retourne la première release exploitable trouvée —
 * c'est-à-dire qui contient bien l'asset attendu.
 */
async function fetchLatestRelease() {
  let lastErr;
  for (const source of RELEASE_SOURCES) {
    try {
      console.log(`[fix-ytdlp] Recherche de la dernière release yt-dlp (canal ${source.label})...`);
      const release = await httpGetJson(source.apiUrl);
      const asset = (release.assets || []).find((a) => a.name === ASSET_NAME);
      if (!asset) {
        throw new Error(`Asset "${ASSET_NAME}" introuvable dans la release ${source.label}.`);
      }
      console.log(`[fix-ytdlp] Release trouvée sur le canal ${source.label} : ${release.tag_name || release.name || '?'}`);
      return { asset, version: release.tag_name || release.name || null, label: source.label };
    } catch (err) {
      console.warn(`[fix-ytdlp] Canal ${source.label} indisponible (${err.message}), essai du suivant...`);
      lastErr = err;
    }
  }
  throw new Error(`Aucun canal yt-dlp accessible. Dernière erreur : ${lastErr?.message}`);
}

/**
 * Télécharge l'asset connu sans demander les métadonnées à l'API GitHub.
 * Les redirections vers le stockage des releases sont déjà suivies par
 * downloadFile(). Ce repli est surtout nécessaire sur les IP mutualisées.
 */
async function downloadLatestAsset(release, dest) {
  if (release?.asset?.browser_download_url) {
    await downloadFile(release.asset.browser_download_url, dest);
    return { version: release.version || null, label: release.label || 'API' };
  }

  let lastErr;
  for (const source of RELEASE_SOURCES) {
    try {
      console.log(`[fix-ytdlp] API GitHub indisponible : téléchargement direct du canal ${source.label}...`);
      await downloadFile(source.directUrl, dest);
      return { version: null, label: source.label };
    } catch (err) {
      console.warn(`[fix-ytdlp] Téléchargement direct ${source.label} échoué (${err.message}), essai du suivant...`);
      lastErr = err;
    }
  }
  throw new Error(`Aucun téléchargement direct yt-dlp accessible. Dernière erreur : ${lastErr?.message}`);
}

/** Exporté pour les tests de configuration hors réseau. */
function getYtDlpDirectSources() {
  return RELEASE_SOURCES.map(({ label, directUrl }) => ({ label, url: directUrl }));
}

/** Décision pure : ne remplace jamais un binaire utilisable sans version plus récente confirmée. */
function shouldInstallYtDlpBinary({ binaryOk, installedVersion, releaseVersion }) {
  if (!binaryOk) return true;
  return Boolean(releaseVersion && installedVersion !== releaseVersion);
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'fix-ytdlp-script' } }, (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`GitHub API a répondu HTTP ${res.statusCode}`));
        }
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

function downloadFile(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Trop de redirections HTTP.'));
    const request = https.get(url, { headers: { 'User-Agent': 'fix-ytdlp-script' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        // Les liens /releases/latest/download redirigent vers le stockage
        // GitHub. Ne crée aucun fichier temporaire avant d'avoir atteint la
        // réponse 200, ce qui évite une course close/unlink au premier hop.
        res.resume();
        const redirectedUrl = new URL(res.headers.location, url).toString();
        downloadFile(redirectedUrl, dest, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`Téléchargement du binaire : HTTP ${res.statusCode}`));
        return;
      }

      const file = fs.createWriteStream(dest);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        file.destroy();
        fs.unlink(dest, () => reject(err));
      };

      res.on('error', fail);
      file.on('error', fail);
      file.on('finish', () => {
        file.close((err) => {
          if (settled) return;
          if (err) return fail(err);
          settled = true;
          resolve();
        });
      });
      res.pipe(file);
    });

    request.on('error', reject);
  });
}

const VERSION_FILE = (binDir) => path.join(binDir, '.ytdlp-version');

function readInstalledVersion(binDir) {
  try {
    return fs.readFileSync(VERSION_FILE(binDir), 'utf8').trim();
  } catch {
    return null;
  }
}

function removePath(p) {
  const stat = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    fs.rmSync(p, { recursive: true, force: true });
  } else {
    fs.unlinkSync(p); // fichier normal OU symlink (jamais suivi par unlink)
  }
}

async function main({ checkForUpdates = true } = {}) {
  const binDir = findYoutubeDlExecBinDir(process.cwd());
  if (!binDir) {
    console.warn(
      '[fix-ytdlp] node_modules/youtube-dl-exec/bin introuvable — rien à corriger.'
    );
    return;
  }

  const linkPath = path.join(binDir, 'yt-dlp'); // ce que youtube-dl-exec exécute
  const extractedDir = path.join(binDir, 'yt-dlp_onedir'); // dossier réel du build
  const zipTmpPath = path.join(binDir, `yt-dlp_linux-${Date.now()}.zip`);
  const installed = readInstalledVersion(binDir);
  const binaryOk = fs.existsSync(path.join(extractedDir, 'yt-dlp_linux'));
  const qjsOk = fs.existsSync(path.join(binDir, 'qjs'));

  // Au démarrage, le bot réutilise le binaire fonctionnel déjà présent.
  // L'actualisation réseau est faite ensuite par le planificateur quotidien;
  // cela évite de consommer le quota GitHub à chaque redémarrage.
  if (binaryOk && qjsOk && !checkForUpdates) {
    console.log(`[fix-ytdlp] yt-dlp déjà présent (${installed || 'version inconnue'}) — vérification différée.`);
    return { version: installed || null };
  }

  let release = null;
  if (checkForUpdates) {
    try {
      release = await fetchLatestRelease();
    } catch (err) {
      // Ne jamais bloquer un binaire déjà fonctionnel à cause du quota API.
      console.warn(`[fix-ytdlp] API GitHub indisponible (${err.message}) — conservation du binaire actuel si présent.`);
    }
  }

  // Évite de retélécharger/réextraire si l'API a pu confirmer la version.
  if (binaryOk && qjsOk && installed && release?.version && installed === release.version) {
    console.log(`[fix-ytdlp] yt-dlp déjà à jour (${release.version}) — rien à télécharger.`);
    return { version: release.version };
  }

  if (shouldInstallYtDlpBinary({
    binaryOk,
    installedVersion: installed,
    releaseVersion: release?.version,
  })) {
    let AdmZip;
    try {
      AdmZip = require('adm-zip');
    } catch {
      throw new Error(
        "Le module 'adm-zip' n'est pas installé. Ajoute-le à package.json → dependencies, puis relance npm install."
      );
    }

    console.log(`[fix-ytdlp] Téléchargement de ${ASSET_NAME} (${installed || 'aucune version'} → ${release?.version || 'dernière version'})...`);
    const downloaded = await downloadLatestAsset(release, zipTmpPath);

    // Extraction dans un dossier TEMPORAIRE, puis échange atomique : avant,
    // l'ancien dossier était supprimé AVANT l'extraction. Si l'extraction
    // échouait (mémoire, disque, coupure), il ne restait plus aucun binaire
    // (lien symbolique cassé -> ENOENT à chaque téléchargement) jusqu'au
    // prochain redémarrage réussi.
    const stagingDir = `${extractedDir}.new`;
    try {
      console.log('[fix-ytdlp] Extraction...');
      removePath(stagingDir);
      fs.mkdirSync(stagingDir, { recursive: true });
      const zip = new AdmZip(zipTmpPath);
      zip.extractAllTo(stagingDir, true);
      const stagedBinary = path.join(stagingDir, 'yt-dlp_linux');
      if (!fs.existsSync(stagedBinary)) {
        throw new Error(`Extraction terminée mais binaire introuvable : ${stagedBinary}`);
      }
      fs.chmodSync(stagedBinary, 0o755);
      removePath(extractedDir);
      fs.renameSync(stagingDir, extractedDir);
    } catch (err) {
      removePath(stagingDir); // l'ancien binaire (s'il existe) reste intact
      throw err;
    } finally {
      try {
        fs.unlinkSync(zipTmpPath);
      } catch {
        // déjà supprimé ou jamais créé
      }
    }

    const realBinary = path.join(extractedDir, 'yt-dlp_linux');

    // bin/yt-dlp doit être un lien symbolique vers le vrai exécutable, pour
    // qu'il retrouve son dossier _internal/ (chemins résolus relativement
    // au binaire réel, pas au lien).
    removePath(linkPath);
    fs.symlinkSync('yt-dlp_onedir/yt-dlp_linux', linkPath);

    console.log(`[fix-ytdlp] Terminé — build onedir installé : ${extractedDir}`);
    console.log(`[fix-ytdlp] ${linkPath} -> yt-dlp_onedir/yt-dlp_linux`);
    fs.writeFileSync(VERSION_FILE(binDir), downloaded.version || 'direct-latest');
  }

  const qjsPath = path.join(binDir, 'qjs');
  if (fs.existsSync(qjsPath)) {
    console.log('[fix-ytdlp] QuickJS déjà présent — conservé.');
  } else {
    try {
      console.log('[fix-ytdlp] Téléchargement du runtime QuickJS (qjs)...');
      await downloadFile(QJS_DOWNLOAD_URL, qjsPath);
      fs.chmodSync(qjsPath, 0o755);
      console.log(`[fix-ytdlp] Terminé — QuickJS installé : ${qjsPath}`);
    } catch (err) {
      // Non bloquant : youtube.js retombe automatiquement sur le runtime
      // Node si ce binaire est absent.
      console.warn(`[fix-ytdlp] ⚠️  Échec installation QuickJS (${err.message}) — le bot utilisera Node.js à la place.`);
    }

  }

  return { version: release?.version || installed || null };
}

module.exports = {
  ensureYtDlpBinary: main,
  getYtDlpDirectSources,
  shouldInstallYtDlpBinary,
};

if (require.main === module) {
  main().catch((err) => {
    console.error('[fix-ytdlp] Échec :', err.message);
    // On ne bloque pas le déploiement pour autant : sortie 0.
    process.exit(0);
  });
}
