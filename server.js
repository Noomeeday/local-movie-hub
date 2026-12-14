const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const DRIVE_ROOT = path.parse(__dirname).root;
const SCAN_ROOTS = [DRIVE_ROOT];
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v']);
const SUBTITLE_EXTENSIONS = new Set(['.vtt', '.srt']);
const POSTER_NAMES = ['poster.jpg', 'poster.png', 'folder.jpg', 'cover.jpg'];
const THUMB_NAMES = ['thumbnail.jpg', 'thumbnail.png', 'thumb.jpg', 'backdrop.jpg'];
const CACHE_FILE = path.join(__dirname, 'metadata-cache.json');
const REQUESTS_FILE = path.join(__dirname, 'requests.json');
const USERS_FILE = path.join(__dirname, 'users.json');
const SUPPORT_FILE = path.join(__dirname, 'support.json');
const ADMIN_EMAIL = 'admin@embretta.local';
const ADMIN_PASS = process.env.ADMIN_PASS || 'embretta2010';
const ASSETS_DIR = path.join(__dirname, 'assets');

const IGNORED_DIRS = new Set([
  '$recycle.bin',
  'system volume information',
  'adobe',
  'adobe photoshop 2023',
  'aitemp',
  'far cry 5',
  'microsoft vs code',
  'psautorecover',
  'tor browser',
  'vlc',
  'local-movies',
  'node_modules',
  '.git'
]);

const MIME_TYPES = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg'
};

let movieLibrary = [];
let metadataCache = {};

try {
  if (fs.existsSync(CACHE_FILE)) {
    metadataCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  }
} catch {
  metadataCache = {};
}

if (!fs.existsSync(ASSETS_DIR)) {
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(metadataCache, null, 2));
  } catch {
    // Ignore cache write errors
  }
}

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchText(res.headers.location).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

async function fetchPosterFromPosterDB(title) {
  try {
    const html = await fetchText(`https://theposterdb.com/search?term=${encodeURIComponent(title)}`);
    const match = html.match(/https:\/\/theposterdb\.com\/api\/assets\/\d+/i);
    if (match) return match[0];
  } catch {
    // Fallback if PosterDB is unreachable or blocks
  }
  return null;
}

async function fetchFromWikipedia(title, year) {
  try {
    const q = encodeURIComponent(year ? `${title} ${year} film` : `${title} film`);
    const searchRaw = await fetchText(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${q}&srlimit=1&format=json`);
    const searchData = JSON.parse(searchRaw);
    const pageTitle = searchData?.query?.search?.[0]?.title;
    if (!pageTitle) return {};

    const summaryRaw = await fetchText(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`);
    const summary = JSON.parse(summaryRaw);
    return {
      posterUrl: summary?.originalimage?.source || summary?.thumbnail?.source || null,
      overview: summary?.extract || null
    };
  } catch {
    return {};
  }
}

async function fetchMovieMetadata(title, year) {
  const cacheKey = `${title.toLowerCase()}|${year || ''}`;
  if (metadataCache[cacheKey] && metadataCache[cacheKey].posterUrl) {
    return metadataCache[cacheKey];
  }

  let posterUrl = await fetchPosterFromPosterDB(title);
  let genre = null;
  let overview = null;
  let director = null;
  let cast = null;

  try {
    const query = encodeURIComponent(year ? `${title} ${year}` : title);
    const raw = await fetchText(`https://itunes.apple.com/search?term=${query}&media=movie&limit=1`);
    const data = JSON.parse(raw);
    if (data.results && data.results.length > 0) {
      const item = data.results[0];
      if (!posterUrl && item.artworkUrl100) {
        posterUrl = item.artworkUrl100.replace('100x100bb', '1200x1800bb');
      }
      genre = item.primaryGenreName || null;
      overview = item.longDescription || item.shortDescription || null;
      director = item.artistName || null;
    }
  } catch {
    // Offline or API error
  }

  if (!posterUrl || !overview) {
    const wiki = await fetchFromWikipedia(title, year);
    if (!posterUrl && wiki.posterUrl) posterUrl = wiki.posterUrl;
    if (!overview && wiki.overview) overview = wiki.overview;
  }

  const info = { posterUrl, genre, overview, director, cast };
  if (posterUrl) {
    metadataCache[cacheKey] = info;
    saveCache();
  }
  return info;
}

