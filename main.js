const { app, BrowserWindow, ipcMain, powerSaveBlocker, dialog, shell, desktopCapturer, session, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const yt = require('./youtube');
const { Pipeline } = require('./pipeline');
const { Commentator } = require('./commentary');
const eleven = require('./eleven');
const voices = require('./voices');
const webserver = require('./webserver');
const { nativeVideoInput, parseArgs, getWindowRect, clampRect } = require('./capture');
const appaudio = require('./appaudio');

let ffmpegPath = require('ffmpeg-static');
ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

const DEFAULT_PAGE = path.join(__dirname, 'harmonic_50_simulations.html');
const AUDIO_BYTES_PER_SEC = 48000 * 2 * 2;

let ui = null, page = null, pl = null, blocker = null;
let running = false, stopping = false, mode = 'live', cfgNow = null, job = null, liveInfo = null;
let latestImage = null, latestBuf = null, frameDirty = false, lastSize = null, firstPaint = false;
let downSince = 0, lastPct = -1, wdFrames = -1, wdStale = 0;
let firstPaintTimer = null, previewTimer = null, watchdog = null, restartTimer = null;
let endTimer = null, switchTimer = null, viewerTimer = null, chatTimer = null, clickTimer = null;
let playlist = [], playIdx = 0;
let commentator = null;
let gameProc = null, audioWin = null, nativeStart = 0;
let appAudio = null, nativeStarting = false, blackSwitches = 0;
let captureTimer = null, loadStart = 0, pageErrors = 0, overloadTip = false;
const voiceCache = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const DEFAULTS = {
  key: '', res: '720', fps: 30, bitrate: 4500, autostart: false, files: [], hours: 8, switchMin: 30,
  clickPage: true, clickDelay: 0.5,
  mode: 'manual', privacy: 'public', makePublic: true,
  postMsg: '👋 Welcome! Sit back, relax and enjoy. Like and subscribe if you enjoy it 💙',
  videoMinutes: 8, shortSeconds: 30, upload: true, uploadPrivacy: 'public',
  render: 'osr', preset: 'veryfast', source: 'html',
  game: { exe: '', args: '', launch: true, close: true, restart: true, delay: 10, target: 'screen', windowTitle: '', method: 'ddagrab', cursor: false, audio: 'app', monitor: 1 },
  clientId: '', clientSecret: '',
  commentary: { enabled: false, engine: 'windows', windowsVoice: '', speed: 'normal', piperExe: '', piperModel: '', apiKey: '', voiceId: '', model: 'eleven_flash_v2_5', volume: 100, duck: 35, minGap: 6, maxPerMin: 4, maxChars: 60000, rules: [] }
};
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    const s = { ...DEFAULTS, ...raw };
    if (s.file && !s.files.length) s.files = [s.file];
    s.game = { ...DEFAULTS.game, ...(raw.game || {}) };
    const sc = raw.commentary || {};
    s.commentary = { ...DEFAULTS.commentary, ...sc };
    if (!sc.engine) s.commentary.engine = sc.apiKey ? 'eleven' : 'windows';   // settings saved before engines existed
    return s;
  } catch { return { ...DEFAULTS, commentary: { ...DEFAULTS.commentary } }; }
}
function saveSettings(s) { try { const { meta, selectedFile, ...rest } = s; fs.writeFileSync(settingsFile(), JSON.stringify(rest)); } catch {} }

const logPath = () => path.join(app.getPath('userData'), 'streamer.log');
function send(channel, payload) { if (ui && !ui.isDestroyed()) ui.webContents.send(channel, payload); }
function log(msg) {
  const line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  console.log(line);
  try { fs.appendFileSync(logPath(), line + '\n'); } catch {}
  send('log', line);
}
function status(s) { send('status', s); }
const parseTags = t => String(t || '').split(',').map(s => s.trim()).filter(Boolean);
function explain(e) {
  const m = (e && e.message) || String(e);
  if (/invalid_grant|Not logged in/i.test(m)) return 'YouTube login expired. Press "Log in to YouTube" again. (' + m + ')';
  if (/liveStreamingNotEnabled/i.test(m)) return 'Live streaming is not enabled on this channel yet. Enable it in YouTube Studio (it can take 24 hours). (' + m + ')';
  if (/quota/i.test(m)) return 'YouTube daily limit reached. Try again tomorrow. (' + m + ')';
  if (/insufficientPermissions|forbidden/i.test(m)) return 'YouTube refused this action. (' + m + ')';
  return m;
}

function currentFile() { return playlist.length ? playlist[playIdx % playlist.length] : DEFAULT_PAGE; }

/* ---------------- page (what viewers see) ---------------- */
function getFrame() {
  if (!latestImage) return null;
  if (frameDirty) { latestBuf = latestImage.toBitmap(); frameDirty = false; }
  return latestBuf;
}

function destroyPage() {
  clearInterval(previewTimer);
  clearInterval(firstPaintTimer);
  clearInterval(captureTimer);
  clearTimeout(clickTimer);
  if (page && !page.isDestroyed()) page.destroy();
  page = null;
  latestImage = null; latestBuf = null; frameDirty = false; firstPaint = false; lastSize = null;
}

function onPageLoaded() {
  if (!page || page.isDestroyed()) return;
  if (commentator) commentator.reset();
  page.webContents.send('unlock');
  clearTimeout(clickTimer);
  if (cfgNow && cfgNow.clickPage !== false) {
    clickTimer = setTimeout(() => {
      if (!page || page.isDestroyed()) return;
      const x = Math.round(job.w / 2), y = Math.round(job.h / 2);
      try {
        page.webContents.sendInputEvent({ type: 'mouseMove', x, y });
        page.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
        page.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
      } catch {}
    }, Math.max(0, Number(cfgNow.clickDelay) || 0) * 1000);
  }
}

