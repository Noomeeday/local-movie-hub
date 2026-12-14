const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 8080;
const SCAN_ROOTS = ['D:\\'];
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v']);
const SUBTITLE_EXTENSIONS = new Set(['.vtt', '.srt']);

// Skip known non-movie directories on D:\ to keep scanning fast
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
  '.vtt': 'text/vtt; charset=utf-8'
};

let movieLibrary = [];

function parseMovieMetadata(filePath, rootPath) {
  const relPath = path.relative(rootPath, filePath);
  const fileName = path.basename(filePath, path.extname(filePath));
  const parentDir = path.basename(path.dirname(filePath));
  const rawName = fileName.length > 3 ? fileName : parentDir;

  // Extract year if present
  const yearMatch = rawName.match(/\b(19\d{2}|20\d{2})\b/);
  const year = yearMatch ? yearMatch[1] : null;

  // Extract quality if present
  const qualityMatch = rawName.match(/\b(2160p|4K|1080p|720p|480p)\b/i);
  const quality = qualityMatch ? qualityMatch[1].toUpperCase() : null;

  // Clean title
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
          // Skip tiny sample/junk videos under 5MB
          if (stat.size < 5 * 1024 * 1024) continue;

          // Look for matching subtitle in the same folder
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

function refreshLibrary() {
  const found = [];
  for (const root of SCAN_ROOTS) {
    if (fs.existsSync(root)) {
      scanDirectory(root, root, found);
    }
  }
  found.sort((a, b) => a.title.localeCompare(b.title));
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // API: List movies
  if (url.pathname === '/api/movies') {
    const publicList = movieLibrary.map(({ filePath, subtitlePath, ...rest }) => ({
      ...rest,
      hasSubtitle: Boolean(subtitlePath)
    }));
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
    res.end(JSON.stringify(publicList));
    return;
  }

  // API: Rescan library
  if (url.pathname === '/api/rescan' && req.method === 'POST') {
    const list = refreshLibrary();
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.json'] });
    res.end(JSON.stringify({ count: list.length }));
    return;
  }

  // Stream video with HTTP Range support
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

  // Serve subtitles as WebVTT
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

  // Serve frontend
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const htmlPath = path.join(__dirname, 'public', 'index.html');
    res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
    fs.createReadStream(htmlPath).pipe(res);
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

refreshLibrary();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🎬 Local Movie Hub is running! (${movieLibrary.length} movies found on D:\\)`);
  console.log(`   Local:   http://localhost:${PORT}`);
  for (const ip of getLocalIPs()) {
    console.log(`   WiFi:    http://${ip}:${PORT}`);
  }
  console.log('\nPress Ctrl+C to stop.\n');
});