function parseMovieMetadata(filePath, rootPath) {
  const relPath = path.relative(rootPath, filePath);
  const fileName = path.basename(filePath, path.extname(filePath));
  const parentDir = path.basename(path.dirname(filePath));
  const rawName = fileName.length > 3 ? fileName : parentDir;

  const yearMatch = rawName.match(/\b(19\d{2}|20\d{2})\b/);
  const year = yearMatch ? yearMatch[1] : null;

  const qualityMatch = rawName.match(/\b(2160p|4K|1080p|720p|480p)\b/i);
  const quality = qualityMatch ? qualityMatch[1].toUpperCase() : null;

  let title = rawName
    .replace(/^www\.[^\s-]+\s*-\s*/i, '')
    .replace(/[\.\_]/g, ' ')
    .replace(/[\(\[]?(19\d{2}|20\d{2})[\)\]]?.*$/i, '')
    .replace(/\b(1080p|720p|2160p|4k|bluray|brrip|webrip|x264|x265|h\s*265|10bit|ddp.*|classics|ivy)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!title) title = fileName;

  return { title, year, quality, relPath };
}

function scanDirectory(dir, rootPath, results = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name.toLowerCase())) continue;
      scanDirectory(fullPath, rootPath, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (VIDEO_EXTENSIONS.has(ext)) {
        try {
          const stat = fs.statSync(fullPath);
          if (stat.size < 5 * 1024 * 1024) continue;

          const baseName = path.basename(fullPath, ext);
          const folder = path.dirname(fullPath);

          let subtitlePath = null;
          for (const subExt of SUBTITLE_EXTENSIONS) {
            const candidate = path.join(folder, baseName + subExt);
            if (fs.existsSync(candidate)) {
              subtitlePath = candidate;
              break;
            }
          }

          let localPosterPath = null;
          for (const posterName of POSTER_NAMES) {
            const candidate = path.join(folder, posterName);
            if (fs.existsSync(candidate)) {
              localPosterPath = candidate;
              break;
            }
          }

          let localThumbPath = null;
          for (const thumbName of THUMB_NAMES) {
            const candidate = path.join(folder, thumbName);
            if (fs.existsSync(candidate)) {
              localThumbPath = candidate;
              break;
            }
          }

          const meta = parseMovieMetadata(fullPath, rootPath);
          results.push({
            id: Buffer.from(fullPath).toString('base64url'),
            title: meta.title,
            year: meta.year,
            quality: meta.quality,
            ext: ext.slice(1).toUpperCase(),
            sizeBytes: stat.size,
            filePath: fullPath,
            subtitlePath,
            localPosterPath,
            localThumbPath,
            posterUrl: null,
            thumbnailUrl: null,
            genre: null,
            overview: null,
            director: null,
            cast: null,
            relPath: meta.relPath
          });
        } catch {
          // Ignore unreadable files
        }
      }
    }
  }
  return results;
}

async function refreshLibrary() {
  const found = [];
  for (const root of SCAN_ROOTS) {
    if (fs.existsSync(root)) {
      scanDirectory(root, root, found);
    }
  }
  found.sort((a, b) => a.title.localeCompare(b.title));

  await Promise.all(
    found.map(async (movie) => {
      const onlineMeta = await fetchMovieMetadata(movie.title, movie.year);
      movie.posterUrl = movie.localPosterPath ? `/poster/${movie.id}` : onlineMeta.posterUrl;
      movie.thumbnailUrl = movie.localThumbPath ? `/thumb/${movie.id}` : movie.posterUrl;
      movie.genre = onlineMeta.genre;
      movie.overview = onlineMeta.overview;
      movie.director = onlineMeta.director;
      movie.cast = onlineMeta.cast;
    })
  );

  movieLibrary = found;
  return movieLibrary;
}

