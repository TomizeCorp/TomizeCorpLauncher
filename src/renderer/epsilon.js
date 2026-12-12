const $ = id => document.getElementById(id);
let serverOnline = false;
let launching = false;
let gameState = 'idle';

function toast(message) {
  const element = $('toast');
  element.textContent = message;
  element.classList.add('show');
  setTimeout(() => element.classList.remove('show'), 3500);
}

function updateLaunchButton() {
  const button = $('launchButton');
  button.disabled = launching || gameState !== 'idle' || !serverOnline;
  let message = serverOnline ? 'Connexion directe à EPSILON' : 'Serveur actuellement hors ligne';
  if (gameState === 'running') message = 'Minecraft est déjà ouvert';
  else if (launching || gameState === 'starting') message = 'Préparation de Minecraft…';
  button.querySelector('small').textContent = message;
}

function busy(value) {
  launching = value;
  updateLaunchButton();
  if (value) $('progressWrap').style.display = 'block';
}

function showServerStatus(status) {
  const online = status?.online === true;
  serverOnline = online;
  const element = $('epsilonServerStatus');
  element.classList.toggle('online', online);
  element.classList.toggle('offline', !online);
  element.classList.remove('checking');
  element.querySelector('b').textContent = online
    ? 'EPSILON est en ligne'
    : (status?.message || 'EPSILON est hors ligne');
  updateLaunchButton();
}

async function refreshServerStatus() {
  try {
    showServerStatus(await window.launcher.serverStatus());
  } catch (_) {
    showServerStatus({ online: false, message: 'Statut du serveur indisponible' });
  }
}

window.launcher.onProgress(progress => {
  $('progressBar').style.width = `${progress.percent}%`;
  $('progressPercent').textContent = `${progress.percent}%`;
  $('progressText').textContent = progress.message;
});

async function init() {
  const config = await window.launcher.settings();
  $('username').value = config.authMode === 'microsoft'
    ? (config.displayName || 'Compte Microsoft')
    : (config.username || '');
  $('username').readOnly = config.authMode === 'microsoft';
  gameState = await window.launcher.gameState();
  await refreshServerStatus();
  setInterval(refreshServerStatus, 15000);
}

window.launcher.onGameState(state => {
  gameState = state;
  updateLaunchButton();
});

$('launchButton').onclick = async () => {
  if (launching || gameState !== 'idle') return;
  busy(true);
  try {
    await refreshServerStatus();
    if (!serverOnline) {
      toast('EPSILON est actuellement hors ligne.');
      return;
    }
    await window.launcher.launchGame({ username: $('username').value });
    toast('Minecraft démarre…');
  } catch (error) {
    toast(`Erreur : ${error.message}`);
  } finally {
    busy(false);
  }
};

init().catch(error => toast(error.message));