function handleFrame(image) {
  if (!running || !page) return;
  latestImage = image;
  frameDirty = true;
  if (!firstPaint) {
    firstPaint = true;
    clearInterval(firstPaintTimer);
    lastSize = image.getSize();
    log('First picture from the page (' + lastSize.width + 'x' + lastSize.height + ').');
    if (Math.abs(lastSize.width - job.w) > 8 || Math.abs(lastSize.height - job.h) > 8) {
      log('⚠ The page window came out ' + lastSize.width + 'x' + lastSize.height + ' instead of ' + job.w + 'x' + job.h + '. The picture is centred with thin black bars.');
    }
    if (!stopping) startPipeline();
  }
}

async function loadGame(file) {
  if (!page || page.isDestroyed()) return;
  try {
    if (webserver.looksLikeWebGame(file)) {
      const base = await webserver.ensure(path.dirname(file));
      log('Web game export detected - running it from this PC at ' + base);
      await page.loadURL(base + encodeURIComponent(path.basename(file)));
    } else {
      await page.loadFile(file);
    }
  } catch (e) { log('Page load: ' + e.message); }
}

function createPage() {
  const { w, h, fps } = job;
  const gpu = cfgNow.render === 'gpu';
  pageErrors = 0;
  const prefs = {
    preload: path.join(__dirname, 'page-preload.js'),
    contextIsolation: false, nodeIntegration: false, sandbox: false, backgroundThrottling: false
  };
  if (gpu) {
    // A real GPU-accelerated window parked far off-screen: faster for 3D (WebGL) pages.
    page = new BrowserWindow({
      width: w, height: h, x: -20000, y: -20000, useContentSize: true, frame: false, resizable: false,
      skipTaskbar: true, focusable: false, show: false, enableLargerThanScreen: true,
      paintWhenInitiallyHidden: true, webPreferences: prefs
    });
    page.showInactive();
    log('Rendering: GPU window.');
  } else {
    page = new BrowserWindow({
      width: w, height: h, show: false, useContentSize: true, frame: false, enableLargerThanScreen: true,
      webPreferences: { ...prefs, offscreen: true }
    });
    page.webContents.setFrameRate(fps);
  }
  const wc = page.webContents;
  wc.on('render-process-gone', () => failOrRestart('Page crashed'));
  wc.on('did-start-loading', () => { loadStart = Date.now(); });
  wc.on('did-finish-load', () => { log('Page finished loading (' + ((Date.now() - loadStart) / 1000).toFixed(1) + ' s).'); onPageLoaded(); });
  wc.on('did-fail-load', (e, code, desc) => log('Page failed to load: ' + desc));
  wc.on('unresponsive', () => log('The page is not responding (it may be very heavy for this PC).'));
  wc.on('console-message', (e, level, message, line, sourceId) => {
    const d = (e && typeof e.level === 'number') ? e : { level, message, lineNumber: line, sourceId };
    if (d.level >= 2 && pageErrors < 15) {
      pageErrors++;
      log('Page error: ' + String(d.message).slice(0, 200) + ' (' + path.basename(String(d.sourceId || '')) + ':' + d.lineNumber + ')');
    }
  });
  if (gpu) {
    let busy = false;
    captureTimer = setInterval(async () => {
      if (busy || !page || page.isDestroyed()) return;
      busy = true;
      try { const img = await page.webContents.capturePage(); if (!img.isEmpty()) handleFrame(img); } catch {}
      busy = false;
    }, Math.round(1000 / fps));
  } else {
    wc.on('paint', (e, dirty, image) => handleFrame(image));
  }

  const file = currentFile();
  log('Page: ' + file);
  send('now-playing', path.basename(file));
  loadGame(file);

  // Heavy 3D pages can take a long time to draw their first picture: wait and report, don't give up early.
  let n = 0, reloads = 0;
  clearInterval(firstPaintTimer);
  firstPaintTimer = setInterval(() => {
    if (firstPaint || !page) return;
    n++;
    if (gpu && n >= 20) {
      log('The GPU window drew nothing in 20 seconds. Switching to the hidden-window method.');
      cfgNow = { ...cfgNow, render: 'osr' };
      destroyPage();
      createPage();
      return;
    }
    if (n % 10 === 0) log('Waiting for the page to draw its first picture... (' + n + ' s)');
    if (n >= 120) {
      n = 0;
      if (reloads < 1) { reloads++; log('Reloading the page...'); page.webContents.reloadIgnoringCache(); }
      else failOrRestart('The page never drew anything');
    }
  }, 1000);
  previewTimer = setInterval(() => {
    if (!latestImage) return;
    try { send('preview', latestImage.resize({ width: 320 }).toDataURL()); } catch {}
  }, 2000);
}

/* ---------------- encoder pipeline (sends to YouTube / file) ---------------- */
function startPipeline() {
  if (job && job.native) return startNativePipeline();
  if (!lastSize || pl || !firstPaint) return;
  overloadTip = false;
  const preset = cfgNow.preset === 'ultrafast' ? 'ultrafast' : 'veryfast';
  const p = new Pipeline({
    ffmpegPath, srcW: lastSize.width, srcH: lastSize.height,
    outW: job.w, outH: job.h, fps: job.fps, bitrate: job.br, preset,
    liveLike: mode === 'live' || mode === 'check', outArgs: job.outArgs,
    duck: (cfgNow.commentary && cfgNow.commentary.duck !== undefined && cfgNow.commentary.duck !== null && !isNaN(cfgNow.commentary.duck) ? Number(cfgNow.commentary.duck) : 35) / 100,
    voiceGain: ((cfgNow.commentary && Number(cfgNow.commentary.volume)) || 100) / 100,
    getFrame,
    onLog: msg => {
      log(msg);
      if (/Thread message queue blocking/.test(msg) && !overloadTip) {
        overloadTip = true;
        log("Tip: the stream can't keep up. Either the PC is too busy (use 720p and 30 fps, and set Encoder load to Light) or the internet upload is too slow (lower the bitrate, for example to 2500).");
      }
    },
    onClose: code => { if (pl !== p) return; handlePipelineClosed(code); }
  });
  pl = p;
  log('Video: ' + job.w + 'x' + job.h + ' at ' + job.fps + ' fps, ' + job.br + ' kbps, encoder ' + preset + (mode === 'live' ? '. Your internet upload should be at least ' + (job.br * 1.3 / 1000).toFixed(1) + ' Mbps.' : '.'));
  log(mode === 'live' ? 'Connecting to YouTube...' : job.outPath ? 'Recording to ' + job.outPath : 'Checking setup...');
  p.start();
  wdFrames = -1; wdStale = 0;
  setTimeout(() => { if (pl === p && !p.closed && p.stats.frames > 0) markRunning(); }, 3000);
}