function srtToVtt(srtContent) {
  return 'WEBVTT\n\n' + srtContent
    .replace(/\r+/g, '')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
}

function getLocalIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

function readRequests() {
  try {
    if (fs.existsSync(REQUESTS_FILE)) {
      return JSON.parse(fs.readFileSync(REQUESTS_FILE, 'utf8'));
    }
  } catch {}
  return [];
}

function readUsers() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    }
  } catch {}
  return [];
}

function readSupport() {
  try {
    if (fs.existsSync(SUPPORT_FILE)) {
      return JSON.parse(fs.readFileSync(SUPPORT_FILE, 'utf8'));
    }
  } catch {}
  return [];
}

function callOllamaSupport(message, titles) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      model: 'lukey03/qwen3.5-9b-abliterated-vision',
      stream: false,
      messages: [
        {
          role: 'system',
          content: `You are Embretta Support AI for Embretta Archives, a local WiFi movie website. Available movies: ${titles}. Keep replies concise, friendly, and helpful.`
        },
        { role: 'user', content: message }
      ]
    });
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: 11434,
        path: '/api/chat',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        timeout: 60000
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve(parsed?.message?.content?.trim() || null);
          } catch {
            reject(new Error('Invalid Ollama response'));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Ollama timeout')); });
    req.write(payload);
    req.end();
  });
}

