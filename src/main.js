const { app, BrowserWindow, ipcMain, shell, dialog, Menu, Tray, nativeImage, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs/promises');
const fsSync = require('fs');
const crypto = require('crypto');
const os = require('os');
const https = require('https');
const { spawn } = require('child_process');
const { once } = require('events');
const { pipeline } = require('stream/promises');
const extractZip = require('extract-zip');
const DiscordRPC = require('discord-rpc');

const configPath = path.join(__dirname, '..', 'config', 'launcher.json');
const defaultInstance = path.join(app.getPath('appData'), '.epsilon');
const returnFromGameFlag = '--return-from-game';
let activeSession = null;
let hubWindow = null;
let tray = null;
let discordClient = null;
let discordActivity = null;
let discordRetryTimer = null;
let discordCleanup = Promise.resolve();
let gameState = 'idle';
let manualSync = null;
let autoUpdaterRef = null;
let updateAvailable = false;
let updateState = { state: 'checking', message: 'Recherche des mises à jour…', percent: 0 };
function assertUpdateComplete(){if(['checking','available','downloading','ready','failed','installing'].includes(updateState.state))throw new Error('Installez la mise à jour TomizeCorpLauncher avant de continuer.');}
app.setAppUserModelId('fr.tomizecorp.launcher');
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.quit();

function hardwareProfile() {
  const totalMemory=Math.round(os.totalmem()/1024/1024),cpuCount=Math.max(1,os.cpus()?.length||1);
  const lowEnd=totalMemory<=6144||cpuCount<=2;
  const maxMemory=totalMemory<=4096?1536:totalMemory<=6144?2048:totalMemory<=8192?2560:totalMemory<=12288?3072:4096;
  return{lowEnd,veryLowEnd:totalMemory<=4608,minMemory:lowEnd?512:1024,maxMemory,workers:lowEnd?4:Math.min(10,Math.max(6,Math.floor(cpuCount/2)))};
}

const downloadAgent = new https.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 16, timeout: 30000 });

async function prepareLowEndOptions(instancePath,resources) {
  if(!resources.veryLowEnd)return;
  const optionsPath=path.join(instancePath,'options.txt');
  if(fsSync.existsSync(optionsPath))return;
  const options=['renderDistance:6','simulationDistance:4','entityDistanceScaling:0.5','particles:2','mipmapLevels:0','biomeBlendRadius:0','maxFps:60','enableVsync:true'].join(os.EOL)+os.EOL;
  await fs.mkdir(instancePath,{recursive:true});await fs.writeFile(optionsPath,options,'utf8');
}

async function repairLegacyKeyBindings(instancePath) {
  const markerPath=path.join(instancePath,'.tomize-azerty-v1');
  const optionsPath=path.join(instancePath,'options.txt');
  if (!fsSync.existsSync(markerPath) || !fsSync.existsSync(optionsPath)) return;
  const options = await fs.readFile(optionsPath, 'utf8');
  if (/^version:\d+\r?$/m.test(options)) return;

  // The old setup wrote modern key names into files that Minecraft reads as legacy options.
  const injectedBindings = /^key_key\.(?:forward:key\.keyboard\.w|left:key\.keyboard\.a|back:key\.keyboard\.s|right:key\.keyboard\.d|drop:key\.keyboard\.q)(?:\r?\n|$)/gm;
  const repaired = options.replace(injectedBindings, '');
  if (repaired !== options) await fs.writeFile(optionsPath, repaired, 'utf8');
}

async function enableTomizeResourcePack(instancePath) {
  const optionsPath=path.join(instancePath,'options.txt');
  await fs.mkdir(instancePath,{recursive:true});
  let options=fsSync.existsSync(optionsPath)?await fs.readFile(optionsPath,'utf8'):'';
  const packName='file/TomizeCorpUI';
  const linePattern=/^resourcePacks:(.*)$/m;
  let packs=[];
  const match=options.match(linePattern);
  if(match){try{packs=JSON.parse(match[1]);}catch{}}
  if(!Array.isArray(packs))packs=[];
  // Le pack EPSILON est obligatoire, y compris sur les anciennes installations.
  if(!packs.includes(packName))packs.push(packName);
  const newLine=`resourcePacks:${JSON.stringify(packs)}`;
  options=match?options.replace(linePattern,newLine):`${options}${options&&!options.endsWith(os.EOL)?os.EOL:''}${newLine}${os.EOL}`;
  const incompatiblePattern=/^incompatibleResourcePacks:(.*)$/m;
  const incompatibleMatch=options.match(incompatiblePattern);
  if(incompatibleMatch){
    let incompatible=[];try{incompatible=JSON.parse(incompatibleMatch[1]);}catch{}
    if(Array.isArray(incompatible)){
      incompatible=incompatible.filter(name=>name!==packName);
      options=options.replace(incompatiblePattern,`incompatibleResourcePacks:${JSON.stringify(incompatible)}`);
    }
  }
  await fs.writeFile(optionsPath,options,'utf8');
}

const musicPreferencePattern=/^soundCategory_music:([^\r\n]+)$/m;
async function restoreMusicPreference(instancePath) {
  const preferencePath=path.join(instancePath,'.tomize-player-preferences.json');
  const optionsPath=path.join(instancePath,'options.txt');
  if(!fsSync.existsSync(preferencePath)||!fsSync.existsSync(optionsPath))return;
  try{
    const preferences=await readJson(preferencePath),music=Number(preferences.music);
    if(!Number.isFinite(music)||music<0||music>1)return;
    const options=await fs.readFile(optionsPath,'utf8'),value=String(music);
    const updated=musicPreferencePattern.test(options)?options.replace(musicPreferencePattern,`soundCategory_music:${value}`):`${options}${options&&!options.endsWith(os.EOL)?os.EOL:''}soundCategory_music:${value}${os.EOL}`;
    if(updated!==options)await fs.writeFile(optionsPath,updated,'utf8');
  }catch(error){console.warn('Restauration du volume musical impossible :',error.message);}
}

function watchMusicPreference(instancePath) {
  const preferencePath=path.join(instancePath,'.tomize-player-preferences.json');
  const optionsPath=path.join(instancePath,'options.txt');
  const capture=async()=>{
    if(!fsSync.existsSync(optionsPath))return;
    try{
      const match=(await fs.readFile(optionsPath,'utf8')).match(musicPreferencePattern),music=match?Number(match[1]):NaN;
      if(Number.isFinite(music)&&music>=0&&music<=1){
        const temporary=`${preferencePath}.tmp`;
        await fs.writeFile(temporary,JSON.stringify({music},null,2),'utf8');
        await fs.rename(temporary,preferencePath).catch(async()=>{await fs.unlink(preferencePath).catch(()=>{});await fs.rename(temporary,preferencePath);});
      }
    }catch(error){console.warn('Sauvegarde du volume musical impossible :',error.message);}
  };
  let pending = Promise.resolve();
  const queueCapture = () => { pending = pending.then(capture); };
  fsSync.watchFile(optionsPath, { interval: 500, persistent: false }, queueCapture);
  queueCapture();
  return async () => {
    fsSync.unwatchFile(optionsPath, queueCapture);
    await pending;
    await capture();
  };
}