function markRunning() {
  downSince = 0;
  status(mode === 'live' ? 'live' : mode === 'check' ? 'checking' : 'recording');
  if (mode === 'live') {
    log('Sending video to YouTube.');
    if (liveInfo && !liveInfo.started) { liveInfo.started = true; startLiveInfo(); }
  } else if (mode === 'video') {
    const j = job;
    setTimeout(async () => { if (job === j) { try { j.thumb = await grabThumb(); } catch {} } }, 10000);
  }
}

function stopPipeline() {
  const p = pl;
  pl = null;
  clearInterval(watchdog);
  if (p) p.stop();
}

function handlePipelineClosed(code) {
  if (mode === 'live') scheduleRestart('Stream stopped (ffmpeg code ' + code + ')');
  else fileJobEnded(code);
}

function scheduleRestart(reason) {
  if (!running || stopping) return;
  if (!downSince) downSince = Date.now();
  if (Date.now() - downSince > 120000) {
    log('Could not reconnect for 2 minutes. Giving up.');
    stopping = true;
    finish();
    return;
  }
  log(reason + ' - retrying in 5 seconds...');
  status('starting');
  stopPipeline(); // the page keeps running, only the connection restarts
  clearTimeout(restartTimer);
  restartTimer = setTimeout(() => { if (running && !stopping) startPipeline(); }, 5000);
}

// Live: reconnect and carry on. File jobs: cancel (a half recording is no use).
function failOrRestart(reason) {
  if (!running || stopping) return;
  if (mode === 'live') return scheduleRestart(reason);
  log(reason + ' - recording cancelled.');
  stopping = true;
  finish();
}

// Playlist: just load the next page. The stream stays connected, so viewers see no break.
function switchPage() {
  if (!running || stopping || mode !== 'live' || playlist.length < 2 || !page) return;
  playIdx = (playIdx + 1) % playlist.length;
  const file = currentFile();
  log('Switching to: ' + path.basename(file));
  send('now-playing', path.basename(file));
  loadGame(file);
}

async function grabThumb() {
  if (job && job.native) {
    const g = (cfgNow && cfgNow.game) || {};
    const win = g.target === 'window';
    const sources = await desktopCapturer.getSources({ types: [win ? 'window' : 'screen'], thumbnailSize: { width: 1280, height: 720 } });
    const s = win ? sources.find(x => x.name === g.windowTitle) : sources[0];
    return s && !s.thumbnail.isEmpty() ? s.thumbnail.toJPEG(90) : null;
  }
  if (!latestImage) return null;
  const s = latestImage.getSize();
  const img = s.width >= s.height ? latestImage.resize({ width: 1280, height: 720 }) : latestImage;
  return img.toJPEG(90);
}

/* ---------------- games and the screen (any engine) ---------------- */
const LOOPBACK_JS = `(async () => {
  const stream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: { frameRate: { max: 1 }, width: { max: 160 }, height: { max: 90 } } });
  const tracks = stream.getAudioTracks();
  if (!tracks.length) throw new Error('Windows gave no system sound');
  const ctx = new AudioContext({ sampleRate: 48000 });
  await ctx.resume();
  const src = ctx.createMediaStreamSource(new MediaStream(tracks));
  const proc = ctx.createScriptProcessor(2048, 2, 2);
  proc.onaudioprocess = e => {
    const inp = e.inputBuffer, l = inp.getChannelData(0), r = inp.numberOfChannels > 1 ? inp.getChannelData(1) : l;
    const out = new Int16Array(l.length * 2);
    for (let i = 0; i < l.length; i++) {
      let a = l[i], b = r[i];
      a = a > 1 ? 1 : a < -1 ? -1 : a; b = b > 1 ? 1 : b < -1 ? -1 : b;
      out[2 * i] = a * 32767; out[2 * i + 1] = b * 32767;
    }
    window.audioApi.send(out.buffer);
  };
  const mute = ctx.createGain(); mute.gain.value = 0;
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  window.__keep = [stream, ctx, proc];
  return 'ok';
})()`;

async function startLoopback() {
  closeAudioWin();
  audioWin = new BrowserWindow({ show: false, webPreferences: { preload: path.join(__dirname, 'audiocap-preload.js'), contextIsolation: true, backgroundThrottling: false } });
  try {
    await audioWin.loadFile(path.join(__dirname, 'audiocap.html'));
    const r = await audioWin.webContents.executeJavaScript(LOOPBACK_JS, true);
    log('PC sound capture: ' + r);
  } catch (e) { log('Could not capture the PC sound: ' + ((e && e.message) || e) + '. The stream will have no sound.'); }
}
function closeAudioWin() { if (audioWin && !audioWin.isDestroyed()) audioWin.destroy(); audioWin = null; }

function launchGame(g) {
  try {
    gameProc = require('child_process').spawn(g.exe, parseArgs(g.args), { cwd: path.dirname(g.exe), stdio: 'ignore' });
  } catch (e) { log('Could not start the game: ' + e.message); gameProc = null; return; }
  const me = gameProc;
  me.on('error', e => log('Could not start the game: ' + e.message));
  me.on('exit', code => {
    if (gameProc === me) gameProc = null;
    if (running && !stopping) {
      log('The game closed (code ' + code + ').');
      if (g.restart) {
        log('Starting the game again in 5 seconds...');
        setTimeout(() => {
          if (running && !stopping && !gameProc) { launchGame(g); setTimeout(onGameRestarted, Math.max(3, Number(g.delay) || 0) * 1000); }
        }, 5000);
      }
    }
  });
  log('Started the game: ' + path.basename(g.exe));
}
function killGame() {
  const p = gameProc;
  gameProc = null;
  if (!p) return;
  try {
    if (process.platform === 'win32') require('child_process').spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true });
    else p.kill();
    log('Closed the game.');
  } catch {}
}

