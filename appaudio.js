// Captures the sound of ONE program (the game) instead of all PC sound.
// Uses the MIT-licensed "application-loopback" programs (Windows 10/11 only). No Electron code in here.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// The exact files this app was tested against. If they differ, they are not used.
const HASHES = {
  'ApplicationLoopback.exe': 'e99e9d938129e725ada7ea58334f860c674068856e1c32a4ff15e20dbf14dc9d',
  'ProcessList.exe': '50cf7bc0d61656e8b990c86b6922201ef2d262606a56f7dc2bd19209c09a4571'
};

function binDir() {
  let root;
  try { root = path.dirname(require.resolve('application-loopback/package.json')); }
  catch { root = path.join(__dirname, 'node_modules', 'application-loopback'); }
  return path.join(root.replace('app.asar', 'app.asar.unpacked'), 'bin', 'win32-x64');
}

function verify(dir = binDir(), hashes = HASHES) {
  for (const [name, want] of Object.entries(hashes)) {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) return { ok: false, reason: name + ' is missing' };
    const got = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    if (got !== want) return { ok: false, reason: name + ' is not the file this app was tested with' };
  }
  return { ok: true };
}

// "1234;5678;My Game" per line -> [{pid, hwnd, title}]
function parseWindows(text) {
  return String(text).split(/\r?\n/).map(line => {
    const [pid, hwnd, ...rest] = line.split(';');
    const title = rest.join(';').trim();
    if (!/^\d+$/.test(pid || '') || !hwnd || !title) return null;
    return { pid: Number(pid), hwnd, title };
  }).filter(Boolean);
}

function listWindows({ dir = binDir(), exe = 'ProcessList.exe', timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let out = '';
    let p;
    try { p = spawn(path.join(dir, exe), [], { windowsHide: true }); } catch (e) { return reject(e); }
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('listing windows timed out')); }, timeout);
    p.stdout.on('data', d => { out += d; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', () => { clearTimeout(t); resolve(parseWindows(out)); });
  });
}

// Starts capturing one program. Data arrives as 48 kHz stereo 16-bit PCM, always in whole 4-byte frames.
function startCapture(pid, { dir = binDir(), exe = 'ApplicationLoopback.exe', onData, onExit } = {}) {
  const p = spawn(path.join(dir, exe), [String(pid)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let rest = Buffer.alloc(0);
  let first = true;
  let stopped = false;
  p.stdout.on('data', chunk => {
    let buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    if (first) {                                   // some builds start with a WAV header: skip it if present
      if (buf.length < 12) { rest = buf; return; }
      first = false;
      if (buf.toString('ascii', 0, 4) === 'RIFF') {
        const i = buf.indexOf('data');
        buf = i >= 0 && buf.length >= i + 8 ? buf.subarray(i + 8) : Buffer.alloc(0);
      }
    }
    const n = buf.length & ~3;
    rest = Buffer.from(buf.subarray(n));
    if (n && onData) onData(Buffer.from(buf.subarray(0, n)));
  });
  p.on('error', e => { if (!stopped && onExit) onExit(-1, e.message); });
  p.on('close', code => { if (!stopped && onExit) onExit(code); });
  return { proc: p, stop() { stopped = true; try { p.kill(); } catch {} } };
}

module.exports = { HASHES, binDir, verify, parseWindows, listWindows, startCapture };