async function readJson(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }
const scrypt = (password, salt) => new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key.toString('hex'))));
async function localAccounts() { try { return await readJson(path.join(app.getPath('userData'),'accounts.json')); } catch (_) { return {}; } }
async function saveLocalAccounts(accounts) { await fs.mkdir(app.getPath('userData'),{recursive:true});await fs.writeFile(path.join(app.getPath('userData'),'accounts.json'),JSON.stringify(accounts,null,2)); }
function validateCredentials(value) { const username=String(value?.username||'').trim(),password=String(value?.password||'');if(!/^[A-Za-z0-9_]{3,16}$/.test(username))throw new Error('Pseudo invalide (3 à 16 caractères).');if(password.length<8||password.length>128)throw new Error('Le mot de passe doit contenir 8 à 128 caractères.');return{username,password}; }
const sessionFile = () => path.join(app.getPath('userData'),'tomize-session.bin');
async function saveAccountToken(token) { if(!safeStorage.isEncryptionAvailable())throw new Error('Le stockage sécurisé du système est indisponible.');await fs.writeFile(sessionFile(),safeStorage.encryptString(token)); }
async function loadAccountToken() { try{return safeStorage.decryptString(await fs.readFile(sessionFile()));}catch(_){return '';} }
async function clearAccountToken() { await fs.unlink(sessionFile()).catch(()=>{}); }
async function accountApi(route,{method='GET',body,token}={}) {
  const settings=await loadSettings(),base=String(settings.accountApiUrl||'').replace(/\/$/,'');
  if(!/^https:\/\//i.test(base))throw new Error('Le service de comptes TomizeCorp n’est pas configuré.');
  let response;
  try{response=await fetch(`${base}${route}`,{method,headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});}catch(_){throw new Error('Le service de comptes TomizeCorp est indisponible.');}
  let result={};try{result=await response.json();}catch(_){}
  if(!response.ok)throw Object.assign(new Error(result.error||`Erreur du service de comptes (${response.status}).`),{status:response.status});
  return result;
}
async function setRemoteSession(result,rememberSession=true) {
  activeSession={type:'remote',name:result.account.username,id:result.account.id,token:result.token};
  const complete=await accountApi('/v1/me',{token:result.token});await cacheRemoteSkin(complete.account);
  if(rememberSession)await saveAccountToken(result.token);else await clearAccountToken();
  const settings=await loadSettings();await saveSettings({...settings,username:result.account.username,displayName:result.account.username,profileId:result.account.id,authMode:'epsilon',rememberSession});
  return{name:result.account.username,mode:'epsilon'};
}
async function cacheRemoteSkin(account) {
  if(!account?.skin)return '';
  const data=Buffer.from(account.skin,'base64'),skinsDir=path.join(app.getPath('userData'),'skins');await fs.mkdir(skinsDir,{recursive:true});
  const target=path.join(skinsDir,`${account.id}.png`);await fs.writeFile(target,data);if(activeSession?.type==='remote')activeSession.skinPath=target;return target;
}
async function remoteSession(required=true) {
  const token=activeSession?.type==='remote'?activeSession.token:await loadAccountToken();
  if(!token){if(required)throw new Error('Reconnectez-vous à votre compte TomizeCorp.');return null;}
  try{const result=await accountApi('/v1/me',{token});activeSession={type:'remote',name:result.account.username,id:result.account.id,token};await cacheRemoteSkin(result.account);return{token,...result};}catch(error){if(error.status===401){await clearAccountToken();activeSession=null;}throw error;}
}
function isCurrentDiscordActivity(activity) {
  return activity === discordActivity && !app.isQuitting;
}

function retryDiscordActivity(activity) {
  if (!isCurrentDiscordActivity(activity)) return;
  clearTimeout(discordRetryTimer);
  discordRetryTimer = setTimeout(() => connectDiscordActivity(activity).catch(() => {}), 10000);
}

async function connectDiscordActivity(activity) {
  const settings = await loadSettings();
  if (!isCurrentDiscordActivity(activity)) return;
  const discord = settings.discord || {};
  const epsilon = activity.mode === 'epsilon';
  const clientId = epsilon ? discord.epsilonApplicationId : discord.tomizeCorpApplicationId;
  if (!/^\d{17,20}$/.test(clientId || '')) return;

  DiscordRPC.register(clientId);
  const client = new DiscordRPC.Client({ transport: 'ipc' });
  const connection = { client, ready: false };
  discordClient = connection;
  const reconnect = () => {
    if (discordClient !== connection) return;
    discordClient = null;
    client.destroy().catch(() => {});
    retryDiscordActivity(activity);
  };
  client.once('disconnected', reconnect);
  client.on('error', reconnect);

  try {
    await client.login({ clientId });
    if (discordClient !== connection || !isCurrentDiscordActivity(activity)) {
      client.destroy().catch(() => {});
      return;
    }
    connection.ready = true;
    const presence = {
      details: epsilon ? 'Survie EPSILON' : 'TomizeCorp',
      state: epsilon ? 'En jeu' : 'Dans le launcher',
      timestamps: { start: activity.startedAt },
      type: 0,
      instance: false
    };
    if (epsilon) presence.name = 'Epsilon';
    const publish = activity => client.request('SET_ACTIVITY', { pid: process.pid, activity });
    try {
      await publish({
        ...presence,
        assets: {
          large_image: epsilon ? discord.epsilonLargeImageKey : discord.tomizeCorpLargeImageKey,
          large_text: epsilon ? 'Epsilon' : 'TomizeCorp'
        }
      });
    } catch (error) {
      if (discordClient === connection && isCurrentDiscordActivity(activity)) {
        await publish(presence);
      }
    }
  } catch (error) {
    reconnect();
  }
}

async function closeDiscordConnection({ client, ready }) {
  if (ready) {
    let timeout;
    try {
      await Promise.race([
        client.clearActivity(process.pid),
        new Promise(resolve => { timeout = setTimeout(resolve, 750); })
      ]);
    } catch (_) {
      // Discord may close its IPC connection before acknowledging the clear.
    } finally {
      clearTimeout(timeout);
    }
  }
  client.destroy().catch(() => {});
}

async function replaceDiscordActivity(activity) {
  discordActivity = activity;
  clearTimeout(discordRetryTimer);
  const previous = discordClient;
  discordClient = null;
  // Both Discord modes use the launcher's PID, so retire the old presence before sending a new one.
  if (previous) discordCleanup = discordCleanup.then(() => closeDiscordConnection(previous));
  await discordCleanup;
  if (activity && isCurrentDiscordActivity(activity)) await connectDiscordActivity(activity);
}

function setDiscordMode(mode) {
  return replaceDiscordActivity({ mode, startedAt: Date.now() });
}
function configureAutoUpdater() {
  if(!app.isPackaged){updateState={state:'disabled'};return;}
  const { autoUpdater } = require('electron-updater');
  autoUpdaterRef=autoUpdater;autoUpdater.autoDownload=false;autoUpdater.autoInstallOnAppQuit=true;autoUpdater.allowPrerelease=false;
  const publish=value=>{updateState=value;if(hubWindow&&!hubWindow.isDestroyed()&&!hubWindow.webContents.isDestroyed())hubWindow.webContents.send('update-state',value);};
  autoUpdater.on('checking-for-update',()=>publish({state:'checking',message:'Recherche des mises à jour…',percent:0}));
  autoUpdater.on('update-available',info=>{updateAvailable=true;publish({state:'available',version:info.version,message:'Une nouvelle version de TomizeCorpLauncher est disponible.',percent:0});});
  autoUpdater.on('download-progress',progress=>publish({state:'downloading',message:'Téléchargement de la mise à jour…',version:updateState.version,percent:Math.max(0,Math.min(100,Math.round(progress.percent||0))),transferred:progress.transferred,total:progress.total}));
  autoUpdater.on('update-downloaded',info=>{publish({state:'installing',version:info.version,message:'Installation en cours…',percent:100});setTimeout(()=>autoUpdater.quitAndInstall(true,true),700);});
  autoUpdater.on('update-not-available',()=>publish({state:'none'}));
  autoUpdater.on('error',error=>{console.warn('Auto-update:',error.message);publish(updateAvailable?{state:'failed',message:'Le téléchargement a échoué. Réessayez pour continuer.',percent:0}:{state:'error',message:'Vérification impossible. Le launcher démarre en mode hors ligne.'});});
  publish({state:'checking',message:'Recherche des mises à jour…',percent:0});
  autoUpdater.checkForUpdates().catch(error=>publish({state:'error',message:error.message}));
}
async function loadSettings() {
  const base = await readJson(configPath);
  const userPath = path.join(app.getPath('userData'), 'settings.json');
  let user = {};
  try { user = await readJson(userPath); } catch (_) {}
  return { ...base, instancePath: defaultInstance, javaPath: '', username: '', authMode: '', displayName: '', profileId: '', rememberSession: true, favorites: [], ...user };
}
async function saveSettings(value) {
  const clean = { instancePath: value.instancePath, javaPath: value.javaPath, username: value.username, authMode: value.authMode, displayName: value.displayName, profileId: value.profileId || '', rememberSession: value.rememberSession !== false, favorites: Array.isArray(value.favorites) ? [...new Set(value.favorites.map(String))] : [] };
  await fs.mkdir(app.getPath('userData'), { recursive: true });
  await fs.writeFile(path.join(app.getPath('userData'), 'settings.json'), JSON.stringify(clean, null, 2));
  return loadSettings();
}
async function imageDataUrl(url) {
  const response=await fetch(url,{signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error(`HTTP ${response.status}`);
  const type=(response.headers.get('content-type')||'').split(';')[0];
  if(type!=='image/png')throw new Error('Format de skin officiel invalide.');
  const data=Buffer.from(await response.arrayBuffer());
  if(data.length>2*1024*1024)throw new Error('Skin officiel trop volumineux.');
  return `data:image/png;base64,${data.toString('base64')}`;
}
async function officialSkinPreview(profileId,username) {
  try {
    let id=String(profileId||'').replaceAll('-','');
    if(!/^[a-f0-9]{32}$/i.test(id)){
      const profile=await fetch(`https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(username)}`,{signal:AbortSignal.timeout(10000)});
      if(!profile.ok)return '';
      id=String((await profile.json()).id||'');
    }
    const response=await fetch(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`,{signal:AbortSignal.timeout(10000)});
    if(!response.ok)return '';
    const property=(await response.json()).properties?.find(item=>item.name==='textures')?.value;
    if(!property)return '';
    const texture=JSON.parse(Buffer.from(property,'base64').toString('utf8')).textures?.SKIN?.url;
    const secureTexture=String(texture||'').replace(/^http:\/\/textures\.minecraft\.net\//i,'https://textures.minecraft.net/');
    return /^https:\/\/textures\.minecraft\.net\//i.test(secureTexture)?await imageDataUrl(secureTexture):'';
  } catch (_) { return ''; }
}
function fileHash(file, algorithm) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm);
    const input = fsSync.createReadStream(file);
    input.on('error', reject);
    input.on('data', chunk => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
  });
}

function safeTarget(root, relative) {
  const normalized = relative.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('../')) throw new Error(`Chemin refusé : ${relative}`);
  const target = path.resolve(root, normalized);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error(`Chemin hors instance : ${relative}`);
  return target;
}

function installationProgress(win, percent, message) {
  if (!win.isDestroyed()) win.webContents.send('sync-progress', { percent, message });
}

async function retryInstallation(task, label, onRetry) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      const permanentHttpError = error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
      const permanentFileError = ['ENOSPC', 'EACCES', 'EROFS', 'EISDIR', 'ENOENT'].includes(error.code);
      if (attempt === 3 || permanentHttpError || permanentFileError) {
        throw new Error(`${label} : ${error.message}`, { cause: error });
      }
      onRetry?.(attempt + 1);
      await new Promise(resolve => setTimeout(resolve, attempt * 500));
    }
  }
}

async function runFileJobs(items, perform, concurrency = hardwareProfile().workers) {
  let index = 0;
  let failure;
  async function worker() {
    while (!failure && index < items.length) {
      try {
        await perform(items[index++]);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failure) throw failure;
}

function download(url, destination, { onProgress, digest } = {}, redirects = 5) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { agent: downloadAgent }, response => {
      const status = response.statusCode;
      if ([301, 302, 303, 307, 308].includes(status)) {
        response.destroy();
        if (!response.headers.location || redirects === 0) {
          reject(new Error('Redirection de téléchargement invalide.'));
          return;
        }
        try {
          const next = new URL(response.headers.location, url);
          resolve(download(next, destination, { onProgress, digest }, redirects - 1));
        } catch (error) {
          reject(error);
        }
        return;
      }
      if (status !== 200) {
        response.destroy();
        reject(Object.assign(new Error(`HTTP ${status}`), { status }));
        return;
      }
      const total = Number(response.headers['content-length'] || 0);
      if (digest || (onProgress && total > 0)) {
        let received = 0;
        response.on('data', chunk => {
          digest?.update(chunk);
          received += chunk.length;
          if (total > 0) onProgress?.(received / total);
        });
      }
      pipeline(response, fsSync.createWriteStream(destination)).then(resolve, reject);
    });
    request.setTimeout(30000, () => request.destroy(new Error('Délai de téléchargement dépassé.')));
    request.on('error', reject);
  });
}

async function installVerifiedFile({ source, target, hash, algorithm }, onRetry) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${crypto.randomUUID()}.download`;
  const label = `Installation de ${path.basename(target)}`;
  try {
    await retryInstallation(async () => {
      let actual;
      if (/^https:\/\//i.test(source)) {
        const digest = crypto.createHash(algorithm);
        await download(source, temporary, { digest });
        actual = digest.digest('hex');
      } else {
        await fs.copyFile(source, temporary);
        actual = await fileHash(temporary, algorithm);
      }
      if (actual !== hash.toLowerCase()) {
        throw new Error(`Empreinte ${algorithm.toUpperCase()} incorrecte.`);
      }
    }, label, onRetry);
    await retryInstallation(() => fs.rename(temporary, target), label, onRetry);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

async function obtainManifest(settings, onRetry) {
  if (!/^https:\/\//i.test(settings.manifestUrl)) {
    return readJson(path.resolve(path.dirname(configPath), settings.manifestUrl));
  }
  return retryInstallation(async () => {
    const temporary = path.join(app.getPath('temp'), `epsilon-manifest-${crypto.randomUUID()}.json`);
    try {
      await download(settings.manifestUrl, temporary);
      const manifest = await readJson(temporary);
      if (!Array.isArray(manifest?.files)) throw new Error('Liste de fichiers absente.');
      return manifest;
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }, 'Lecture du manifeste', onRetry);
}

const isShaderPack = file => file.replace(/\\/g, '/').toLowerCase().startsWith('shaderpacks/');

async function synchronize(win, settings, { start = 0, end = 100 } = {}) {
  const root = path.resolve(settings.instancePath);
  await fs.mkdir(root, { recursive: true });
  installationProgress(win, start, 'Lecture du manifeste EPSILON…');
  const manifest = await obtainManifest(settings, attempt => {
    installationProgress(win, start, `Nouvelle lecture du manifeste (${attempt}/3)…`);
  });
  if (!Array.isArray(manifest?.files)) throw new Error('Le manifeste ne contient pas de liste de fichiers.');

  const managed = new Map();
  for (const entry of manifest.files) {
    if (typeof entry?.path !== 'string') throw new Error('Chemin manquant dans le manifeste.');
    if (isShaderPack(entry.path)) continue;
    if (!/^[a-f0-9]{64}$/i.test(entry.sha256) || typeof entry.url !== 'string' || !entry.url) {
      throw new Error(`Entrée invalide dans le manifeste : ${entry.path}`);
    }
    const target = safeTarget(root, entry.path);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (managed.has(key)) throw new Error(`Fichier en double dans le manifeste : ${entry.path}`);
    const source = /^https:\/\//i.test(entry.url) ? entry.url : path.resolve(path.dirname(configPath), entry.url);
    managed.set(key, { name: entry.path, target, source, hash: entry.sha256.toLowerCase(), algorithm: 'sha256' });
  }

  const previousPath = path.join(root, '.epsilon-managed.json');
  const previous = await readJson(previousPath).catch(() => ({}));
  const files = [...managed.values()];
  const fingerprints = Object.create(null);
  let changed = 0;
  let completed = 0;
  const percent = () => Math.round(start + (end - start) * completed / Math.max(1, files.length));

  await runFileJobs(files, async item => {
    let stat = await fs.stat(item.target).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    const cached = previous?.fingerprints?.[item.name];
    const verified = stat?.isFile() && cached?.hash === item.hash && cached.size === stat.size
      && cached.mtime === stat.mtimeMs && cached.ctime === stat.ctimeMs;
    if (!verified && (!stat?.isFile() || await fileHash(item.target, item.algorithm) !== item.hash)) {
      await installVerifiedFile(item, attempt => {
        installationProgress(win, percent(), `Reprise de ${item.name} (${attempt}/3)…`);
      });
      stat = await fs.stat(item.target);
      changed++;
    }
    fingerprints[item.name] = { hash: item.hash, size: stat.size, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
    completed++;
    if (completed % 25 === 0) installationProgress(win, percent(), `Fichiers EPSILON ${completed}/${files.length}`);
  });

  // Remove obsolete managed files after the replacements have been verified.
  for (const name of Array.isArray(previous?.files) ? previous.files : []) {
    if (typeof name !== 'string' || isShaderPack(name)) continue;
    const target = safeTarget(root, name);
    const key = process.platform === 'win32' ? target.toLowerCase() : target;
    if (!managed.has(key)) await retryInstallation(() => fs.rm(target, { force: true }), `Suppression de ${name}`);
  }

  const temporary = `${previousPath}.tmp`;
  const manifestState = { version: manifest.version, files: files.map(item => item.name), fingerprints };
  try {
    await fs.writeFile(temporary, JSON.stringify(manifestState));
    await retryInstallation(() => fs.rename(temporary, previousPath), 'Enregistrement du manifeste');
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
  installationProgress(win, end, changed ? `${changed} fichier(s) EPSILON mis à jour` : 'Fichiers EPSILON à jour');
  return { changed, total: files.length };
}

function offlineUuid(name) {
  const bytes = crypto.createHash('md5').update(`OfflinePlayer:${name}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.toString('hex'); return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
async function checkJava(javaPath) {
  if (!javaPath || !fsSync.existsSync(javaPath)) throw new Error('Java est absent.');
  const consoleJava = path.join(path.dirname(javaPath), 'java.exe');
  const probe = process.platform === 'win32' && path.basename(javaPath).toLowerCase() === 'javaw.exe'
    && fsSync.existsSync(consoleJava) ? consoleJava : javaPath;
  return new Promise((resolve, reject) => {
    const child = spawn(probe, ['-version'], { windowsHide: true, timeout: 10000 });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => { output += chunk; });
    }
    child.once('error', reject);
    child.once('close', code => {
      const match = output.match(/version "(\d+)/);
      if (code === 0 && match && Number(match[1]) >= 21) resolve();
      else reject(new Error('Java 21 ou supérieur est nécessaire.'));
    });
  });
}

async function findJava(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const item = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findJava(item);
      if (found) return found;
    } else {
      const executable = process.platform === 'win32' ? 'javaw.exe' : 'java';
      if (entry.name.toLowerCase() === executable && path.basename(dir).toLowerCase() === 'bin') return item;
    }
  }
  return null;
}

async function ensureJava(settings, report) {
  try {
    await checkJava(settings.javaPath);
    return settings.javaPath;
  } catch (_) {}

  const runtimeRoot = path.resolve(settings.instancePath, 'runtime', 'java-21');
  try {
    const existing = await findJava(runtimeRoot);
    if (existing) {
      await checkJava(existing);
      return existing;
    }
  } catch (_) {}

  const platform = process.platform === 'darwin' ? 'mac' : 'windows';
  if (!['darwin', 'win32'].includes(process.platform)) throw new Error('Ce système n’est pas encore pris en charge.');
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x64';
  const url = `https://api.adoptium.net/v3/binary/latest/21/ga/${platform}/${arch}/jre/hotspot/normal/eclipse`;
  await fs.mkdir(runtimeRoot, { recursive: true });

  return retryInstallation(async () => {
    const directory = await fs.mkdtemp(path.join(runtimeRoot, 'runtime-'));
    const archive = path.join(directory, platform === 'mac' ? 'java.tar.gz' : 'java.zip');
    let complete = false;
    try {
      report(5, 'Téléchargement de Java 21…');
      let downloaded = 0;
      await download(url, archive, {
        onProgress: ratio => {
          const percent = Math.floor(ratio * 100);
          if (percent <= downloaded) return;
          downloaded = percent;
          report(Math.round(5 + ratio * 18), `Téléchargement de Java 21 — ${percent} %`);
        }
      });
      report(24, 'Préparation du moteur Java…');
      if (platform === 'mac') await require('tar').x({ file: archive, cwd: directory });
      else await extractZip(archive, { dir: directory });
      const executable = await findJava(directory);
      if (!executable) throw new Error('Le runtime Java téléchargé est incomplet.');
      await checkJava(executable);
      complete = true;
      return executable;
    } finally {
      if (!complete && path.dirname(directory) === runtimeRoot) {
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
      } else {
        await fs.unlink(archive).catch(() => {});
      }
    }
  }, 'Installation de Java 21', attempt => {
    report(5, `Reprise de l’installation de Java (${attempt}/3)…`);
  });
}

async function prepareMinecraftFiles(instancePath, minecraftVersion, reportProgress) {
  const { getVersionList, installVersion, installFabric, installResolvedLibraries } = await import('@xmcl/installer');
  const { Version, MinecraftFolder, diagnose } = await import('@xmcl/core');
  const folder = MinecraftFolder.from(instancePath);
  const loader = '0.19.3';
  const fabricVersion = `${minecraftVersion}-fabric${loader}`;

  async function ensureProfile(id, valid, installProfile, percent, name) {
    const file = folder.getVersionJson(id);
    async function isReady() {
      const profile = await readJson(file).catch(error => {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
      });
      return profile?.id === id && valid(profile);
    }
    if (await isReady()) return;
    reportProgress(percent, `Préparation de ${name}…`);
    await retryInstallation(async () => {
      await fs.rm(file, { force: true });
      await installProfile();
      if (!await isReady()) throw new Error('Profil Minecraft incomplet.');
    }, `Préparation de ${name}`, attempt => {
      reportProgress(percent, `Reprise de la préparation de ${name} (${attempt}/3)…`);
    });
  }

  const metadataFetch = async (url, options) => {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(30000) });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    return response;
  };
  await ensureProfile(minecraftVersion, profile => profile.downloads?.client?.sha1 && profile.assetIndex?.sha1, async () => {
    const manifest = await getVersionList({ fetch: metadataFetch });
    const entry = manifest.versions?.find(item => item.id === minecraftVersion);
    if (!entry) throw new Error(`Version ${minecraftVersion} introuvable dans le manifeste Minecraft.`);
    await installVersion(entry, instancePath);
  }, 43, `Minecraft ${minecraftVersion}`);
  await ensureProfile(fabricVersion, profile => profile.inheritsFrom === minecraftVersion && typeof profile.mainClass === 'string', () => {
    return installFabric({ minecraftVersion, version: loader, minecraft: instancePath, side: 'client', fetch: metadataFetch });
  }, 55, 'Fabric');

  const version = await Version.parse(folder, fabricVersion);
  const index = version.assetIndex;
  const logging = version.logging?.client?.file;
  const metadata = [{ source: index.url, target: folder.getAssetsIndex(version.assets), hash: index.sha1, algorithm: 'sha1' }];
  if (logging) {
    metadata.push({ source: logging.url, target: folder.getLogConfig(logging.id), hash: logging.sha1, algorithm: 'sha1' });
  }
  await runFileJobs(metadata, async item => {
    const current = await fileHash(item.target, item.algorithm).catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (current === item.hash) return;
    reportProgress(61, 'Téléchargement des fichiers de configuration Minecraft…');
    await installVerifiedFile(item, attempt => {
      reportProgress(61, `Reprise des fichiers de configuration (${attempt}/3)…`);
    });
  });

  reportProgress(66, 'Vérification des fichiers Minecraft…');
  const report = await diagnose(fabricVersion, instancePath);
  const issues = [...new Map(report.issues.map(issue => [issue.file, issue])).values()];
  if (!issues.length) return version;

  let completed = 0;
  const percent = () => 68 + Math.round(27 * completed / issues.length);
  const progress = () => reportProgress(percent(), `Installation des fichiers Minecraft ${completed}/${issues.length}`);
  const { lowEnd, workers } = hardwareProfile();
  const downloadConcurrency = lowEnd ? 8 : Math.min(24, workers * 3);
  progress();

  await runFileJobs(issues, async issue => {
    const onRetry = attempt => reportProgress(percent(), `Reprise de ${path.basename(issue.file)} (${attempt}/3)…`);
    if (issue.role === 'library' && issue.library && !issue.library.download.sha1) {
      await retryInstallation(() => installResolvedLibraries([issue.library], instancePath), `Installation de ${path.basename(issue.file)}`, onRetry);
    } else {
      const downloadInfo = issue.role === 'library' ? issue.library?.download
        : issue.role === 'minecraftJar' ? version.downloads.client : null;
      const hash = issue.role === 'asset' ? issue.expectedChecksum : downloadInfo?.sha1;
      const source = issue.role === 'asset'
        ? `https://resources.download.minecraft.net/${hash?.slice(0, 2)}/${hash}`
        : downloadInfo?.url;
      if (!/^https:\/\//i.test(source || '') || !/^[a-f0-9]{40}$/i.test(hash)) {
        throw new Error(`Impossible de réparer ${path.basename(issue.file)} (${issue.role}).`);
      }
      await installVerifiedFile({ source, target: issue.file, hash, algorithm: 'sha1' }, onRetry);
    }
    completed++;
    if (completed % 25 === 0 || completed === issues.length) progress();
  }, downloadConcurrency);

  return version;
}

async function prepareGameInstallation(settings, username, win) {
  await synchronize(win, settings, { end: 18 });

  // Sum the independent phases so a retry cannot move the overall bar backwards.
  let javaProgress = 0;
  let minecraftProgress = 0;
  async function prepareJava() {
    const javaPath = await ensureJava(settings, (percent, message) => {
      javaProgress = Math.max(javaProgress, percent);
      installationProgress(win, 18 + javaProgress + minecraftProgress, message);
    });
    await saveSettings({ ...settings, username, javaPath });
    javaProgress = 24;
    installationProgress(win, 42 + minecraftProgress, 'Java 21 prêt');
    return javaPath;
  }

  const [java, minecraft] = await Promise.allSettled([
    prepareJava(),
    prepareMinecraftFiles(settings.instancePath, settings.minecraftVersion, (percent, message) => {
      minecraftProgress = Math.max(minecraftProgress, percent - 42);
      installationProgress(win, 18 + javaProgress + minecraftProgress, message);
    })
  ]);
  if (java.status === 'rejected') throw java.reason;
  if (minecraft.status === 'rejected') throw minecraft.reason;
  return { javaPath: java.value, version: minecraft.value };
}

async function installAndLaunch(win, profile) {
  const settings = await loadSettings();
  const serverStatus=await accountApi('/v1/server-status').catch(error=>{
    console.warn('Statut EPSILON indisponible :',error.message);
    return{online:true};
  });
  if(serverStatus.online===false)throw new Error(serverStatus.message||'EPSILON est temporairement en maintenance.');
  if(settings.authMode==='microsoft'&&!activeSession)await authenticateMicrosoft(settings.rememberSession);
  const microsoft = settings.authMode === 'microsoft' && activeSession;
  const username = String(microsoft ? activeSession.name : (profile?.username || settings.username || '')).trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) throw new Error('Le pseudo doit contenir 3 à 16 lettres, chiffres ou _.');
  const { javaPath, version } = await prepareGameInstallation(settings, username, win);
  const { launch } = await import('@xmcl/core');
  installationProgress(win, 96, 'Démarrage de Minecraft…');
  const account=microsoft?null:(await localAccounts())[username.toLowerCase()];
  const remoteSkin=activeSession?.type==='remote'?activeSession.skinPath:'';
  const skinPath=remoteSkin&&fsSync.existsSync(remoteSkin)?remoteSkin:(account?.skinPath&&fsSync.existsSync(account.skinPath)?account.skinPath:'');
  const resources=hardwareProfile();
  await prepareLowEndOptions(settings.instancePath,resources);
  await repairLegacyKeyBindings(settings.instancePath);
  await enableTomizeResourcePack(settings.instancePath);
  await restoreMusicPreference(settings.instancePath);
  const jvmArgs=['-XX:+UseG1GC','-XX:MaxGCPauseMillis=100','-XX:+UseStringDeduplication',...(resources.lowEnd?['-XX:G1HeapRegionSize=4M']:[]),...(skinPath?[`-Depsilon.skin=${skinPath}`,`-Depsilon.username=${username}`]:[])];
  const child = await launch({ gamePath: settings.instancePath, javaPath, version, versionName: 'TomizeCorp', versionType: 'TomizeCorp', gameName: 'TomizeCorp', gameProfile: { name: username, id: microsoft ? activeSession.id : offlineUuid(username) }, accessToken: microsoft ? activeSession.accessToken : '0', userType: microsoft ? 'mojang' : 'legacy', launcherName: 'TomizeCorpLauncher', launcherBrand: 'TomizeCorp', minMemory: resources.minMemory, maxMemory: resources.maxMemory, extraJVMArgs:jvmArgs, extraExecOption: { detached: true, stdio: ['ignore', 'ignore', 'pipe'] } });
  await trackMinecraftProcess(child, win, settings.instancePath, version.id);
  return { started: true };
}

async function trackMinecraftProcess(child, win, instancePath, version) {
  const stopMusicWatcher = watchMusicPreference(instancePath);
  let hideTimer;
  let stderr = '';
  let started = false;
  const diagnosticPath = path.join(instancePath, 'logs', 'launcher-crash.log');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-32768); });
  child.once('close', (code, signal) => {
    if (!started || (code === 0 && !signal)) return;
    const report = `${new Date().toISOString()} — Minecraft ${version}\nSortie : ${signal || code}\n\n${stderr}`;
    fs.mkdir(path.dirname(diagnosticPath), { recursive: true })
      .then(() => fs.writeFile(diagnosticPath, report, 'utf8'))
      .catch(error => console.warn('Impossible d’écrire le diagnostic Minecraft :', error.message));
  });
  child.once('exit', (code, signal) => {
    clearTimeout(hideTimer);
    const cleanup = Promise.allSettled([replaceDiscordActivity(null), stopMusicWatcher()]);
    if (code === 0 && !signal) {
      cleanup.then(() => {
        if (app.isQuitting) return;
        const args = process.argv.slice(1).filter(arg => arg !== returnFromGameFlag);
        app.relaunch({ args: [...args, returnFromGameFlag] });
        app.quit();
      }).catch(error => {
        setGameState(win, 'idle');
        console.warn('Impossible de relancer TomizeCorpLauncher :', error.message);
      });
      return;
    }
    cleanup.then(() => setGameState(win, 'idle')).catch(() => {});
    if (!app.isQuitting && !win.isDestroyed()) {
      win.show();
      win.focus();
      dialog.showMessageBox(win, {
        type: 'error',
        title: 'Minecraft s’est arrêté',
        message: 'Minecraft a rencontré un problème.',
        detail: `Sortie : ${signal || code}.\nDiagnostic du launcher : ${diagnosticPath}`
      }).catch(() => {});
    }
  });
  try {
    await once(child, 'spawn');
  } catch (error) {
    await stopMusicWatcher();
    throw new Error(`Minecraft ne peut pas démarrer : ${error.message}`);
  }
  started = true;
  setGameState(win, 'running');
  setDiscordMode('epsilon').catch(() => {});
  child.unref();
  if (!win.isDestroyed()) win.webContents.send('sync-progress', { percent: 100, message: 'Minecraft lancé sur EPSILON' });
  hideTimer = setTimeout(() => { if (!win.isDestroyed()) win.hide(); }, 1200);
}

function setGameState(win, state) {
  gameState = state;
  if (!win.isDestroyed()) win.webContents.send('game-state', state);
}
function protectWindow(win) {
  let recovered=false;
  win.webContents.on('render-process-gone',(_,details)=>{if(recovered||win.isDestroyed()||app.isQuitting)return;recovered=true;console.warn('Interface relancée après arrêt du moteur graphique :',details.reason);setTimeout(()=>{if(!win.isDestroyed())win.reload();},800);});
  win.on('close',event=>{if(!app.isQuitting){event.preventDefault();win.hide();}});
  return win;
}
function showLauncherWindow() {
  const windows=BrowserWindow.getAllWindows();
  const target=windows.find(window=>window.getTitle().startsWith('EPSILON'))||hubWindow||windows[0];
  if(target&&!target.isDestroyed()){target.show();target.focus();if(process.platform==='darwin')app.dock?.show();}
}
function createTray() {
  if(tray)return;
  const source=nativeImage.createFromPath(path.join(__dirname,'renderer','assets','tomizecorp-logo.png'));
  const icon=process.platform==='darwin'?source.resize({width:18,height:18}):source.resize({width:16,height:16});
  tray=new Tray(icon);tray.setToolTip('TomizeCorpLauncher');
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:'Ouvrir TomizeCorpLauncher',click:showLauncherWindow},
    {type:'separator'},
    {label:'Quitter complètement',click:()=>{app.isQuitting=true;app.quit();}}
  ]));
  tray.on('click',showLauncherWindow);tray.on('double-click',showLauncherWindow);
}
function createWindow() {
  const win = protectWindow(new BrowserWindow({ width: 1180, height: 760, minWidth: 760, minHeight: 540, backgroundColor: '#000000', icon: path.join(__dirname, 'renderer', 'assets', 'tomizecorp-logo.png'), titleBarStyle:'hidden',titleBarOverlay:{color:'#000000',symbolColor:'#ffffff',height:36}, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, spellcheck:false } }));
  hubWindow = win; win.on('closed',()=>{if(hubWindow===win)hubWindow=null});
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (!process.argv.includes(returnFromGameFlag)) setDiscordMode('tomize').catch(() => {});
}
function createEpsilonWindow() {
  const existing = BrowserWindow.getAllWindows().find(w => w.getTitle() === 'EPSILON — TomizeCorp');
  if (existing) { existing.show(); existing.focus(); return existing; }
  const win = protectWindow(new BrowserWindow({ width: 1020, height: 680, minWidth: 720, minHeight: 520, backgroundColor: '#000000', icon: path.join(__dirname, 'renderer', 'assets', 'tomizecorp-logo.png'), title: 'EPSILON — TomizeCorp',titleBarStyle:'hidden',titleBarOverlay:{color:'#000000',symbolColor:'#ffffff',height:36}, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, spellcheck:false } }));
  win.loadFile(path.join(__dirname, 'renderer', 'epsilon.html'));return win;
}
async function authenticateMicrosoft(rememberSession=true) {
  const { Authflow,Titles }=require('prismarine-auth');
  const cacheDir=path.join(app.getPath('userData'),'microsoft-auth');
  await fs.mkdir(cacheDir,{recursive:true});
  const flow=new Authflow('epsilon-player',cacheDir,{flow:'sisu',authTitle:Titles.MinecraftJava,deviceType:'Win32'},code=>{
    const verificationUrl=code.verification_uri_complete||code.verificationUriComplete||`https://microsoft.com/link?otc=${encodeURIComponent(code.user_code)}`;
    require('electron').clipboard.writeText(code.user_code||'');
    shell.openExternal(verificationUrl).catch(()=>{});
    dialog.showMessageBox(hubWindow,{type:'info',title:'Connexion Microsoft — TomizeCorp',message:'Terminez la connexion dans votre navigateur.',detail:`Code Microsoft : ${code.user_code}\n\nLe code a été copié automatiquement. Revenez ensuite dans le launcher.`,buttons:['J’ai compris'],icon:path.join(__dirname,'renderer','assets','tomizecorp-logo.png'),noLink:true}).catch(()=>{});
  });
  const mc=await flow.getMinecraftJavaToken({fetchProfile:true,fetchEntitlements:true});
  if(!mc.profile?.name||!mc.profile?.id)throw new Error('Ce compte ne possède pas de profil Minecraft Java.');
  activeSession={name:mc.profile.name,id:mc.profile.id,accessToken:mc.token};
  const s=await loadSettings();await saveSettings({...s,username:activeSession.name,displayName:activeSession.name,profileId:activeSession.id,authMode:'microsoft',rememberSession});
  return{name:activeSession.name,mode:'microsoft'};
}
app.whenReady().then(() => {
  if (!ownsInstance) return;
  app.on('second-instance', showLauncherWindow);
  Menu.setApplicationMenu(null);
  ipcMain.handle('settings:get', loadSettings);
  ipcMain.handle('update:get-state',()=>updateState);
  ipcMain.handle('update:start',()=>{if(!autoUpdaterRef||updateState.state!=='available')return false;updateState={...updateState,state:'downloading',message:'Téléchargement de la mise à jour…',percent:0};hubWindow?.webContents.send('update-state',updateState);autoUpdaterRef.downloadUpdate().catch(error=>{updateState={state:'failed',message:error.message,percent:0};hubWindow?.webContents.send('update-state',updateState);});return true;});
  ipcMain.handle('update:install',()=>{if(autoUpdaterRef&&updateState.state==='ready'){setImmediate(()=>autoUpdaterRef.quitAndInstall(true,true));return true;}return false;});
  ipcMain.handle('update:retry',()=>{if(!autoUpdaterRef)return false;updateState={state:'checking',message:'Nouvelle tentative…',percent:0};hubWindow?.webContents.send('update-state',updateState);(updateAvailable?autoUpdaterRef.downloadUpdate():autoUpdaterRef.checkForUpdates()).catch(error=>{updateState={state:updateAvailable?'failed':'error',message:error.message,percent:0};hubWindow?.webContents.send('update-state',updateState);});return true;});
  ipcMain.handle('settings:save', (_, value) => saveSettings(value));
  ipcMain.handle('epsilon:open', () => {assertUpdateComplete();const epsilon=createEpsilonWindow();epsilon.once('ready-to-show',()=>{if(hubWindow&&!hubWindow.isDestroyed())hubWindow.close()});return true; });
  ipcMain.handle('server:status', () => accountApi('/v1/server-status'));
  ipcMain.handle('auth:offline', async (_, username) => { const name=String(username||'').trim(); if(!/^[A-Za-z0-9_]{3,16}$/.test(name)) throw new Error('Pseudo invalide (3 à 16 caractères).'); activeSession=null; const s=await loadSettings(); await saveSettings({...s,username:name,displayName:name,authMode:'offline'}); return {name,mode:'offline'}; });
  ipcMain.handle('auth:register', async (_, value) => {const credentials={...validateCredentials(value),email:String(value?.email||'').trim()};return setRemoteSession(await accountApi('/v1/register',{method:'POST',body:credentials}),value?.rememberSession!==false);});
  ipcMain.handle('auth:forgot-password', async (_, email) => accountApi('/v1/password/forgot',{method:'POST',body:{email}}));
  ipcMain.handle('auth:reset-password', async (_, value) => accountApi('/v1/password/reset',{method:'POST',body:value}));
  ipcMain.handle('auth:login', async (_, value) => {const credentials=validateCredentials(value);let result;try{result=await accountApi('/v1/login',{method:'POST',body:credentials});}catch(error){if(error.status!==401)throw error;const local=(await localAccounts())[credentials.username.toLowerCase()];if(!local)throw error;const actual=Buffer.from(await scrypt(credentials.password,local.salt),'hex'),expected=Buffer.from(local.hash,'hex');if(actual.length!==expected.length||!crypto.timingSafeEqual(actual,expected))throw error;result=await accountApi('/v1/register',{method:'POST',body:{username:local.username,password:credentials.password}});}return setRemoteSession(result,value?.rememberSession!==false);});
  ipcMain.handle('auth:microsoft', (_, rememberSession) => authenticateMicrosoft(rememberSession!==false));
  ipcMain.handle('auth:logout', async () => {const token=activeSession?.type==='remote'?activeSession.token:await loadAccountToken();if(token)await accountApi('/v1/logout',{method:'POST',token}).catch(()=>{});activeSession=null;await clearAccountToken();await fs.rm(path.join(app.getPath('userData'),'microsoft-auth'),{recursive:true,force:true});const s=await loadSettings();await saveSettings({...s,username:'',displayName:'',profileId:'',authMode:'',rememberSession:true});return true; });
  ipcMain.handle('account:get', async () => {const s=await loadSettings();if(!s.authMode)return null;if(s.authMode==='microsoft'){if(!s.displayName)return null;return{mode:'microsoft',username:s.displayName,officialSkin:true,preview:await officialSkinPreview(s.profileId,s.displayName)}}const session=await remoteSession(),account=session.account;let preview='';if(account.skin){const data=Buffer.from(account.skin,'base64'),skinsDir=path.join(app.getPath('userData'),'skins');await fs.mkdir(skinsDir,{recursive:true});const target=path.join(skinsDir,`${account.id}.png`);await fs.writeFile(target,data);activeSession.skinPath=target;preview=`data:image/png;base64,${account.skin}`;}return{mode:'epsilon',username:account.username,email:account.email||'',hasSkin:account.hasSkin,preview};});
  ipcMain.handle('account:update', async (_,value) => {const s=await loadSettings();if(s.authMode!=='epsilon')throw new Error('Les profils Microsoft se modifient sur minecraft.net.');const session=await remoteSession(),result=await accountApi('/v1/account',{method:'PATCH',token:session.token,body:value});activeSession.name=result.account.username;await saveSettings({...s,username:result.account.username,displayName:result.account.username});return{username:result.account.username,hasSkin:result.account.hasSkin};});
  ipcMain.handle('account:skin', async () => {const s=await loadSettings();if(s.authMode!=='epsilon')throw new Error('Le skin Microsoft est géré par votre compte officiel.');const result=await dialog.showOpenDialog(hubWindow,{properties:['openFile'],filters:[{name:'Skin Minecraft PNG',extensions:['png']}]});if(result.canceled||!result.filePaths[0])return null;const source=result.filePaths[0],image=nativeImage.createFromPath(source),size=image.getSize();if(image.isEmpty()||size.width!==64||![32,64].includes(size.height))throw new Error('Le skin doit être un PNG de 64×64 ou 64×32 pixels.');if((await fs.stat(source)).size>2*1024*1024)throw new Error('Le fichier skin est trop volumineux.');const session=await remoteSession(),data=await fs.readFile(source);await accountApi('/v1/skin',{method:'PUT',token:session.token,body:{skin:data.toString('base64')}});const skinsDir=path.join(app.getPath('userData'),'skins');await fs.mkdir(skinsDir,{recursive:true});const target=path.join(skinsDir,`${session.account.id}.png`);await fs.copyFile(source,target);activeSession.skinPath=target;return{path:target,preview:`data:image/png;base64,${data.toString('base64')}`};});
  ipcMain.handle('game:get-state', () => gameState);
  ipcMain.handle('game:launch', async (event, profile) => {
    assertUpdateComplete();
    if (gameState !== 'idle') throw new Error('Minecraft est déjà en cours de lancement ou ouvert.');
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) throw new Error('La fenêtre du launcher est indisponible.');
    setGameState(win, 'starting');
    try {
      if (manualSync) await manualSync.catch(() => {});
      return await installAndLaunch(win, profile);
    } catch (error) {
      setGameState(win, 'idle');
      throw error;
    }
  });
  ipcMain.handle('folder:pick', async () => (await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })).filePaths[0] || null);
  ipcMain.handle('file:pick', async () => (await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Exécutable', extensions: ['exe'] }] })).filePaths[0] || null);
  ipcMain.handle('instance:open', async () => shell.openPath((await loadSettings()).instancePath));
  ipcMain.handle('server:copy', async (_, address) => require('electron').clipboard.writeText(address));
  ipcMain.handle('sync:start', event => {
    if (gameState !== 'idle') throw new Error('Minecraft est déjà en cours de préparation ou ouvert.');
    if (!manualSync) {
      const win = BrowserWindow.fromWebContents(event.sender);
      manualSync = loadSettings().then(settings => synchronize(win, settings)).finally(() => { manualSync = null; });
    }
    return manualSync;
  });
  ipcMain.handle('play', () => { createEpsilonWindow(); return true; });
  configureAutoUpdater();
  createWindow();
  createTray();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); else showLauncherWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', event => {
  app.isQuitting = true;
  if (!discordActivity && !discordClient) return;
  event.preventDefault();
  replaceDiscordActivity(null).finally(() => app.quit()).catch(() => {});
});