async function startNativeSource() {
  const g = cfgNow.game || {};
  if (g.launch) {
    if (!g.exe) log('No game program chosen - capturing whatever is on the screen.');
    else if (!fs.existsSync(g.exe)) { log('Game program not found: ' + g.exe); stopping = true; finish(); return; }
    else {
      launchGame(g);
      const delay = Math.max(0, Number(g.delay) || 0);
      if (delay) {
        log('Waiting ' + delay + ' seconds for the game to start...');
        for (let i = 0; i < delay * 10; i++) { await sleep(100); if (!running || stopping) return; }
      }
    }
  }
  await startGameAudio();
  if (!running || stopping) return;
  startNativePipeline();
}

async function nativePreview() {
  const g = (cfgNow && cfgNow.game) || {};
  try {
    const win = g.target === 'window';
    const sources = await desktopCapturer.getSources({ types: [win ? 'window' : 'screen'], thumbnailSize: { width: 320, height: 180 } });
    const s = win ? sources.find(x => x.name === g.windowTitle) : sources[0];
    if (s && !s.thumbnail.isEmpty()) send('preview', s.thumbnail.toDataURL());
  } catch {}
}

// ---- game-only sound (falls back to all PC sound) ----
async function resolveGamePid(g) {
  try {
    if (g.target === 'window' && g.windowTitle) {
      const w = (await appaudio.listWindows()).find(x => x.title === g.windowTitle);
      if (w) return w.pid;
    }
  } catch {}
  return gameProc ? gameProc.pid : 0;
}

function startAppAudio(pid) {
  const v = appaudio.verify();
  if (!v.ok) { log('Game-only sound is not available (' + v.reason + '). Using all PC sound instead.'); return false; }
  const started = Date.now();
  try {
    appAudio = appaudio.startCapture(pid, {
      onData: buf => { if (pl) pl.pushAudio(buf); },
      onExit: (code, why) => {
        appAudio = null;
        if (running && !stopping && Date.now() - started < 8000) {
          log('Game-only sound capture stopped (' + (why || 'code ' + code) + '). Using all PC sound instead.');
          startLoopback();
        }
      }
    });
    log("Capturing only the game's sound (process " + pid + ').');
    return true;
  } catch (e) { log('Game-only sound failed: ' + e.message); return false; }
}
function closeAppAudio() { if (appAudio) { appAudio.stop(); appAudio = null; } }

async function startGameAudio() {
  const g = cfgNow.game || {};
  closeAppAudio();
  closeAudioWin();
  if (g.audio !== 'system') {
    const pid = await resolveGamePid(g);
    if (!pid) log('Game-only sound needs the game to be started by this app, or a chosen window. Using all PC sound instead.');
    else if (startAppAudio(pid)) return;
  }
  await startLoopback();
}

function onGameRestarted() {
  if (!running || stopping) return;
  startGameAudio();
  if ((cfgNow.game || {}).target === 'window') {            // the window may have moved
    stopPipeline();
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => { if (running && !stopping) startNativePipeline(); }, 500);
  }
}

// ---- the picture stays black: try the other capture method (twice at most) ----
function handleBlack() {
  if (!running || stopping || !job || !job.native || mode !== 'live') return;
  const g = cfgNow.game || {};
  const now = job.nativeMethod || g.method || 'ddagrab';
  log('⚠ The picture has been black for 15 seconds.');
  if (blackSwitches < 2) {
    blackSwitches++;
    job.nativeMethod = now === 'ddagrab' ? 'gdigrab' : 'ddagrab';
    log('Trying the ' + (job.nativeMethod === 'ddagrab' ? 'GPU' : 'standard') + ' capture method instead...');
    stopPipeline();
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => { if (running && !stopping) startNativePipeline(); }, 500);
  } else {
    log('Still black. Make sure the game is visible on screen and runs in windowed or borderless-fullscreen mode (not exclusive fullscreen).');
  }
}

