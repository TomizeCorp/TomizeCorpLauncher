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
let activeSession = null;
let hubWindow = null;
let tray = null;
let discordClient = null;
let discordActivity = null;
let discordRetryTimer = null;
let gameState = 'idle';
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

const downloadAgent=new https.Agent({keepAlive:true,maxSockets:8,maxFreeSockets:4,timeout:30000});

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
async function validJsonFile(file) { try { const content=await fs.readFile(file,'utf8');if(!content.trim())return false;JSON.parse(content);return true;} catch (_) { return false; } }
async function runWithProgress(win, task, { start, end, message }) {
  const startedAt=Date.now();let percent=start;
  const update=()=>win.webContents.send('sync-progress',{percent,message:`${message} (${Math.max(1,Math.round((Date.now()-startedAt)/1000))} s)`});
  update();
  const timer=setInterval(()=>{percent=Math.min(end,percent+1);update();},5000);
  try{return await task();}finally{clearInterval(timer);}
}
async function repairMinecraftFiles(version,win) {
  const { diagnose }=await import('@xmcl/core');
  let report=await diagnose(version.id,version.minecraftDirectory);
  const repairable=report.issues.map(issue=>{
    if(issue.role==='asset'){const hash=issue.expectedChecksum||issue.asset?.hash;return hash?{file:issue.file,hash,url:`https://resources.download.minecraft.net/${hash.slice(0,2)}/${hash}`}:null;}
    if(issue.role==='library'){const item=issue.library?.download;return item?.url&&item?.sha1?{file:issue.file,hash:item.sha1,url:item.url}:null;}
    return null;
  }).filter(Boolean);
  let cursor=0,completed=0;
  async function worker(){
    while(cursor<repairable.length){
      const item=repairable[cursor++],temporary=`${item.file}.epsilon-repair`;
      for(let attempt=1;attempt<=4;attempt++){
        try{
          const response=await fetch(item.url,{signal:AbortSignal.timeout(60000)});
          if(!response.ok)throw new Error(`HTTP ${response.status}`);
          const data=Buffer.from(await response.arrayBuffer()),actual=crypto.createHash('sha1').update(data).digest('hex');
          if(actual!==item.hash)throw new Error('Empreinte SHA-1 incorrecte');
          await fs.mkdir(path.dirname(item.file),{recursive:true});await fs.writeFile(temporary,data);await fs.rename(temporary,item.file);break;
        }catch(error){await fs.unlink(temporary).catch(()=>{});if(attempt===4)throw error;await new Promise(resolve=>setTimeout(resolve,attempt*500));}
      }
      completed++;if(completed%25===0||completed===repairable.length)win.webContents.send('sync-progress',{percent:Math.min(94,72+Math.round(completed/Math.max(1,repairable.length)*22)),message:`Réparation Minecraft ${completed}/${repairable.length}`});
    }
  }
  if(repairable.length)await Promise.all(Array.from({length:hardwareProfile().workers},worker));
  report=await diagnose(version.id,version.minecraftDirectory);
  return report;
}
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
  const connection = { client, pid: activity.pid, ready: false };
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
      state: epsilon ? 'Minecraft en cours' : 'Dans le launcher',
      startTimestamp: activity.startedAt,
      instance: false
    };
    try {
      await client.setActivity({
        ...presence,
        largeImageKey: epsilon ? discord.epsilonLargeImageKey : discord.tomizeCorpLargeImageKey,
        largeImageText: epsilon ? 'EPSILON' : 'TomizeCorp'
      }, activity.pid);
    } catch (error) {
      if (discordClient === connection && isCurrentDiscordActivity(activity)) {
        await client.setActivity(presence, activity.pid);
      }
    }
  } catch (error) {
    reconnect();
  }
}

