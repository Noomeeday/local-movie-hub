const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 8080;
const SCAN_ROOTS = ['D:\\'];
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v']);
const SUBTITLE_EXTENSIONS = new Set(['.vtt', '.srt']);
const POSTER_NAMES = ['poster.jpg', 'poster.png', 'folder.jpg', 'cover.jpg'];
const CACHE_FILE = path.join(__dirname, 'metadata-cache.json');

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
  '.png': 'image/png'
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

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(metadataCache, null, 2));
  } catch {
    // Ignore cache write errors
  }
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'LocalMovieHub/1.0' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

async function fetchPosterMetadata(title, year) {
  const cacheKey = `${title.toLowerCase()}|${year || ''}`;
  if (metadataCache[cacheKey]) return metadataCache[cacheKey];

  try {
    const query = encodeURIComponent(year ? `${title} ${year}` : title);
    const data = await fetchJson(`https://itunes.apple.com/search?term=${query}&media=movie&limit=1`);
    if (data.results && data.results.length > 0) {
      const item = data.results[0];
      const posterUrl = item.artworkUrl100
        ? item.artworkUrl100.replace('100x100bb', '600x900bb')
        : null;
      const info = {
        posterUrl,
        genre: item.primaryGenreName || null,
        overview: item.longDescription || item.shortDescription || null
      };
      metadataCache[cacheKey] = info;
      saveCache();
      return info;
    }
  } catch {
    // Offline or API error
  }
  return { posterUrl: null, genre: null, overview: null };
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
            posterUrl: null,
            genre: null,
            overview: null,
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
      const onlineMeta = await fetchPosterMetadata(movie.title, movie.year);
      movie.posterUrl = movie.localPosterPath ? `/poster/${movie.id}` : onlineMeta.posterUrl;
      movie.genre = onlineMeta.genre;
      movie.overview = onlineMeta.overview;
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/api/movies') {
    const publicList = movieLibrary.map(({ filePath, subtitlePath, localPosterPath, ...rest }) => ({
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

  if (url.pathname.startsWith('/poster/')) {
    const id = url.pathname.slice('/poster/'.length);
    const movie = movieLibrary.find((m) => m.id === id);
    if (!movie || !movie.localPosterPath || !fs.existsSync(movie.localPosterPath)) {
      res.writeHead(404);
      res.end('Poster not found');
      return;
    }
    const ext = path.extname(movie.localPosterPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'image/jpeg' });
    fs.createReadStream(movie.localPosterPath).pipe(res);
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

  res.writeHead(404);
  res.end('Not found');
});

refreshLibrary().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🎬 Local Movie Hub is running! (${movieLibrary.length} movies found on D:\\)`);
    console.log(`   Local:   http://localhost:${PORT}`);
    for (const ip of getLocalIPs()) {
      console.log(`   WiFi:    http://${ip}:${PORT}`);
    }
    console.log('\nPress Ctrl+C to stop.\n');
  });
});