async function startNativePipeline() {
  if (pl || nativeStarting) return;
  nativeStarting = true;
  try {
    const g = cfgNow.game || {};
    const d = screen.getPrimaryDisplay();
    const sw = Math.round(d.size.width * d.scaleFactor), sh = Math.round(d.size.height * d.scaleFactor);
    let windowRect = null;
    if (g.target === 'window') {
      if (!g.windowTitle) throw new Error('Choose the game window first (press "Load windows").');
      windowRect = clampRect(await getWindowRect(g.windowTitle), sw, sh);   // the picture area of that window
    }
    if (!running || stopping) return;
    const v = nativeVideoInput({
      target: g.target, windowRect, method: job.nativeMethod || g.method, fps: job.fps, cursor: !!g.cursor,
      screenW: sw, screenH: sh, monitor: g.target === 'window' ? 1 : (Number(g.monitor) || 1)
    });
    const preset = cfgNow.preset === 'ultrafast' ? 'ultrafast' : 'veryfast';
    const cm = cfgNow.commentary || {};
    overloadTip = false;
    nativeStart = Date.now();
    const p = new Pipeline({
      ffmpegPath, videoInput: v.args, outW: job.w, outH: job.h, fps: job.fps, bitrate: job.br, preset,
      liveLike: mode === 'live' || mode === 'check', outArgs: job.outArgs,
      fit: mode === 'short' ? 'cover' : 'pad',                          // tall Shorts fill the frame
      watchBlack: true, blackLimit: 15000, onBlack: handleBlack,
      duck: (cm.duck !== undefined && cm.duck !== null && !isNaN(cm.duck) ? Number(cm.duck) : 35) / 100,
      voiceGain: (Number(cm.volume) || 100) / 100,
      onLog: msg => {
        log(msg);
        if (/Thread message queue blocking/.test(msg) && !overloadTip) {
          overloadTip = true;
          log("Tip: the stream can't keep up. Either the PC is too busy (use 720p and 30 fps, and set Encoder load to Light) or the internet upload is too slow (lower the bitrate, for example to 2500).");
        }
      },
      onClose: code => { if (pl !== p) return; handleNativeClosed(code, v.method); }
    });
    pl = p;
    log('Capturing ' + (windowRect ? 'the game window (' + windowRect.w + 'x' + windowRect.h + ')' : 'the whole screen (' + sw + 'x' + sh + ')') + ' with ' + (v.method === 'ddagrab' ? 'GPU capture' : 'standard capture') + '.');
    log('Video: ' + job.w + 'x' + job.h + ' at ' + job.fps + ' fps, ' + job.br + ' kbps, encoder ' + preset + (mode === 'live' ? '. Your internet upload should be at least ' + (job.br * 1.3 / 1000).toFixed(1) + ' Mbps.' : '.'));
    log(mode === 'live' ? 'Connecting to YouTube...' : job.outPath ? 'Recording to ' + job.outPath : 'Checking setup...');
    p.start();
    setTimeout(() => { if (pl === p && !p.closed) markRunning(); }, 3000);
    clearInterval(previewTimer);
    previewTimer = setInterval(nativePreview, 2500);
  } catch (e) {
    log(e.message);
    if (mode === 'live' && running && !stopping) scheduleRestart('Waiting for the game window');
    else if (running) { stopping = true; finish(); }
  } finally { nativeStarting = false; }
}

function handleNativeClosed(code, method) {
  if (method === 'ddagrab' && code !== 0 && Date.now() - nativeStart < 15000) {
    job.nativeMethod = 'gdigrab';
    log('GPU capture did not start (ffmpeg code ' + code + '). Switching to standard capture...');
    stopPipeline();
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => { if (running && !stopping) startNativePipeline(); }, 500);
    return;
  }
  handlePipelineClosed(code);
}

/* ---------------- ending ---------------- */
async function endLiveOnYouTube(info, makePublic) {
  log('Ending the live on YouTube...');
  try {
    await yt.endLive(info.broadcastId, makePublic);
    log('Live ended' + (makePublic ? ' and the recording is set to public.' : '.'));
  } catch (e) { log('Ending the live: ' + explain(e)); }
}

function finish() {
  const info = liveInfo;
  liveInfo = null;
  running = false;
  stopping = false;
  downSince = 0;
  clearTimeout(restartTimer);
  clearTimeout(endTimer);
  clearInterval(switchTimer);
  clearInterval(viewerTimer);
  clearTimeout(chatTimer);
  stopCommentary();
  stopPipeline();
  destroyPage();
  closeAudioWin();
  closeAppAudio();
  if (gameProc) { if (!cfgNow || !cfgNow.game || cfgNow.game.close !== false) killGame(); else gameProc = null; }
  if (blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null; }
  send('timer', null);
  send('preview', '');
  status('idle');
  if (info && cfgNow) endLiveOnYouTube(info, !!cfgNow.makePublic);
}

/* ---------------- YouTube extras while live ---------------- */
function startLiveInfo() {
  const info = liveInfo;
  if (!info) return;
  const tickViewers = async () => {
    if (liveInfo !== info) return;
    try { send('viewers', await yt.getStats(info.broadcastId)); } catch (e) { log('Viewer count: ' + explain(e)); }
  };
  tickViewers();
  viewerTimer = setInterval(tickViewers, 60000);

  let token = null;
  const pollChat = async () => {
    if (liveInfo !== info || !info.chatId) return;
    let wait = 60000;
    try {
      const r = await yt.listChat(info.chatId, token);
      token = r.nextPageToken;
      (r.items || []).forEach(m => {
        const text = (m.snippet && (m.snippet.displayMessage || '')) || '';
        if (text) send('chat', { author: (m.authorDetails && m.authorDetails.displayName) || '?', text });
      });
      wait = Math.max(25000, Number(r.pollingIntervalMillis) || 0);
    } catch (e) { log('Chat: ' + explain(e)); }
    chatTimer = setTimeout(pollChat, wait);
  };
  chatTimer = setTimeout(pollChat, 20000);

  const msg = String((cfgNow && cfgNow.postMsg) || '').trim();
  if (msg && info.chatId) {
    setTimeout(async () => {
      for (let i = 0; i < 4; i++) {
        if (liveInfo !== info) return;
        try {
          await yt.sendChat(info.chatId, msg);
          log('Posted your welcome message in the chat. Pin it in YouTube Studio if you like.');
          return;
        } catch (err) {
          if (i === 3) log('Could not post the chat message: ' + explain(err));
          else await new Promise(r => setTimeout(r, 20000));
        }
      }
    }, 30000);
  }

  setTimeout(async () => {
    if (liveInfo !== info) return;
    try {
      const jpg = await grabThumb();
      if (jpg) { await yt.setThumbnail(info.broadcastId, jpg); log('Thumbnail set from a screenshot of the stream.'); }
    } catch (err) { log('Thumbnail: ' + explain(err)); }
  }, 20000);
}