async function replaceDiscordActivity(activity) {
  discordActivity = activity;
  clearTimeout(discordRetryTimer);
  const previous = discordClient;
  discordClient = null;
  if (previous) {
    const { client, pid, ready } = previous;
    if (ready) {
      let timeout;
      try {
        await Promise.race([
          client.clearActivity(pid),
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
  if (activity && isCurrentDiscordActivity(activity)) await connectDiscordActivity(activity);
}

function setDiscordMode(mode, pid = process.pid) {
  return replaceDiscordActivity({ mode, pid, startedAt: new Date() });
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
function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const input = fsSync.createReadStream(file);
    input.on('error', reject); input.on('data', d => hash.update(d)); input.on('end', () => resolve(hash.digest('hex')));
  });
}
function safeTarget(root, relative) {
  const normalized = relative.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || normalized.includes('../')) throw new Error(`Chemin refusé : ${relative}`);
  const target = path.resolve(root, normalized);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error(`Chemin hors instance : ${relative}`);
  return target;
}
function download(url, destination, onProgress) {
  return new Promise((resolve, reject) => {
    const request = https.get(url,{agent:downloadAgent},response => {
      if ([301,302,307,308].includes(response.statusCode)) return resolve(download(new URL(response.headers.location, url).href, destination, onProgress));
      if (response.statusCode !== 200) return reject(new Error(`Téléchargement impossible (${response.statusCode})`));
      const total = Number(response.headers['content-length'] || 0); let received = 0;
      response.on('data', chunk => { received += chunk.length; if (onProgress && total) onProgress(received / total); });
      pipeline(response, fsSync.createWriteStream(destination)).then(resolve, reject);
    });
    request.setTimeout(30000, () => request.destroy(new Error('Délai de téléchargement dépassé')));
    request.on('error', reject);
  });
}
async function obtainManifest(settings) {
  if (/^https:\/\//i.test(settings.manifestUrl)) {
    const temp = path.join(app.getPath('temp'), `epsilon-manifest-${Date.now()}.json`);
    await download(settings.manifestUrl, temp);
    const result = await readJson(temp); await fs.unlink(temp).catch(() => {}); return result;
  }
  return readJson(path.resolve(path.dirname(configPath), settings.manifestUrl));
}
async function synchronize(win) {
  const settings = await loadSettings();
  const root = path.resolve(settings.instancePath);
  await fs.mkdir(root, { recursive: true });
  win.webContents.send('sync-progress', { phase: 'scan', percent: 4, message: 'Lecture du manifeste…' });
  const manifest = await obtainManifest(settings);
  if (!Array.isArray(manifest.files)) throw new Error('Le manifeste ne contient pas de liste de fichiers.');
  // Les shaderpacks appartiennent au joueur : la verification ne doit ni les modifier ni les supprimer.
  const managedFiles = manifest.files.filter(entry => !String(entry.path || '').replace(/\\/g, '/').toLowerCase().startsWith('shaderpacks/'));
  const previousPath = path.join(root, '.epsilon-managed.json');
  let previous = [];
  try { previous = (await readJson(previousPath)).files || []; } catch (_) {}
  const wanted = new Set(managedFiles.map(f => f.path));
  for (const old of previous) {
    if (!String(old).replace(/\\/g, '/').toLowerCase().startsWith('shaderpacks/') && !wanted.has(old)) await fs.unlink(safeTarget(root, old)).catch(() => {});
  }
  let changed = 0;
  for (let i = 0; i < managedFiles.length; i++) {
    const entry = managedFiles[i];
    if (!/^[a-f0-9]{64}$/i.test(entry.sha256)) throw new Error(`Empreinte invalide : ${entry.path}`);
    const target = safeTarget(root, entry.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    let current = ''; try { current = await sha256(target); } catch (_) {}
    if (current.toLowerCase() !== entry.sha256.toLowerCase()) {
      const temporary = `${target}.download`;
      const source = /^https:\/\//i.test(entry.url) ? entry.url : path.resolve(path.dirname(configPath), entry.url);
      if (/^https:\/\//i.test(source)) await download(source, temporary); else await fs.copyFile(source, temporary);
      if ((await sha256(temporary)).toLowerCase() !== entry.sha256.toLowerCase()) { await fs.unlink(temporary).catch(() => {}); throw new Error(`Fichier corrompu : ${entry.path}`); }
      await fs.rename(temporary, target); changed++;
    }
    win.webContents.send('sync-progress', { phase: 'files', percent: Math.round(8 + ((i + 1) / Math.max(1, managedFiles.length)) * 88), message: `Vérification ${i + 1}/${managedFiles.length}` });
  }
  await fs.writeFile(previousPath, JSON.stringify({ version: manifest.version, files: [...wanted] }, null, 2));
  win.webContents.send('sync-progress', { phase: 'done', percent: 100, message: changed ? `${changed} fichier(s) mis à jour` : 'Instance déjà à jour' });
  return { changed, total: managedFiles.length };
}
function offlineUuid(name) {
  const bytes = crypto.createHash('md5').update(`OfflinePlayer:${name}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30; bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.toString('hex'); return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
async function checkJava(javaPath) {
  if (!javaPath || !fsSync.existsSync(javaPath)) throw new Error('Java est absent.');
  return new Promise((resolve, reject) => { const p=spawn(javaPath,['-version']); let out=''; p.stderr.on('data',d=>out+=d); p.on('error',reject); p.on('close',c=>{const m=out.match(/version "(\d+)/);c===0&&m&&Number(m[1])>=21?resolve(out):reject(new Error('Java 21 ou supérieur est nécessaire.'));}); });
}
async function findJava(dir) {
  for (const entry of await fs.readdir(dir,{withFileTypes:true})) {
    const item=path.join(dir,entry.name);
    if(entry.isDirectory()){const found=await findJava(item);if(found)return found;}
    else if(((process.platform==='win32'&&entry.name.toLowerCase()==='javaw.exe')||(process.platform!=='win32'&&entry.name==='java'))&&path.basename(path.dirname(item)).toLowerCase()==='bin')return item;
  }
  return null;
}
async function ensureJava(settings, win) {
  try { await checkJava(settings.javaPath); return settings.javaPath; } catch (_) {}
  const runtimeRoot=path.join(settings.instancePath,'runtime','java-21');
  try { const existing=await findJava(runtimeRoot);if(existing){await checkJava(existing);await saveSettings({...settings,javaPath:existing});return existing;} } catch (_) {}
  await fs.mkdir(runtimeRoot,{recursive:true});
  const isMac=process.platform==='darwin';
  if(process.platform!=='win32'&&!isMac)throw new Error('Ce système n’est pas encore pris en charge.');
  const archive=path.join(app.getPath('temp'),isMac?'epsilon-java21.tar.gz':'epsilon-java21.zip');
  const os=isMac?'mac':'windows',arch=process.arch==='arm64'?'aarch64':'x64';
  win.webContents.send('sync-progress',{percent:5,message:'Installation automatique de Java 21…'});
  await download(`https://api.adoptium.net/v3/binary/latest/21/ga/${os}/${arch}/jre/hotspot/normal/eclipse`,archive,ratio=>win.webContents.send('sync-progress',{percent:Math.round(5+ratio*18),message:`Téléchargement de Java 21 — ${Math.round(ratio*100)}%`}));
  win.webContents.send('sync-progress',{percent:24,message:'Préparation du moteur Java…'});
  if(isMac){const tar=require('tar');await tar.x({file:archive,cwd:runtimeRoot});}else await extractZip(archive,{dir:runtimeRoot});
  await fs.unlink(archive).catch(()=>{});
  const javaPath=await findJava(runtimeRoot);if(!javaPath)throw new Error('Le runtime Java téléchargé est incomplet.');
  await checkJava(javaPath);await saveSettings({...settings,javaPath});return javaPath;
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
  const javaPath=await ensureJava(settings,win);
  await saveSettings({ ...settings, username, javaPath });
  win.webContents.send('sync-progress', { percent: 3, message: 'Synchronisation EPSILON…' });
  await synchronize(win);
  const { getVersionList, install, installVersion, installAssets, installFabric, installDependencies } = await import('@xmcl/installer');
  const { launch, Version } = await import('@xmcl/core');
  const versionJson = path.join(settings.instancePath, 'versions', settings.minecraftVersion, `${settings.minecraftVersion}.json`);
  if (!fsSync.existsSync(versionJson)) {
    win.webContents.send('sync-progress', { percent: 15, message: `Installation de Minecraft ${settings.minecraftVersion}…` });
    const list = await getVersionList(); const meta = list.versions.find(v => v.id === settings.minecraftVersion);
    if (!meta) throw new Error(`Minecraft ${settings.minecraftVersion} est introuvable.`);
    await install(meta, settings.instancePath);
  }
  if(!(await validJsonFile(versionJson))){await fs.unlink(versionJson).catch(()=>{});throw new Error('Installation Minecraft incomplète. Relancez le jeu pour la réparer.');}
  const vanillaVersion=await Version.parse(settings.instancePath,settings.minecraftVersion);
  const assetIndex=path.join(settings.instancePath,'assets','indexes',`${vanillaVersion.assets}.json`);
  if(!(await validJsonFile(assetIndex))){
    win.webContents.send('sync-progress',{percent:72,message:'Réparation de l’index des assets Minecraft…'});
    await fs.unlink(assetIndex).catch(()=>{});
    for(let attempt=1;attempt<=3;attempt++){
      await installAssets(vanillaVersion);
      if(await validJsonFile(assetIndex))break;
      await fs.unlink(assetIndex).catch(()=>{});
      if(attempt===3)throw new Error('Impossible de réparer les assets Minecraft. Vérifiez votre connexion puis réessayez.');
    }
  }
  const fabricLoader='0.19.3',fabricVersion=`${settings.minecraftVersion}-fabric${fabricLoader}`;
  const fabricJson=path.join(settings.instancePath,'versions',fabricVersion,`${fabricVersion}.json`);
  if(!(await validJsonFile(fabricJson))){
    await fs.unlink(fabricJson).catch(()=>{});
    await runWithProgress(win,()=>installFabric({minecraftVersion:settings.minecraftVersion,version:fabricLoader,minecraft:settings.instancePath,side:'client'}),{start:60,end:65,message:'Installation du moteur TomizeCorp…'});
    if(!(await validJsonFile(fabricJson)))throw new Error('Le moteur TomizeCorp est incomplet. Vérifiez votre connexion puis réessayez.');
  }
  let resolvedVersion=await Version.parse(settings.instancePath,fabricVersion);
  win.webContents.send('sync-progress',{percent:66,message:'Vérification des bibliothèques du moteur…'});
  let repairReport=await repairMinecraftFiles(resolvedVersion,win);
  if(repairReport.issues.length){
    win.webContents.send('sync-progress',{percent:88,message:`Réparation approfondie de ${repairReport.issues.length} fichier(s)…`});
    if(repairReport.issues.some(issue=>issue.role==='minecraftJar')){
      const list=await getVersionList(),versions=[...new Set(repairReport.issues.filter(issue=>issue.role==='minecraftJar').map(issue=>issue.version||settings.minecraftVersion))];
      for(const versionId of versions){const meta=list.versions.find(item=>item.id===versionId);if(meta)await installVersion(meta,settings.instancePath);}
    }
    if(repairReport.issues.some(issue=>issue.role==='versionJson')){
      await fs.unlink(fabricJson).catch(()=>{});await installFabric({minecraftVersion:settings.minecraftVersion,version:fabricLoader,minecraft:settings.instancePath,side:'client'});
    }
    resolvedVersion=await Version.parse(settings.instancePath,fabricVersion);
    await installDependencies(resolvedVersion);
    repairReport=await repairMinecraftFiles(resolvedVersion,win);
  }
  if(repairReport.issues.length){const roles=repairReport.issues.reduce((result,issue)=>{result[issue.role]=(result[issue.role]||0)+1;return result;},{});throw new Error(`${repairReport.issues.length} fichier(s) Minecraft restent incomplets (${Object.entries(roles).map(([role,count])=>`${role}: ${count}`).join(', ')}). Vérifiez l’espace disque et la connexion, puis réessayez.`);}
  win.webContents.send('sync-progress',{percent:95,message:'Fichiers Minecraft vérifiés'});
  win.webContents.send('sync-progress', { percent: 96, message: 'Connexion directe au serveur…' });
  const account=microsoft?null:(await localAccounts())[username.toLowerCase()];
  const remoteSkin=activeSession?.type==='remote'?activeSession.skinPath:'';
  const skinPath=remoteSkin&&fsSync.existsSync(remoteSkin)?remoteSkin:(account?.skinPath&&fsSync.existsSync(account.skinPath)?account.skinPath:'');
  const resources=hardwareProfile();
  await prepareLowEndOptions(settings.instancePath,resources);
  await repairLegacyKeyBindings(settings.instancePath);
  await enableTomizeResourcePack(settings.instancePath);
  await restoreMusicPreference(settings.instancePath);
  const jvmArgs=['-XX:+UseG1GC','-XX:MaxGCPauseMillis=100','-XX:+UseStringDeduplication',...(resources.lowEnd?['-XX:G1HeapRegionSize=4M']:[]),...(skinPath?[`-Depsilon.skin=${skinPath}`,`-Depsilon.username=${username}`]:[])];
  const child = await launch({ gamePath: settings.instancePath, javaPath, version: fabricVersion, versionName: 'TomizeCorp', versionType: 'TomizeCorp', gameName: 'TomizeCorp', gameProfile: { name: username, id: microsoft ? activeSession.id : offlineUuid(username) }, accessToken: microsoft ? activeSession.accessToken : '0', userType: microsoft ? 'mojang' : 'legacy', launcherName: 'TomizeCorpLauncher', launcherBrand: 'TomizeCorp', minMemory: resources.minMemory, maxMemory: resources.maxMemory, extraJVMArgs:jvmArgs, extraExecOption: { detached: true, stdio: ['ignore', 'ignore', 'pipe'] } });
  await trackMinecraftProcess(child, win, settings.instancePath, fabricVersion);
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
    replaceDiscordActivity(null).catch(() => {});
    stopMusicWatcher().finally(() => setGameState(win, 'idle')).catch(() => {});
    if ((code !== 0 || signal) && !app.isQuitting && !win.isDestroyed()) {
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
  setDiscordMode('epsilon', child.pid).catch(() => {});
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
  setDiscordMode('tomize').catch(()=>{});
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
  ipcMain.handle('sync:start', async event => synchronize(BrowserWindow.fromWebContents(event.sender)));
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
