// Tiny local web server so web exports (Godot, Unity WebGL, ...) can run: they cannot load from a plain file.
const http = require('http');
const fs = require('fs');
const path = require('path');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.wasm': 'application/wasm', '.pck': 'application/octet-stream',
  '.data': 'application/octet-stream', '.unityweb': 'application/octet-stream', '.bin': 'application/octet-stream',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

// A folder that holds a .wasm / .pck / .data / .unityweb file next to the page is a web game export.
function looksLikeWebGame(file) {
  try { return fs.readdirSync(path.dirname(file)).some(f => /\.(wasm|pck|unityweb|data)$/i.test(f)); }
  catch { return false; }
}

const servers = new Map(); // root folder -> Promise<{base, server}>

function start(root) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let rel;
      try { rel = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname); }
      catch { res.statusCode = 400; return res.end(); }
      let full = path.normalize(path.join(root, rel));
      if (full !== root && !full.startsWith(root + path.sep)) { res.statusCode = 403; return res.end('Forbidden'); }
      try { if (fs.statSync(full).isDirectory()) full = path.join(full, 'index.html'); } catch {}
      fs.stat(full, (err, st) => {
        if (err || !st.isFile()) { res.statusCode = 404; return res.end('Not found'); }
        const headers = {
          'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
          'Accept-Ranges': 'bytes',
          // lets threaded web exports (SharedArrayBuffer) run
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'cross-origin'
        };
        const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
        if (m && (m[1] || m[2])) {
          const s = m[1] ? parseInt(m[1], 10) : Math.max(0, st.size - parseInt(m[2], 10));
          let e = m[1] && m[2] ? parseInt(m[2], 10) : st.size - 1;
          e = Math.min(e, st.size - 1);
          if (s > e || s >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
          res.writeHead(206, { ...headers, 'Content-Range': 'bytes ' + s + '-' + e + '/' + st.size, 'Content-Length': e - s + 1 });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(full, { start: s, end: e }).pipe(res);
        }
        res.writeHead(200, { ...headers, 'Content-Length': st.size });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(full).pipe(res);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ base: 'http://127.0.0.1:' + server.address().port + '/', server }));
  });
}

// Returns the base URL of a server for this folder (one server per folder, reused).
function ensure(root) {
  root = path.resolve(root);
  if (!servers.has(root)) servers.set(root, start(root));
  return servers.get(root).then(s => s.base);
}

function closeAll() {
  for (const p of servers.values()) p.then(s => { try { s.server.close(); } catch {} }).catch(() => {});
  servers.clear();
}

module.exports = { looksLikeWebGame, ensure, closeAll };