async function uploadJob(j) {
  status('uploading');
  log('Uploading to YouTube...');
  lastPct = -1;
  try {
    let title = String(j.meta.title || 'Satisfying video').trim();
    let desc = String(j.meta.desc || '').trim();
    if (j.kind === 'short') {
      title = title.replace(/\s*#shorts\b/ig, '').trim().slice(0, 91) + ' #Shorts';
      if (!/#shorts/i.test(desc)) desc += '\n\n#Shorts';
    }
    const res = await yt.uploadVideo(j.outPath, {
      title, description: desc, tags: parseTags(j.meta.tags), privacy: j.privacy,
      onProgress: p => { const pct = Math.floor(p * 100); if (pct !== lastPct) { lastPct = pct; send('upload-progress', pct); } }
    });
    const got = res.status && res.status.privacyStatus;
    log('Uploaded: https://youtu.be/' + res.id + (got ? ' (privacy: ' + got + ')' : ''));
    if (got && got !== j.privacy) log('YouTube set the video to "' + got + '". New apps start private until Google reviews them. Change it to public in YouTube Studio.');
    if (j.thumb && j.kind === 'video') {
      try { await yt.setThumbnail(res.id, j.thumb); log('Thumbnail set.'); } catch (e) { log('Thumbnail: ' + explain(e)); }
    }
  } catch (e) {
    log('Upload failed: ' + explain(e) + ' The file is still saved at ' + j.outPath);
  }
  send('upload-progress', null);
  status('idle');
}

function fileJobEnded(code) {
  const j = job;
  const st = pl ? pl.stats : { frames: 0, dropped: 0, audioReal: 0, audioPad: 0 };
  if (j.kind === 'check' && j.native) {
    const realSec = (st.audioReal / AUDIO_BYTES_PER_SEC).toFixed(1);
    const black = st.blackSeconds || 0;
    log('Check numbers: PC sound captured for ' + realSec + ' s, black picture for ' + black.toFixed(1) + ' s (of 6).');
    if (code !== 0) log('❌ Check failed (ffmpeg code ' + code + '). Read the lines above.');
    else if (black >= 3) log('⚠ The capture is BLACK. Run the game in windowed or borderless-fullscreen mode (not exclusive fullscreen), choose "Whole screen", or try the other capture method.');
    else if (st.audioReal < AUDIO_BYTES_PER_SEC * 0.3) log("⚠ The picture works, but no sound was captured. Make sure the game is making sound. If it is, set Sound to 'All PC sound' (the game may play its sound through a helper program).");
    else log('✅ Check passed: picture and sound both work. Look at the preview picture to make sure it shows your game.');
    finish();
    return;
  }
  if (j.kind === 'check') {
    const realSec = (st.audioReal / AUDIO_BYTES_PER_SEC).toFixed(1);
    log('Check numbers: ' + st.frames + ' frames sent (' + st.dropped + ' skipped because ffmpeg was too slow), page sound captured for ' + realSec + ' s.');
    if (code !== 0) log('❌ Check failed (ffmpeg code ' + code + '). Read the lines above.');
    else if (st.frames < 6 * j.fps * 0.8) log('⚠ Check finished, but the page sent too few frames. Try 720p / 30 fps, or a lighter page.');
    else if (st.audioReal < AUDIO_BYTES_PER_SEC * 0.3) log('⚠ Video works, but the page made no sound. If it should have sound, raise "Click delay" or turn on "Click the page once".');
    else log('✅ Check passed: picture and sound both work. You can Go Live.');
    if (cfgNow && cfgNow.commentary && cfgNow.commentary.enabled) {
      const vs = (st.voiceFrames / 48000).toFixed(1);
      log(st.voiceFrames > 24000 ? '🎙 Voice commentary mixed in for ' + vs + ' s.' : '⚠ Commentary is on, but no voice was mixed in. Check the API key and voice (see the lines above).');
    }
    finish();
    return;
  }
  const ok = code === 0 && fs.existsSync(j.outPath);
  log(ok ? 'Video saved: ' + j.outPath : 'Recording failed (code ' + code + ').');
  finish();
  if (ok && j.upload) uploadJob(j);
}

/* ---------------- voice commentary ---------------- */
function startCommentary(cfg, kind) {
  const c = cfg.commentary;
  if (!c || !c.enabled) return;
  const engine = c.engine || 'eleven';
  if (engine === 'eleven' && (!c.apiKey || !c.voiceId)) { log('Commentary is on, but the ElevenLabs API key or voice is missing - skipping it.'); return; }
  if (engine === 'piper' && (!fs.existsSync(c.piperExe || '') || !fs.existsSync(c.piperModel || ''))) { log('Commentary is on, but piper.exe or the Piper voice file is missing - skipping it.'); return; }
  if (!(c.rules || []).length && kind !== 'test' && kind !== 'check') log('Commentary is on, but there are no rules yet - add some in section 6.');
  commentator = new Commentator({
    rules: c.rules || [], minGap: Number(c.minGap) || 6, maxPerMin: Number(c.maxPerMin) || 4, maxChars: Number(c.maxChars) || 60000,
    getReadings: readPage, speak: text => speakLine(c, text), onLog: m => log('Commentary: ' + m)
  });
  commentator.start();
  log('Commentary on: ' + (engine === 'windows' ? 'Windows voice' : engine === 'piper' ? 'Piper' : 'ElevenLabs') + ', ' + (c.rules || []).length + ' rules.');
  if (kind === 'test' || kind === 'check') setTimeout(() => { if (commentator) commentator.say('Commentary check. The voice is working.'); }, 2500);
}

function stopCommentary() {
  if (!commentator) return;
  log('Commentary used ' + commentator.chars + ' characters this run.');
  commentator.stop();
  commentator = null;
}

async function readPage() {
  if (!page || page.isDestroyed() || !commentator) return [];
  try { return await page.webContents.executeJavaScript(commentator.readerScript(), true); } catch { return []; }
}

function synthesize(c, text) {
  if (c.engine === 'windows') return voices.windowsTts({ ffmpegPath, text, voice: c.windowsVoice, speed: c.speed });
  if (c.engine === 'piper') return voices.piperTts({ ffmpegPath, piperExe: c.piperExe, model: c.piperModel, text, speed: c.speed });
  return eleven.tts({ apiKey: c.apiKey, voiceId: c.voiceId, model: c.model, text });
}
const voiceKey = c => c.engine === 'windows' ? 'win|' + c.windowsVoice + '|' + c.speed
  : c.engine === 'piper' ? 'piper|' + c.piperModel + '|' + c.speed : 'el|' + c.voiceId + '|' + c.model;

async function speakLine(c, text) {
  const key = voiceKey(c) + '|' + text;
  let samples = voiceCache.get(key);
  let billed = 0;                                   // repeated lines come from memory; free engines never bill
  if (!samples) {
    samples = await synthesize(c, text);
    if (c.engine === 'eleven') billed = text.length;
    voiceCache.set(key, samples);
    if (voiceCache.size > 150) voiceCache.delete(voiceCache.keys().next().value);
  }
  if (!pl) throw new Error('the stream is not running right now');
  pl.speak(samples);
  log('Says: ' + text);
  const t0 = Date.now();
  while (pl && pl.voiceRemainingFrames() > 0 && Date.now() - t0 < samples.length / 96000 * 1000 + 3000) await sleep(100);
  return billed;
}

/* ---------------- messages from the window ---------------- */
ipcMain.on('audio', (e, ab) => {
  if (!page || page.isDestroyed() || e.sender !== page.webContents || !pl) return;
  pl.pushAudio(Buffer.from(ab));
});
ipcMain.on('audio-loop', (e, ab) => {
  if (!audioWin || audioWin.isDestroyed() || e.sender !== audioWin.webContents || !pl) return;
  pl.pushAudio(Buffer.from(ab));
});
ipcMain.on('audiocap-log', (e, m) => log('Sound capture: ' + m));
ipcMain.handle('list-windows', async () => {
  try {
    if (process.platform === 'win32' && appaudio.verify().ok) {
      const w = await appaudio.listWindows();
      return { ok: true, windows: [...new Set(w.map(x => x.title).filter(t => t !== 'Satisfying Streamer'))] };
    }
  } catch {}
  try {
    const s = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
    const names = [...new Set(s.map(x => x.name).filter(n => n && n !== 'Satisfying Streamer'))];
    return { ok: true, windows: names };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.on('cap-log', (e, m) => {
  if (page && !page.isDestroyed() && e.sender === page.webContents) log('Page: ' + m);
});

ipcMain.handle('get-settings', () => loadSettings());
ipcMain.handle('pick-files', async () => {
  const r = await dialog.showOpenDialog(ui, {
    filters: [{ name: 'Web page', extensions: ['html', 'htm'] }],
    properties: ['openFile', 'multiSelections']
  });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle('eleven-voices', async (e, apiKey) => {
  try { return { ok: true, voices: await eleven.listVoices(String(apiKey || '').trim()) }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('voice-test', async (e, c) => {
  try {
    const s = await synthesize({ ...c, apiKey: String(c.apiKey || '').trim() }, 'Hello! This is your commentary voice.');
    return { ok: true, wav: eleven.toWavBase64(s), seconds: +(s.length / 96000).toFixed(1) };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('windows-voices', async () => {
  try { return { ok: true, voices: await voices.windowsVoices() }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('pick-file', async (e, name, exts) => {
  const r = await dialog.showOpenDialog(ui, { filters: [{ name, extensions: exts }], properties: ['openFile'] });
  return r.canceled ? '' : r.filePaths[0];
});
ipcMain.on('show-log', () => shell.showItemInFolder(logPath()));
ipcMain.on('open-studio', () => shell.openExternal('https://studio.youtube.com'));

ipcMain.handle('yt-status', async (e, id, secret) => {
  yt.setCreds(id, secret);
  if (!yt.isLoggedIn()) return { loggedIn: false };
  try { return { loggedIn: true, name: await yt.channelName() }; }
  catch (err) { return { loggedIn: false, error: explain(err) }; }
});
ipcMain.handle('yt-login', async (e, id, secret) => {
  try {
    yt.setCreds(id, secret);
    await yt.login();
    return { ok: true, name: await yt.channelName() };
  } catch (err) { return { ok: false, error: explain(err) }; }
});
ipcMain.handle('yt-logout', () => { yt.logout(); return true; });
ipcMain.handle('chat-send', async (e, text) => {
  if (!liveInfo || !liveInfo.chatId) return { ok: false, error: 'Not live right now.' };
  try { await yt.sendChat(liveInfo.chatId, String(text || '')); return { ok: true }; }
  catch (err) { return { ok: false, error: explain(err) }; }
});

ipcMain.on('start', async (e, cfg, kind) => {
  if (running) return;
  kind = kind || 'live';
  const isFile = kind !== 'live';
  yt.setCreds(cfg.clientId, cfg.clientSecret);

  // ---- checks ----
  let secs = 0;
  if (kind === 'live') {
    if (cfg.mode === 'auto' && !yt.isLoggedIn()) { log('Log in to YouTube first (section 2), or choose "Manual stream key".'); return; }
    if (cfg.mode !== 'auto' && !String(cfg.key || '').trim()) { log('Please paste your YouTube stream key first (or log in and choose Automatic).'); return; }
    if (!(Number(cfg.hours) > 0)) { log('Please enter how many hours to stream.'); return; }
  } else if (kind === 'test') {
    secs = 30;
  } else if (kind === 'check') {
    secs = 6;
  } else {
    secs = Math.round(kind === 'video' ? Number(cfg.videoMinutes) * 60 : Number(cfg.shortSeconds));
    if (!(secs > 0)) { log('Please enter the length first.'); return; }
    if (kind === 'short' && secs > 180) { log('Shorts can be at most 3 minutes (180 seconds).'); return; }
    if (cfg.upload && !yt.isLoggedIn()) { log('Log in to YouTube first (section 2), or untick "Upload when finished".'); return; }
  }

  // ---- which page(s) ----
  const exists = f => f && fs.existsSync(f);
  if (isFile) playlist = [exists(cfg.selectedFile) ? cfg.selectedFile : (cfg.files || []).find(exists)].filter(Boolean);
  else playlist = (cfg.files || []).filter(exists);
  if ((cfg.files || []).length && !playlist.length) log('Chosen files not found - using the built-in page.');
  playIdx = 0;
  blackSwitches = 0;

  saveSettings(cfg);
  cfgNow = cfg;
  mode = kind;
  running = true;
  stopping = false;
  downSince = 0;
  blocker = powerSaveBlocker.start('prevent-app-suspension');
  status('starting');

  // ---- job settings ----
  let w = 1280, h = 720, br = 4500, outArgs;
  if (kind === 'live' || kind === 'check') {
    [w, h] = cfg.res === '1080' ? [1920, 1080] : [1280, 720];
    br = Number(cfg.bitrate) || 4500;
  } else if (kind === 'video') { w = 1920; h = 1080; br = 8000; }
  else if (kind === 'short') { w = 1080; h = 1920; br = 6000; }
  let outPath = '';
  if (kind === 'check') {
    outArgs = ['-t', '6', '-f', 'null', '-'];
  } else if (isFile) {
    const dir = kind === 'test' ? app.getPath('videos') : path.join(app.getPath('videos'), 'Satisfying Streamer');
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    outPath = path.join(dir, kind === 'test' ? 'stream-test.mp4' : kind + '-' + stamp + '.mp4');
    outArgs = ['-t', String(secs), '-movflags', '+faststart', '-f', 'mp4', '-y', outPath];
  }
  job = {
    kind, w, h, fps: (kind === 'live' || kind === 'check') ? (Number(cfg.fps) || 30) : 30, br, outArgs, outPath, thumb: null,
    upload: kind === 'video' || kind === 'short' ? !!cfg.upload : false,
    privacy: cfg.uploadPrivacy || 'public',
    meta: (cfg.meta && cfg.meta[kind]) || {},
    native: cfg.source === 'game'
  };

  // ---- live: create the broadcast (or use the typed key) ----
  if (kind === 'live') {
    if (cfg.mode === 'auto') {
      log('Creating the live on YouTube...');
      try {
        const m = (cfg.meta && cfg.meta.live) || {};
        const live = await yt.createLive({ title: m.title, description: m.desc, tags: parseTags(m.tags), privacy: cfg.privacy });
        if (!running) { yt.endLive(live.broadcastId, false).catch(() => {}); return; }
        liveInfo = live;
        job.outArgs = ['-flvflags', 'no_duration_filesize', '-f', 'flv', live.rtmp];
        (live.warnings || []).forEach(wm => log(wm));
        log('Live created (' + cfg.privacy + '): https://www.youtube.com/watch?v=' + live.broadcastId);
      } catch (err) {
        log('Could not create the live: ' + explain(err));
        finish();
        return;
      }
    } else {
      job.outArgs = ['-flvflags', 'no_duration_filesize', '-f', 'flv', 'rtmp://a.rtmp.youtube.com/live2/' + cfg.key.trim()];
    }
    const hours = Number(cfg.hours);
    const ms = hours * 3600000;
    send('timer', Date.now() + ms);
    log('Will stream for ' + hours + ' hour(s), then stop automatically.');
    endTimer = setTimeout(() => {
      log('Time is up. Ending the live stream.');
      stopping = true;
      finish();
    }, ms);
    const every = Number(cfg.switchMin) || 30;
    if (playlist.length > 1 && !job.native) {
      log('Playlist: ' + playlist.length + ' pages, switching every ' + every + ' minute(s) with no break in the stream.');
      switchTimer = setInterval(switchPage, every * 60000);
    }
    clearInterval(watchdog);
    watchdog = setInterval(() => {
      if (!running || stopping || !pl || pl.native) return;
      if (pl.stats.frames === wdFrames) wdStale++; else { wdStale = 0; wdFrames = pl.stats.frames; }
      if (wdStale >= 5) { wdStale = 0; failOrRestart('No video data for 25 seconds'); }
    }, 5000);
  } else {
    send('timer', Date.now() + secs * 1000);
    log(kind === 'check' ? 'CHECK: capturing 6 seconds to test the page, picture, sound and ffmpeg.'
      : kind === 'test' ? 'TEST: recording 30 seconds.'
      : 'Recording a ' + (kind === 'short' ? 'Short' : 'video') + ' of ' + secs + ' seconds (real time).');
  }
  if (job.native) {
    startCommentary(cfg, kind);          // games use timed lines (no page text to read)
    startNativeSource();
  } else {
    startCommentary(cfg, kind);
    createPage();
  }
});

ipcMain.on('stop', () => {
  if (!running) return;
  stopping = true;
  log('Stopped.');
  finish();
});

app.whenReady().then(() => {
  yt.loadTokens();
  // lets the sound-capture window hear the PC's sound (Windows "loopback")
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] }).then(sources => callback({ video: sources[0], audio: 'loopback' }), () => callback({}));
  });
  try { if (fs.existsSync(logPath()) && fs.statSync(logPath()).size > 2000000) fs.unlinkSync(logPath()); } catch {}
  ui = new BrowserWindow({
    width: 640, height: 940, title: 'Satisfying Streamer', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'ui-preload.js'), contextIsolation: true }
  });
  ui.loadFile(path.join(__dirname, 'index.html'));
  ui.webContents.once('did-finish-load', () => {
    log('Started. Electron ' + process.versions.electron + ', Chromium ' + process.versions.chrome + '. Log file: ' + logPath());
    try {
      const r = spawnSync(ffmpegPath, ['-version'], { timeout: 8000, windowsHide: true });
      log('ffmpeg: ' + (r.stdout && r.stdout.length ? r.stdout.toString().split('\n')[0] : 'CANNOT RUN (' + ((r.error && r.error.message) || 'blocked?') + ') at ' + ffmpegPath));
    } catch (err) { log('ffmpeg check failed: ' + err.message); }
    const s = loadSettings();
    if (s.autostart && (s.key || s.mode === 'auto')) {
      log('Auto-start is on.');
      setTimeout(() => ipcMain.emit('start', {}, { ...s, meta: {} }, 'live'), 1500);
    }
  });
});
app.on('before-quit', () => webserver.closeAll());
app.on('window-all-closed', () => app.quit());
