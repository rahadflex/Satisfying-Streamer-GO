// Builds the ffmpeg input for capturing a game / the screen on Windows. No Electron code in here.
const { spawn } = require('child_process');

const even = n => Math.max(2, Math.floor(n / 2) * 2);

// Keeps a window rectangle inside the screen (capture tools reject negative or oversized areas).
function clampRect(r, screenW, screenH) {
  let { x, y, w, h } = r;
  if (x < 0) { w += x; x = 0; }
  if (y < 0) { h += y; y = 0; }
  if (screenW && x + w > screenW) w = screenW - x;
  if (screenH && y + h > screenH) h = screenH - y;
  if (w < 16 || h < 16) throw new Error('The game window is outside the screen. Move it onto the main screen.');
  return { x, y, w: even(w), h: even(h) };
}

// target 'window' captures a rectangle of the composed screen (so GPU games never come out black).
function nativeVideoInput({ target, windowRect, method, fps, cursor, screenW, screenH, monitor = 1 }) {
  const mouse = cursor ? '1' : '0';
  const crop = target === 'window' ? windowRect : null;
  if (target === 'window' && !crop) throw new Error('Could not find the game window. Start the game first.');
  if (method === 'gdigrab') {
    const a = ['-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', mouse];
    if (crop) a.push('-offset_x', String(crop.x), '-offset_y', String(crop.y), '-video_size', crop.w + 'x' + crop.h);
    else { a.push('-offset_x', '0', '-offset_y', '0'); if (screenW && screenH) a.push('-video_size', screenW + 'x' + screenH); }
    a.push('-i', 'desktop');
    return { method: 'gdigrab', args: a };
  }
  // GPU screen capture (Desktop Duplication): fastest, copes with fast games
  let opts = 'output_idx=' + Math.max(0, monitor - 1) + ':framerate=' + fps + ':draw_mouse=' + mouse;
  if (crop) opts += ':offset_x=' + crop.x + ':offset_y=' + crop.y + ':video_size=' + crop.w + 'x' + crop.h;
  return { method: 'ddagrab', args: ['-f', 'lavfi', '-i', 'ddagrab=' + opts + ',hwdownload,format=bgra'] };
}

// Finds a window by its exact title and returns where its picture area is on screen (physical pixels).
const RECT_SCRIPT = [
  'Add-Type @"',
  'using System; using System.Runtime.InteropServices;',
  'public class W {',
  '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }',
  '  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X, Y; }',
  '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
  '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t);',
  '  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);',
  '  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref PT p);',
  '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
  '}',
  '"@',
  '[void][W]::SetProcessDPIAware()',
  '$h = [W]::FindWindow($null, $env:WIN_TITLE)',
  "if ($h -eq [IntPtr]::Zero) { Write-Output 'NOTFOUND'; exit 0 }",
  "if ([W]::IsIconic($h)) { Write-Output 'MINIMIZED'; exit 0 }",
  '$r = New-Object W+RECT',
  '[void][W]::GetClientRect($h, [ref]$r)',
  '$p = New-Object W+PT',
  '[void][W]::ClientToScreen($h, [ref]$p)',
  "Write-Output ('{0},{1},{2},{3}' -f $p.X, $p.Y, ($r.R - $r.L), ($r.B - $r.T))"
].join('\n');

function parseRect(text) {
  const t = String(text).trim();
  if (t === 'NOTFOUND') throw new Error('The window was not found. Check the title and that the game is running.');
  if (t === 'MINIMIZED') throw new Error('The game window is minimized. Open it on screen.');
  const m = /^(-?\d+),(-?\d+),(\d+),(\d+)$/.exec(t.split(/\r?\n/).pop().trim());
  if (!m) throw new Error('Could not read the window position (' + t.slice(0, 80) + ')');
  return { x: +m[1], y: +m[2], w: +m[3], h: +m[4] };
}

function getWindowRect(title, { shell = 'powershell.exe', timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    let p;
    const enc = Buffer.from(RECT_SCRIPT, 'utf16le').toString('base64');
    try { p = spawn(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, env: { ...process.env, WIN_TITLE: title } }); }
    catch (e) { return reject(e); }
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('finding the window timed out')); }, timeout);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', () => { clearTimeout(t); try { resolve(parseRect(out)); } catch (e) { reject(err.trim() ? new Error(e.message + ' (' + err.trim().split('\n')[0] + ')') : e); } });
  });
}

// '--fullscreen --path "C:\my game"' -> ['--fullscreen', '--path', 'C:\my game']
function parseArgs(s) {
  const out = [];
  String(s || '').replace(/"([^"]*)"|(\S+)/g, (_, q, w) => { out.push(q !== undefined ? q : w); });
  return out;
}

module.exports = { nativeVideoInput, parseArgs, getWindowRect, parseRect, clampRect };