async function generateSupportReply(message) {
  const titles = movieLibrary.map((m) => m.title).join(', ') || 'none yet';
  try {
    const aiReply = await callOllamaSupport(message, titles);
    if (aiReply) return aiReply;
  } catch {
    // Fallback if Ollama is not running
  }

  const q = message.toLowerCase();
  if (q.includes('movie') || q.includes('show') || q.includes('watch') || q.includes('list')) {
    return `Currently showing in Embretta Archives: ${titles}. Click any poster to view its thumbnail, info, or play it!`;
  }
  if (q.includes('request')) {
    return 'You can request any movie on the Requests page or in the Request Movies section. Check 🔔 Notifications on the main page to see when it is uploaded!';
  }
  if (q.includes('subtitle') || q.includes('cc')) {
    return 'Click the "CC: On / Off" button in the video player controls to toggle internal .srt/.vtt subtitles.';
  }
  if (q.includes('sign') || q.includes('login') || q.includes('account')) {
    return 'Click "Sign In" in the top bar to sign in or create a new patron account. Your session stays active until you close the tab.';
  }
  if (q.includes('theme') || q.includes('2010') || q.includes('opera')) {
    return 'Use the "🌙 Dark 2010s" / "🎭 Opera Theme" button in the header to switch between the 1950s Opera House and 2010s Bravia themes.';
  }
  if (q.includes('music') || q.includes('duke') || q.includes('ellington')) {
    return 'Click "♪ Music" in the header to play the Duke Ellington theme while browsing. It pauses automatically during movies!';
  }
  return 'Hello! I am the Embretta Support AI. Ask me about available movies, requesting films, subtitles (CC), themes, or signing in!';
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/movies') {
    const publicList = movieLibrary.map(({ filePath, subtitlePath, localPosterPath, localThumbPath, ...rest }) => ({
      ...rest,
      hasSubtitle: Boolean(subtitlePath)
    }));
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
    res.end(JSON.stringify(publicList));
    return;
  }

  if (url.pathname === '/api/rescan' && req.method === 'POST') {
    const list = await refreshLibrary();
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
    res.end(JSON.stringify({ count: list.length }));
    return;
  }

  if (url.pathname === '/api/signup' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const { name, username, email, password } = JSON.parse(body);
        if (!name || !email || !password) {
          res.writeHead(400, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify({ error: 'Name, email, and password are required' }));
          return;
        }
        const users = readUsers();
        if (users.some((u) => u.email.toLowerCase() === email.trim().toLowerCase())) {
          res.writeHead(409, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify({ error: 'Account with this email already exists' }));
          return;
        }
        if (username && users.some((u) => (u.username || '').toLowerCase() === username.trim().toLowerCase())) {
          res.writeHead(409, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify({ error: 'Username is already taken' }));
          return;
        }
        const user = {
          name: name.trim(),
          username: (username || name).trim(),
          email: email.trim().toLowerCase(),
          passwordHash: hashPassword(password)
        };
        users.push(user);
        fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
        res.writeHead(201, { 'Content-Type': MIME_TYPES['.json'] });
        res.end(JSON.stringify({ name: user.name, username: user.username, email: user.email }));
      } catch {
        res.writeHead(400);
        res.end('Invalid JSON');
      }
    });
    return;
  }

  if (url.pathname === '/api/signin' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const { email, password } = JSON.parse(body);
        const users = readUsers();
        const user = users.find(
          (u) => u.email.toLowerCase() === (email || '').trim().toLowerCase() && u.passwordHash === hashPassword(password || '')
        );
        if (!user) {
          res.writeHead(401, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify({ error: 'Invalid email or password' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
        res.end(JSON.stringify({
          name: user.name,
          email: user.email,
          warningDays: user.warningDays || 0,
          warningUntil: user.warningUntil || null
        }));
      } catch {
        res.writeHead(400);
        res.end('Invalid JSON');
      }
    });
    return;
  }

  if (url.pathname === '/api/support') {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
      res.end(JSON.stringify(readSupport()));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        try {
          const { sender, email, message, theme } = JSON.parse(body);
          const cleanEmail = (email || '').trim().toLowerCase();
          const verifiedUser = readUsers().find((u) => u.email.toLowerCase() === cleanEmail);
          if (!verifiedUser || !message || !message.trim()) {
            res.writeHead(401);
            res.end('Verified login and message required');
            return;
          }
          const userKey = verifiedUser.email.toLowerCase();
          const list = readSupport();
          list.push({
            userKey,
            sender: verifiedUser.name,
            email: userKey,
            message: message.trim(),
            theme: theme || 'opera',
            isHumanAgent: false,
            createdAt: new Date().toISOString()
          });
          list.push({
            userKey,
            sender: 'Embretta Support AI',
            email: email ? email.trim().toLowerCase() : '',
            message: await generateSupportReply(message),
            theme: theme || 'opera',
            isHumanAgent: false,
            createdAt: new Date().toISOString()
          });
          fs.writeFileSync(SUPPORT_FILE, JSON.stringify(list, null, 2));
          res.writeHead(201, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify(list));
        } catch {
          res.writeHead(400);
          res.end('Invalid JSON');
        }
      });
      return;
    }
  }

  if (url.pathname === '/api/support/status' && req.method === 'GET') {
    const email = (url.searchParams.get('email') || '').trim().toLowerCase();
    const list = readSupport();
    const userMsgs = email ? list.filter((m) => m.userKey === email || m.email === email) : [];
    const answered = userMsgs.some((m) => m.isHumanAgent);
    const closed = userMsgs.some((m) => m.caseClosed);
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
    res.end(JSON.stringify({ humanAnswered: answered, caseClosed: closed }));
    return;
  }

  if (url.pathname === '/api/admin/login' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const { email, password } = JSON.parse(body);
        if ((email || '').trim().toLowerCase() === ADMIN_EMAIL && password === ADMIN_PASS) {
          res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify({ ok: true, token: hashPassword(ADMIN_EMAIL + ADMIN_PASS) }));
        } else {
          res.writeHead(401, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify({ error: 'Invalid admin credentials' }));
        }
      } catch {
        res.writeHead(400);
        res.end('Invalid JSON');
      }
    });
    return;
  }

  if (url.pathname === '/api/admin/requests' && req.method === 'GET') {
    const token = req.headers['x-admin-token'];
    if (token !== hashPassword(ADMIN_EMAIL + ADMIN_PASS)) {
      res.writeHead(401, { 'Content-Type': MIME_TYPES['.json'] });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const all = readRequests();
    const grouped = new Map();
    for (const r of all) {
      const key = `${r.title.toLowerCase()}|${r.year || ''}`;
      if (!grouped.has(key)) {
        grouped.set(key, { title: r.title, year: r.year || '', count: 0, requesters: [] });
      }
      const entry = grouped.get(key);
      entry.count += 1;
      if (r.email && !entry.requesters.includes(r.email)) entry.requesters.push(r.email);
    }
    const items = Array.from(grouped.values()).sort((a, b) => b.count - a.count);
    await Promise.all(items.map(async (item) => {
      const meta = await fetchMovieMetadata(item.title, item.year);
      item.posterUrl = meta.posterUrl || null;
    }));
    const users = readUsers().map(({ passwordHash, ...u }) => u);
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
    res.end(JSON.stringify({ requests: items, support: readSupport(), users }));
    return;
  }

  if (url.pathname === '/api/admin/users/warn' && req.method === 'POST') {
    if (req.headers['x-admin-token'] !== hashPassword(ADMIN_EMAIL + ADMIN_PASS)) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { email, days } = JSON.parse(body);
      const users = readUsers();
      const target = users.find((u) => u.email.toLowerCase() === (email || '').toLowerCase());
      if (target) {
        const d = parseInt(days, 10) || 0;
        target.warningDays = d;
        target.warningUntil = d > 0 ? new Date(Date.now() + d * 86400000).toISOString() : null;
      }
      fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (url.pathname === '/api/admin/users/delete' && req.method === 'POST') {
    if (req.headers['x-admin-token'] !== hashPassword(ADMIN_EMAIL + ADMIN_PASS)) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { email } = JSON.parse(body);
      const users = readUsers().filter((u) => u.email.toLowerCase() !== (email || '').toLowerCase());
      fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (url.pathname === '/api/admin/support/reply' && req.method === 'POST') {
    if (req.headers['x-admin-token'] !== hashPassword(ADMIN_EMAIL + ADMIN_PASS)) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { userKey, message } = JSON.parse(body);
      const list = readSupport();
      list.push({
        userKey,
        sender: 'Human Support Agent',
        email: userKey.includes('@') ? userKey : '',
        message: message.trim(),
        theme: 'admin',
        isHumanAgent: true,
        createdAt: new Date().toISOString()
      });
      fs.writeFileSync(SUPPORT_FILE, JSON.stringify(list, null, 2));
      res.writeHead(201, { 'Content-Type': MIME_TYPES['.json'] });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (url.pathname === '/api/admin/support/close' && req.method === 'POST') {
    if (req.headers['x-admin-token'] !== hashPassword(ADMIN_EMAIL + ADMIN_PASS)) {
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { userKey } = JSON.parse(body);
      const list = readSupport().filter((m) => (m.userKey || m.email) !== userKey);
      list.push({
        userKey,
        sender: 'System',
        email: userKey.includes('@') ? userKey : '',
        message: 'Case closed by administrator.',
        theme: 'admin',
        isHumanAgent: false,
        caseClosed: true,
        createdAt: new Date().toISOString()
      });
      fs.writeFileSync(SUPPORT_FILE, JSON.stringify(list, null, 2));
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (url.pathname === '/api/requests') {
    if (req.method === 'GET') {
      const email = (url.searchParams.get('email') || '').trim().toLowerCase();
      const all = readRequests();
      const filtered = email ? all.filter((r) => (r.email || '').toLowerCase() === email) : [];
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
      res.end(JSON.stringify(filtered));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        try {
          const { title, year, note, email, patron } = JSON.parse(body);
          if (!title || !title.trim() || !email) {
            res.writeHead(400);
            res.end('Title and signed-in email required');
            return;
          }
          const list = readRequests();
          list.unshift({
            title: title.trim(),
            year: year ? year.trim() : '',
            note: note ? note.trim() : '',
            email: email.trim().toLowerCase(),
            patron: patron || email,
            createdAt: new Date().toISOString()
          });
          fs.writeFileSync(REQUESTS_FILE, JSON.stringify(list, null, 2));
          res.writeHead(201, { 'Content-Type': MIME_TYPES['.json'] });
          res.end(JSON.stringify(list.filter((r) => r.email === email.trim().toLowerCase())));
        } catch {
          res.writeHead(400);
          res.end('Invalid JSON');
        }
      });
      return;
    }
  }

  if (url.pathname.startsWith('/assets/')) {
    const safeName = path.basename(url.pathname);
    const assetPath = path.join(ASSETS_DIR, safeName);
    if (!fs.existsSync(assetPath)) {
      res.writeHead(404);
      res.end('Asset not found');
      return;
    }
    const ext = path.extname(assetPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(assetPath).pipe(res);
    return;
  }

  if (url.pathname.startsWith('/poster/') || url.pathname.startsWith('/thumb/')) {
    const isThumb = url.pathname.startsWith('/thumb/');
    const id = url.pathname.slice(isThumb ? '/thumb/'.length : '/poster/'.length);
    const movie = movieLibrary.find((m) => m.id === id);
    const targetPath = movie && (isThumb ? movie.localThumbPath : movie.localPosterPath);
    if (!targetPath || !fs.existsSync(targetPath)) {
      res.writeHead(404);
      res.end('Image not found');
      return;
    }
    const ext = path.extname(targetPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'image/jpeg' });
    fs.createReadStream(targetPath).pipe(res);
    return;
  }

  if (url.pathname.startsWith('/stream/')) {
    const id = url.pathname.slice('/stream/'.length);
    const movie = movieLibrary.find((m) => m.id === id);
    if (!movie || !fs.existsSync(movie.filePath)) {
      res.writeHead(404);
      res.end('Movie not found');
      return;
    }

    const stat = fs.statSync(movie.filePath);
    const fileSize = stat.size;
    const ext = path.extname(movie.filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const range = req.headers.range;

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + 10 * 1024 * 1024 - 1, fileSize - 1);

      if (start >= fileSize || end >= fileSize || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
        res.end();
        return;
      }

      const chunkSize = end - start + 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': contentType
      });
      fs.createReadStream(movie.filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Length': fileSize,
        'Accept-Ranges': 'bytes',
        'Content-Type': contentType
      });
      fs.createReadStream(movie.filePath).pipe(res);
    }
    return;
  }

  if (url.pathname.startsWith('/subtitles/')) {
    const id = url.pathname.slice('/subtitles/'.length);
    const movie = movieLibrary.find((m) => m.id === id);
    if (!movie || !movie.subtitlePath || !fs.existsSync(movie.subtitlePath)) {
      res.writeHead(404);
      res.end('Subtitle not found');
      return;
    }

    const raw = fs.readFileSync(movie.subtitlePath, 'utf8');
    const vtt = movie.subtitlePath.toLowerCase().endsWith('.srt') ? srtToVtt(raw) : raw;
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.vtt'] });
    res.end(vtt);
    return;
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
    fs.createReadStream(htmlPath).pipe(res);
    return;
  }

  if (url.pathname === '/support' || url.pathname === '/support.html') {
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
    fs.createReadStream(path.join(__dirname, 'public', 'support.html')).pipe(res);
    return;
  }

  if (url.pathname === '/requests' || url.pathname === '/requests.html') {
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
    fs.createReadStream(path.join(__dirname, 'public', 'requests.html')).pipe(res);
    return;
  }

  if (url.pathname === '/admin' || url.pathname === '/admin.html') {
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
    fs.createReadStream(path.join(__dirname, 'public', 'admin.html')).pipe(res);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

refreshLibrary().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🎭 Opera House Cinema is running! (${movieLibrary.length} movies found on ${DRIVE_ROOT})`);
    console.log(`   Local:   http://localhost:${PORT}`);
    for (const ip of getLocalIPs()) {
      console.log(`   WiFi:    http://${ip}:${PORT}`);
    }
    console.log('\nPress Ctrl+C to stop.\n');
  });
});
