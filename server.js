'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SERVER_NAME = 'Zenithie Launcher';
const IMPLEMENTATION_NAME = 'ZenithieLauncher';
const IMPLEMENTATION_VERSION = '1.0.0';
const SESSION_COOKIE = 'zenithie_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const JOIN_TTL_MS = 5 * 60 * 1000;
const MAX_TEXTURE_BYTES = 1024 * 1024;
const MAX_UPLOAD_BODY = 4 * 1024 * 1024;
const MAX_JSON_BODY = 64 * 1024;
const MAX_FORM_BODY = 32 * 1024;
const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const UUID_RE = /^[a-f0-9]{32}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DUMMY_SALT = Buffer.alloc(16, 0x5a);

let DUMMY_HASH = null;

class HttpError extends Error {
  constructor(status, message, options = {}) {
    super(message || 'Error');
    this.status = status;
    this.apiError = options.apiError || null;
    this.apiMessage = options.apiMessage || message || 'Error';
    this.publicMessage = options.publicMessage || message || 'Ошибка запроса.';
  }
}

function apiError(status, error, errorMessage) {
  return new HttpError(status, errorMessage, { apiError: error, apiMessage: errorMessage, publicMessage: errorMessage });
}

function atomicWriteFileSync(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function atomicWriteJsonSync(filePath, value, mode = 0o600) {
  atomicWriteFileSync(filePath, Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8'), mode);
}

function loadOrCreateKeys(keysPath) {
  if (fs.existsSync(keysPath)) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
    } catch {
      throw new Error(`Файл ключей повреждён: ${keysPath}. Восстановите его из резервной копии.`);
    }
    if (!data || typeof data.privateKey !== 'string' || typeof data.publicKey !== 'string' ||
        !data.privateKey.includes('BEGIN PRIVATE KEY') || !data.publicKey.includes('BEGIN PUBLIC KEY')) {
      throw new Error(`Файл ключей имеет неверный формат: ${keysPath}`);
    }
    try {
      return {
        privateKeyPem: data.privateKey,
        publicKeyPem: data.publicKey,
        privateKey: crypto.createPrivateKey(data.privateKey),
        publicKey: crypto.createPublicKey(data.publicKey)
      };
    } catch {
      throw new Error(`Не удалось загрузить RSA-ключи из ${keysPath}`);
    }
  }

  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const payload = {
    algorithm: 'RSA',
    modulusLength: 2048,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    createdAt: Date.now()
  };
  atomicWriteJsonSync(keysPath, payload, 0o600);
  return {
    privateKeyPem: pair.privateKey,
    publicKeyPem: pair.publicKey,
    privateKey: crypto.createPrivateKey(pair.privateKey),
    publicKey: crypto.createPublicKey(pair.publicKey)
  };
}

function normalizeDb(raw) {
  const db = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    version: typeof db.version === 'number' ? db.version : 1,
    users: Array.isArray(db.users) ? db.users : [],
    tokens: Array.isArray(db.tokens) ? db.tokens : [],
    sessions: Array.isArray(db.sessions) ? db.sessions : []
  };
}

function loadOrCreateDb(dbPath) {
  if (!fs.existsSync(dbPath)) {
    const empty = { version: 1, users: [], tokens: [], sessions: [] };
    atomicWriteJsonSync(dbPath, empty, 0o600);
    return empty;
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  } catch {
    throw new Error(`Файл базы данных повреждён: ${dbPath}. Исправьте JSON или восстановите резервную копию.`);
  }
  return normalizeDb(raw);
}

function scryptHash(password, salt) {
  return crypto.scryptSync(String(password), salt, 64, SCRYPT_OPTIONS);
}

function hashNewPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = scryptHash(password, salt);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyPasswordRecord(password, user) {
  if (!user || typeof user.passwordSalt !== 'string' || typeof user.passwordHash !== 'string' || typeof password !== 'string') {
    return false;
  }
  let salt;
  let expected;
  try {
    salt = Buffer.from(user.passwordSalt, 'hex');
    expected = Buffer.from(user.passwordHash, 'hex');
  } catch {
    return false;
  }
  if (salt.length !== 16 || expected.length !== 64) return false;
  let actual;
  try {
    actual = scryptHash(password, salt);
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function dummyScrypt(password) {
  try {
    if (!DUMMY_HASH) DUMMY_HASH = scryptHash('zenithie-dummy-password', DUMMY_SALT);
    crypto.scryptSync(String(password || 'x'), DUMMY_SALT, 64, SCRYPT_OPTIONS);
  } catch {}
}

function readPngInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.readUInt32BE(8) !== 13) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function validateSkinPng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, error: 'Файл не выбран.' };
  if (buffer.length > MAX_TEXTURE_BYTES) return { ok: false, error: 'Файл слишком большой. Максимальный размер — 1 МБ.' };
  const info = readPngInfo(buffer);
  if (!info) return { ok: false, error: 'Файл не является корректным PNG.' };
  if (info.width !== 64 || (info.height !== 64 && info.height !== 32)) {
    return { ok: false, error: 'Скин должен быть PNG размером 64×64 или 64×32 пикселя.' };
  }
  return { ok: true, info };
}

function validateCapePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, error: 'Файл не выбран.' };
  if (buffer.length > MAX_TEXTURE_BYTES) return { ok: false, error: 'Файл слишком большой. Максимальный размер — 1 МБ.' };
  const info = readPngInfo(buffer);
  if (!info) return { ok: false, error: 'Файл не является корректным PNG.' };
  if (info.width !== 64 || info.height !== 32) {
    return { ok: false, error: 'Плащ должен быть PNG размером 64×32 пикселя.' };
  }
  return { ok: true, info };
}

function parseMultipart(buffer, contentType) {
  if (!Buffer.isBuffer(buffer) || typeof contentType !== 'string') return null;
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!match) return null;
  const boundary = (match[1] || match[2] || '').trim();
  if (!boundary || boundary.length > 200) return null;
  const delimiter = Buffer.from(`--${boundary}`, 'utf8');
  const CRLFCRLF = Buffer.from('\r\n\r\n');
  const LFLF = Buffer.from('\n\n');
  const parts = Object.create(null);
  let pos = buffer.indexOf(delimiter);

  while (pos !== -1) {
    let start = pos + delimiter.length;
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break;
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;
    else if (buffer[start] === 0x0a) start += 1;
    else { pos = buffer.indexOf(delimiter, start); continue; }

    let headerEnd = buffer.indexOf(CRLFCRLF, start);
    let separatorLength = 4;
    if (headerEnd === -1) {
      headerEnd = buffer.indexOf(LFLF, start);
      separatorLength = 2;
    }
    if (headerEnd === -1) break;

    const next = buffer.indexOf(delimiter, headerEnd + separatorLength);
    if (next === -1) break;
    let dataEnd = next;
    if (dataEnd >= 2 && buffer[dataEnd - 2] === 0x0d && buffer[dataEnd - 1] === 0x0a) dataEnd -= 2;
    else if (dataEnd >= 1 && buffer[dataEnd - 1] === 0x0a) dataEnd -= 1;

    const headersText = buffer.subarray(start, headerEnd).toString('utf8');
    const data = buffer.subarray(headerEnd + separatorLength, dataEnd);
    const disposition = /content-disposition\s*:\s*([^\r\n]+)/i.exec(headersText);
    const typeMatch = /content-type\s*:\s*([^\r\n]+)/i.exec(headersText);
    if (disposition) {
      const nameMatch = /(?:^|;)\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(disposition[1]);
      const filenameMatch = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(disposition[1]);
      if (nameMatch) {
        const name = nameMatch[1] !== undefined ? nameMatch[1] : nameMatch[2];
        const filename = filenameMatch ? (filenameMatch[1] !== undefined ? filenameMatch[1] : filenameMatch[2]) : null;
        if (!(name in parts)) {
          parts[name] = {
            name,
            filename,
            contentType: typeMatch ? typeMatch[1].trim() : null,
            data,
            value: filename === null ? data.toString('utf8') : undefined
          };
        }
      }
    }
    pos = next;
  }
  return parts;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new HttpError(413, 'Payload Too Large', {
          apiError: 'IllegalArgumentException',
          apiMessage: 'Payload too large.',
          publicMessage: 'Файл слишком большой. Максимальный размер — 1 МБ.'
        }));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

async function readJson(req) {
  const buffer = await readBody(req, MAX_JSON_BODY);
  if (buffer.length === 0) {
    throw apiError(400, 'IllegalArgumentException', 'Request body is empty.');
  }
  let data;
  try {
    data = JSON.parse(buffer.toString('utf8'));
  } catch {
    throw apiError(400, 'IllegalArgumentException', 'Malformed JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw apiError(400, 'IllegalArgumentException', 'Malformed JSON.');
  }
  return data;
}

async function readUrlEncoded(req, limit = MAX_FORM_BODY) {
  const buffer = await readBody(req, limit);
  const params = new URLSearchParams(buffer.toString('utf8'));
  const result = Object.create(null);
  for (const [key, value] of params) result[key] = value;
  return result;
}

async function readMultipart(req) {
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new HttpError(400, 'Bad Request', { publicMessage: 'Не удалось прочитать форму. Обновите страницу и попробуйте снова.' });
  }
  const buffer = await readBody(req, MAX_UPLOAD_BODY);
  const parts = parseMultipart(buffer, contentType);
  if (!parts) {
    throw new HttpError(400, 'Bad Request', { publicMessage: 'Не удалось прочитать форму. Обновите страницу и попробуйте снова.' });
  }
  return parts;
}

function parseCookies(header) {
  const result = Object.create(null);
  if (typeof header !== 'string' || !header) return result;
  for (const piece of header.split(';')) {
    const idx = piece.indexOf('=');
    if (idx === -1) continue;
    const key = piece.slice(0, idx).trim();
    const rawValue = piece.slice(idx + 1).trim();
    if (!key || key in result) continue;
    try { result[key] = decodeURIComponent(rawValue); } catch { result[key] = rawValue; }
  }
  return result;
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(ms) {
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function normalizeUuid(value) {
  const cleaned = String(value || '').replace(/-/g, '').toLowerCase();
  return UUID_RE.test(cleaned) ? cleaned : null;
}

function getOrigin(req) {
  const configured = (process.env.PUBLIC_ORIGIN || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const hostHeader = String(req.headers.host || '');
  const host = /^[A-Za-z0-9.\-:\[\]]+$/.test(hostHeader) ? hostHeader : `localhost:${req.socket.localPort}`;
  const proto = req.socket.encrypted ? 'https' : 'http';
  return `${proto}://${host}`;
}

function getSkinDomains() {
  const raw = (process.env.SKIN_DOMAINS || '').trim();
  if (!raw) return ['localhost', '127.0.0.1'];
  const list = raw.split(',').map((item) => item.trim()).filter(Boolean);
  return list.length ? list : ['localhost', '127.0.0.1'];
}

function securityHeadersHtml(nonceless = true) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  };
}

function securityHeadersBase() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    ...securityHeadersBase(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders
  });
  res.end(body);
}

function sendNoContent(res, extraHeaders = {}) {
  res.writeHead(204, {
    ...securityHeadersBase(),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end();
}

function sendHtml(res, status, html, extraHeaders = {}) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(status, {
    ...securityHeadersHtml(),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    ...securityHeadersBase(),
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function redirect(res, location, extraHeaders = {}, status = 303) {
  res.writeHead(status, {
    ...securityHeadersBase(),
    Location: location,
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end();
}

function sessionCookieHeader(sid) {
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`;
}

function clearSessionCookieHeader() {
  const secure = process.env.COOKIE_SECURE === '1' ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

const API_MESSAGES = {
  invalidCredentials: () => apiError(403, 'ForbiddenOperationException', 'Invalid credentials.'),
  invalidToken: () => apiError(403, 'ForbiddenOperationException', 'Invalid token.'),
  forbidden: () => apiError(403, 'ForbiddenOperationException', 'Forbidden.'),
  badRequest: (message = 'Invalid request.') => apiError(400, 'IllegalArgumentException', message)
};

function createApp(options = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const texturesDir = path.join(dataDir, 'textures');
  const skinsDir = path.join(texturesDir, 'skins');
  const capesDir = path.join(texturesDir, 'capes');
  const dbPath = path.join(dataDir, 'db.json');
  const keysPath = path.join(dataDir, 'keys.json');
  const publicDir = path.join(__dirname, 'public');

  fs.mkdirSync(skinsDir, { recursive: true });
  fs.mkdirSync(capesDir, { recursive: true });

  const keys = loadOrCreateKeys(keysPath);
  const db = loadOrCreateDb(dbPath);
  const joins = new Map();
  let dbDirty = false;

  function saveDb() {
    atomicWriteJsonSync(dbPath, db, 0o600);
    dbDirty = false;
  }

  function pruneSessions() {
    const now = Date.now();
    const before = db.sessions.length;
    db.sessions = db.sessions.filter((session) => session && typeof session.id === 'string' && session.expiresAt > now);
    if (db.sessions.length !== before) dbDirty = true;
  }

  function pruneJoins() {
    const now = Date.now();
    for (const [serverId, entry] of joins) {
      if (!entry || entry.expiresAt <= now) joins.delete(serverId);
    }
  }

  pruneSessions();
  if (dbDirty) saveDb();

  function findUserById(id) {
    const normalized = normalizeUuid(id);
    if (!normalized) return null;
    return db.users.find((user) => user.id === normalized) || null;
  }

  function findUserByUsername(username) {
    if (typeof username !== 'string' || !username) return null;
    const lower = username.toLowerCase();
    return db.users.find((user) => user.usernameLower === lower) || null;
  }

  function findToken(accessToken) {
    if (typeof accessToken !== 'string' || !accessToken) return null;
    return db.tokens.find((token) => token.accessToken === accessToken) || null;
  }

  function findTokenForUser(accessToken, userId) {
    const token = findToken(accessToken);
    if (!token || token.userId !== userId) return null;
    return token;
  }

  function removeToken(accessToken) {
    const before = db.tokens.length;
    db.tokens = db.tokens.filter((token) => token.accessToken !== accessToken);
    return db.tokens.length !== before;
  }

  function removeTokensForUser(userId) {
    const before = db.tokens.length;
    db.tokens = db.tokens.filter((token) => token.userId !== userId);
    return db.tokens.length !== before;
  }

  function removeSessionsForUser(userId) {
    const before = db.sessions.length;
    db.sessions = db.sessions.filter((session) => session.userId !== userId);
    return db.sessions.length !== before;
  }

  function findSession(sid) {
    if (typeof sid !== 'string' || !sid) return null;
    pruneSessions();
    const session = db.sessions.find((item) => item && item.id === sid && item.expiresAt > Date.now());
    if (!session) return null;
    const user = findUserById(session.userId);
    if (!user) return null;
    return { session, user };
  }

  function createWebSession(userId) {
    pruneSessions();
    const session = {
      id: crypto.randomBytes(32).toString('hex'),
      userId,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS
    };
    db.sessions.push(session);
    return session;
  }

  function getWebSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (!sid) return null;
    const found = findSession(sid);
    if (!found) {
      const before = db.sessions.length;
      pruneSessions();
      if (db.sessions.length !== before) saveDb();
      return null;
    }
    return found;
  }

  function issueAccessToken(user, clientToken) {
    const token = {
      accessToken: crypto.randomBytes(32).toString('hex'),
      clientToken,
      userId: user.id,
      createdAt: Date.now()
    };
    db.tokens.push(token);
    return token;
  }

  function profileOf(user) {
    return { id: user.id, name: user.username };
  }

  function userPayload(user) {
    return { id: user.id, username: user.username };
  }

  function profileFiles(userId) {
    return {
      skinPath: path.join(skinsDir, `${userId}.png`),
      capePath: path.join(capesDir, `${userId}.png`)
    };
  }

  function fileExists(filePath) {
    try { return fs.statSync(filePath).isFile(); } catch { return false; }
  }

  function hasSkinFile(userId) {
    return fileExists(profileFiles(userId).skinPath);
  }

  function hasCapeFile(userId) {
    return fileExists(profileFiles(userId).capePath);
  }

  function buildTexturesProperty(user, req) {
    const origin = getOrigin(req);
    const textures = {};
    if (hasSkinFile(user.id)) {
      const model = user.skinModel === 'slim' ? 'slim' : 'classic';
      textures.SKIN = {
        url: `${origin}/textures/skins/${user.id}.png`,
        metadata: { model }
      };
    }
    if (hasCapeFile(user.id)) {
      textures.CAPE = { url: `${origin}/textures/capes/${user.id}.png` };
    }
    const payload = {
      timestamp: Date.now(),
      profileId: user.id,
      profileName: user.username,
      textures
    };
    const value = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    const signature = crypto.sign('sha1', Buffer.from(value, 'utf8'), keys.privateKey).toString('base64');
    return { name: 'textures', value, signature };
  }

  function profileResponse(user, req) {
    return {
      id: user.id,
      name: user.username,
      properties: [buildTexturesProperty(user, req)]
    };
  }

  function verifyUserCredentials(username, password) {
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password || password.length > 256) {
      dummyScrypt(typeof password === 'string' ? password : 'x');
      return null;
    }
    const user = findUserByUsername(username);
    if (!user) {
      dummyScrypt(password);
      return null;
    }
    return verifyPasswordRecord(password, user) ? user : null;
  }

  function bearerToken(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    return match ? match[1] : null;
  }

  async function handleApi(req, res, url, pathname) {
    const method = req.method || 'GET';

    if (pathname === '/api' || pathname === '/api/') {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
      }
      const metadata = {
        meta: {
          serverName: SERVER_NAME,
          implementationName: IMPLEMENTATION_NAME,
          implementationVersion: IMPLEMENTATION_VERSION
        },
        skinDomains: getSkinDomains(),
        signaturePublickey: keys.publicKeyPem
      };
      if (method === 'HEAD') {
        const body = Buffer.from(JSON.stringify(metadata), 'utf8');
        res.writeHead(200, {
          ...securityHeadersBase(),
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end();
      }
      return sendJson(res, 200, metadata);
    }

    if (pathname === '/api/skins') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'GET' });
      const origin = getOrigin(req);
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const sort = url.searchParams.get('sort') === 'name' ? 'name' : 'new';
      const pageSize = Math.min(Math.max(Number.parseInt(url.searchParams.get('perPage') || url.searchParams.get('pageSize') || '24', 10) || 24, 1), 100);
      const all = db.users
        .filter((u) => hasSkinFile(u.id))
        .filter((u) => !q || u.usernameLower.includes(q))
        .sort((a, b) => (sort === 'name' ? a.usernameLower.localeCompare(b.usernameLower) : (b.skinUpdatedAt || 0) - (a.skinUpdatedAt || 0)));
      const total = all.length;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      let page = Number.parseInt(url.searchParams.get('page') || '1', 10);
      if (!Number.isFinite(page) || page < 1) page = 1;
      if (page > pages) page = pages;
      const skins = all.slice((page - 1) * pageSize, page * pageSize).map((u) => ({
        id: u.id,
        name: u.username,
        model: u.skinModel === 'slim' ? 'slim' : 'classic',
        updatedAt: u.skinUpdatedAt || null,
        skinUrl: `${origin}/textures/skins/${u.id}.png`,
        capeUrl: hasCapeFile(u.id) ? `${origin}/textures/capes/${u.id}.png` : null
      }));
      return sendJson(res, 200, { page, perPage: pageSize, pages, total, query: q, sort, skins });
    }

    if (pathname === '/api/authserver/authenticate') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'POST' });
      const body = await readJson(req);
      const user = verifyUserCredentials(body.username, body.password);
      if (!user) throw API_MESSAGES.invalidCredentials();
      let clientToken;
      if (body.clientToken === undefined || body.clientToken === null || body.clientToken === '') {
        clientToken = crypto.randomBytes(16).toString('hex');
      } else if (typeof body.clientToken === 'string' && body.clientToken.length <= 256) {
        clientToken = body.clientToken;
      } else {
        throw API_MESSAGES.badRequest('Invalid clientToken.');
      }
      const token = issueAccessToken(user, clientToken);
      saveDb();
      const profile = profileOf(user);
      return sendJson(res, 200, {
        accessToken: token.accessToken,
        clientToken: token.clientToken,
        availableProfiles: [profile],
        selectedProfile: profile,
        user: userPayload(user)
      });
    }

    if (pathname === '/api/authserver/refresh') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'POST' });
      const body = await readJson(req);
      const token = findToken(body.accessToken);
      if (!token) throw API_MESSAGES.invalidToken();
      if (body.clientToken !== undefined && body.clientToken !== null && body.clientToken !== '' && body.clientToken !== token.clientToken) {
        throw API_MESSAGES.invalidToken();
      }
      const user = findUserById(token.userId);
      if (!user) {
        removeToken(token.accessToken);
        saveDb();
        throw API_MESSAGES.invalidToken();
      }
      removeToken(token.accessToken);
      const newToken = issueAccessToken(user, token.clientToken);
      saveDb();
      return sendJson(res, 200, {
        accessToken: newToken.accessToken,
        clientToken: newToken.clientToken,
        selectedProfile: profileOf(user),
        user: userPayload(user)
      });
    }

    if (pathname === '/api/authserver/validate') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'POST' });
      const body = await readJson(req);
      const token = findToken(body.accessToken);
      if (!token) throw API_MESSAGES.invalidToken();
      if (body.clientToken !== undefined && body.clientToken !== null && body.clientToken !== '' && body.clientToken !== token.clientToken) {
        throw API_MESSAGES.invalidToken();
      }
      if (!findUserById(token.userId)) throw API_MESSAGES.invalidToken();
      return sendNoContent(res);
    }

    if (pathname === '/api/authserver/invalidate') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'POST' });
      const body = await readJson(req);
      if (typeof body.accessToken !== 'string' || !body.accessToken) throw API_MESSAGES.invalidToken();
      const token = findToken(body.accessToken);
      if (token) {
        if (body.clientToken !== undefined && body.clientToken !== null && body.clientToken !== '' && body.clientToken !== token.clientToken) {
          throw API_MESSAGES.invalidToken();
        }
        removeToken(token.accessToken);
        saveDb();
      }
      return sendNoContent(res);
    }

    if (pathname === '/api/authserver/signout') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'POST' });
      const body = await readJson(req);
      const user = verifyUserCredentials(body.username, body.password);
      if (!user) throw API_MESSAGES.invalidCredentials();
      removeTokensForUser(user.id);
      saveDb();
      return sendNoContent(res);
    }

    if (pathname === '/api/sessionserver/session/minecraft/join') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'POST' });
      const body = await readJson(req);
      if (typeof body.serverId !== 'string' || !body.serverId || body.serverId.length > 256) throw API_MESSAGES.invalidToken();
      if (typeof body.selectedProfile !== 'string') throw API_MESSAGES.invalidToken();
      const profileId = normalizeUuid(body.selectedProfile);
      const token = findToken(body.accessToken);
      if (!token || !profileId || token.userId !== profileId) throw API_MESSAGES.invalidToken();
      const user = findUserById(profileId);
      if (!user) throw API_MESSAGES.invalidToken();
      pruneJoins();
      joins.set(body.serverId, { userId: user.id, expiresAt: Date.now() + JOIN_TTL_MS });
      return sendNoContent(res);
    }

    if (pathname === '/api/sessionserver/session/minecraft/hasJoined') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'GET' });
      const username = url.searchParams.get('username') || '';
      const serverId = url.searchParams.get('serverId') || '';
      if (!username || !serverId) return sendNoContent(res);
      pruneJoins();
      const entry = joins.get(serverId);
      if (!entry || entry.expiresAt <= Date.now()) return sendNoContent(res);
      const user = findUserById(entry.userId);
      if (!user || user.usernameLower !== username.toLowerCase()) return sendNoContent(res);
      return sendJson(res, 200, profileResponse(user, req));
    }

    const skinRoute = /^\/api\/sessionserver\/session\/minecraft\/profile\/([^/]+)\/skin$/.exec(pathname);
    if (skinRoute) {
      if (method !== 'PUT') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'PUT' });
      let rawUuid;
      try { rawUuid = decodeURIComponent(skinRoute[1]); } catch { rawUuid = skinRoute[1]; }
      const uuid = normalizeUuid(rawUuid);
      if (!uuid) throw API_MESSAGES.badRequest('Invalid profile UUID.');
      const tokenValue = bearerToken(req);
      const token = findTokenForUser(tokenValue, uuid);
      const user = findUserById(uuid);
      if (!token || !user) throw API_MESSAGES.invalidToken();

      const parts = await readMultipart(req);
      const filePart = parts.file;
      if (!filePart || !Buffer.isBuffer(filePart.data) || filePart.data.length === 0) {
        throw API_MESSAGES.badRequest('Skin file is required.');
      }
      if (filePart.data.length > MAX_TEXTURE_BYTES) throw API_MESSAGES.badRequest('Skin file is too large.');
      const skinCheck = validateSkinPng(filePart.data);
      if (!skinCheck.ok) throw API_MESSAGES.badRequest('Invalid skin PNG. Expected 64x64 or 64x32 PNG.');
      const modelRaw = parts.model && typeof parts.model.value === 'string' ? parts.model.value.trim().toLowerCase() : 'classic';
      const model = modelRaw === '' ? 'classic' : modelRaw;
      if (model !== 'classic' && model !== 'slim') throw API_MESSAGES.badRequest('Invalid skin model. Expected classic or slim.');

      let capePart = null;
      if (parts.cape && Buffer.isBuffer(parts.cape.data) && parts.cape.data.length > 0) {
        if (parts.cape.data.length > MAX_TEXTURE_BYTES) throw API_MESSAGES.badRequest('Cape file is too large.');
        const capeCheck = validateCapePng(parts.cape.data);
        if (!capeCheck.ok) throw API_MESSAGES.badRequest('Invalid cape PNG. Expected 64x32 PNG.');
        capePart = parts.cape;
      }

      const files = profileFiles(uuid);
      atomicWriteFileSync(files.skinPath, filePart.data, 0o644);
      if (capePart) atomicWriteFileSync(files.capePath, capePart.data, 0o644);
      const now = Date.now();
      user.skinModel = model;
      user.skinUpdatedAt = now;
      if (capePart) user.capeUpdatedAt = now;
      saveDb();
      return sendNoContent(res);
    }

    const profileRoute = /^\/api\/sessionserver\/session\/minecraft\/profile\/([^/]+)$/.exec(pathname);
    if (profileRoute) {
      if (method !== 'GET') return sendJson(res, 405, { error: 'MethodNotAllowed', errorMessage: 'Method not allowed.' }, { Allow: 'GET' });
      let rawUuid;
      try { rawUuid = decodeURIComponent(profileRoute[1]); } catch { rawUuid = profileRoute[1]; }
      const uuid = normalizeUuid(rawUuid);
      const user = uuid ? findUserById(uuid) : null;
      if (!user) return sendNoContent(res);
      return sendJson(res, 200, profileResponse(user, req));
    }

    return sendJson(res, 404, { error: 'NotFound', errorMessage: 'Not found.' });
  }

  function renderLayout({ title, user, active = '', content, origin }) {
    const navLink = (id, href, label) =>
      `<a class="nav-link${active === id ? ' is-active' : ''}" href="${href}">${label}</a>`;
    const nav = `${navLink('home', '/', 'Главная')}
      ${navLink('skins', '/skins', 'Скины')}
      ${navLink('downloads', '/downloads', 'Загрузки')}
      ${navLink('servers', '/servers', 'Для серверов')}
      ${navLink('faq', '/faq', 'FAQ')}`;
    const account = user
      ? `<a class="nav-link nav-user${active === 'profile' ? ' is-active' : ''}" href="/profile">${escapeHtml(user.username)}</a>
         <form class="nav-form" method="post" action="/logout"><button class="btn btn-ghost btn-small nav-button" type="submit">Выйти</button></form>`
      : `${navLink('login', '/login', 'Войти')}
         <a class="btn btn-primary btn-small" href="/register">Регистрация</a>`;
    return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — Zenithie Launcher</title>
  <meta name="description" content="Zenithie Launcher — система скинов и авторизация Minecraft: аккаунты, скины, плащи, Yggdrasil-совместимый API и authlib-injector.">
  <link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/assets/style.css">
  <script src="/assets/app.js" defer></script>
</head>
<body>
  <header class="site-header">
    <div class="container header-inner">
      <a class="brand" href="/" aria-label="Zenithie Launcher — на главную">
        <span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32" width="32" height="32" role="img" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#e6e9ed" stroke="#9aa1ab" stroke-width="1.5"></circle><path d="M10.5 9.5h11v3.5l-6 6h6V22.5h-11V19l6-6h-6z" fill="#4d5560"></path></svg></span>
        <span class="brand-text">Zenithie Launcher</span>
      </a>
      <nav class="nav" aria-label="Основная навигация">${nav}</nav>
      <div class="header-account">${account}</div>
    </div>
  </header>
  <main class="site-main">
${content}
  </main>
  <footer class="site-footer">
    <div class="container footer-grid">
      <div class="footer-brand">
        <a class="brand brand-footer" href="/"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 32" width="28" height="28" role="img" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#e6e9ed" stroke="#9aa1ab" stroke-width="1.5"></circle><path d="M10.5 9.5h11v3.5l-6 6h6V22.5h-11V19l6-6h-6z" fill="#4d5560"></path></svg></span><span class="brand-text">Zenithie Launcher</span></a>
        <p>Система скинов и авторизация Minecraft для игроков, лаунчеров и серверов. Аккаунты, скины, плащи и Yggdrasil-совместимый API.</p>
      </div>
      <div class="footer-col">
        <h3>О сайте</h3>
        <a href="/">Главная</a>
        <a href="/skins">Скины</a>
        <a href="/downloads">Загрузки</a>
        <a href="/faq">FAQ</a>
      </div>
      <div class="footer-col">
        <h3>Ресурсы</h3>
        <a href="/servers">Для серверов</a>
        <a href="/api">API</a>
        <a href="/register">Регистрация</a>
        <a href="/login">Вход</a>
      </div>
    </div>
    <div class="container footer-bottom">
      <p>© 2026 Zenithie Launcher · Альтернативные сервисы Minecraft</p>
    </div>
  </footer>
</body>
</html>`;
  }

  function renderLanding(req, user) {
    const origin = getOrigin(req);
    const apiRoot = `${origin}/api`;
    const primary = user
      ? `<a class="btn btn-primary" href="/profile">Открыть профиль</a>
         <a class="btn btn-ghost" href="/downloads">Подключить лаунчер</a>`
      : `<a class="btn btn-primary" href="/register">Создать аккаунт</a>
         <a class="btn btn-ghost" href="/downloads">Подключить лаунчер</a>`;
    const content = `
    <section class="hero">
      <div class="container hero-grid">
        <div class="hero-copy">
          <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>Альтернативные сервисы Minecraft</p>
          <h1>Система скинов и авторизация <span class="gradient-text">для игроков и разработчиков</span></h1>
          <p class="lead">Zenithie Launcher — это аккаунт, скин и плащ для Minecraft в одном месте. Выберите свой ник, загрузите скин и играйте с ним в одиночной игре, с друзьями и на серверах.</p>
          <div class="hero-actions">${primary}</div>
          <ul class="hero-points" aria-label="Возможности сервиса">
            <li>Любые версии Minecraft</li>
            <li>Скины 64×64 и 64×32</li>
            <li>Модели classic и slim</li>
            <li>Бесплатно и без ограничений</li>
          </ul>
        </div>
        <aside class="api-card" aria-label="Параметры подключения">
          <div class="api-card-top">
            <span class="window-dots" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="api-card-title">Подключение лаунчера</span>
          </div>
          <div class="api-card-body">
            <p class="field-caption">API-root</p>
            <div class="code-row">
              <code id="api-root">${escapeHtml(apiRoot)}</code>
              <button class="copy-btn" type="button" data-copy-target="api-root">Скопировать</button>
            </div>
            <dl class="api-facts">
              <div><dt>Протокол</dt><dd>Yggdrasil / authlib-injector</dd></div>
              <div><dt>Аутентификация</dt><dd>логин и пароль</dd></div>
              <div><dt>Текстуры</dt><dd>скин + плащ, RSA-SHA1</dd></div>
              <div><dt>Статус</dt><dd><span class="status-ok"><i aria-hidden="true"></i>сервер запущен</span></dd></div>
            </dl>
            <a class="api-link" href="/downloads">Как подключить <span aria-hidden="true">→</span></a>
          </div>
        </aside>
      </div>
    </section>

    <section class="section" id="features">
      <div class="container">
        <div class="section-head">
          <p class="eyebrow">Для кого это</p>
          <h2>Один аккаунт — для игры, друзей и серверов</h2>
          <p>Zenithie Launcher работает как с официальными, так и с неофициальными скинами, а все нужные данные отдаёт через открытый API.</p>
        </div>
        <div class="feature-grid">
          <article class="feature-card">
            <span class="feature-icon icon-skin" aria-hidden="true"></span>
            <h3>Для одиночной игры</h3>
            <p>Самый простой способ получить скин: зарегистрируйтесь, загрузите PNG-файл и выберите ник. Больше не нужно искать папки и заменять char.png.</p>
          </article>
          <article class="feature-card">
            <span class="feature-icon icon-key" aria-hidden="true"></span>
            <h3>Для игры с друзьями</h3>
            <p>Zenithie Launcher одинаково хорошо работает с официальными и неофициальными скинами. Играйте с друзьями на любой версии Minecraft.</p>
          </article>
          <article class="feature-card">
            <span class="feature-icon icon-shield" aria-hidden="true"></span>
            <h3>Для владельцев серверов</h3>
            <p>Готовая авторизация и система скинов для вашего сервера: Yggdrasil-совместимый API, join и hasJoined, подписанные текстуры.</p>
          </article>
        </div>
      </div>
    </section>

    <section class="section section-soft" id="why">
      <div class="container">
        <div class="section-head">
          <p class="eyebrow">Почему Zenithie Launcher</p>
          <h2>Почему стоит использовать систему скинов Zenithie Launcher</h2>
          <p>Zenithie Launcher — удобная альтернатива официальным сервисам с понятным интерфейсом и открытым API.</p>
        </div>
        <div class="feature-grid feature-grid-wide">
          <article class="feature-card">
            <h3>Поддержка разных версий</h3>
            <p>Скины и плащи работают через authlib-injector на современных версиях Minecraft; API совместим с Yggdrasil.</p>
          </article>
          <article class="feature-card">
            <h3>Каталог скинов</h3>
            <p>На сайте есть <a href="/skins">каталог скинов</a>: ищите работы других игроков по нику и модели скина.</p>
          </article>
          <article class="feature-card">
            <h3>Открытость и API</h3>
            <p>Полная документация доступна прямо с сервера — откройте <a href="/api">метаданные API</a> и используйте сервис в своих проектах.</p>
          </article>
          <article class="feature-card">
            <h3>Бесплатно</h3>
            <p>Регистрация, скины, плащи и API бесплатны и не требуют покупки Minecraft-аккаунта у Microsoft.</p>
          </article>
        </div>
      </div>
    </section>

    <section class="section" id="launcher">
      <div class="container">
        <div class="launcher-panel">
          <div class="section-head align-left">
            <p class="eyebrow">Для Zenithie Launcher</p>
            <h2>Подключение за три шага</h2>
            <p>API-root связывает лаунчер с вашим аккаунтом. После входа authlib-injector подставит скин и плащ в игру.</p>
          </div>
          <ol class="steps">
            <li>
              <span class="step-num">1</span>
              <div><h3>Зарегистрируйтесь</h3><p>Создайте аккаунт на сайте и загрузите скин в <a href="/profile">профиле</a>.</p></div>
            </li>
            <li>
              <span class="step-num">2</span>
              <div><h3>Укажите API-root</h3><p>В настройках authlib-injector или лаунчера используйте <code>${escapeHtml(apiRoot)}</code>.</p></div>
            </li>
            <li>
              <span class="step-num">3</span>
              <div><h3>Войдите в игру</h3><p>Введите логин и пароль от аккаунта Zenithie Launcher. Скин появится в игре автоматически.</p></div>
            </li>
          </ol>
          <div class="launcher-actions">
            <a class="btn btn-primary" href="${user ? '/profile' : '/register'}">${user ? 'Перейти в профиль' : 'Начать с регистрации'}</a>
            <a class="btn btn-ghost" href="/downloads">Загрузки</a>
            <a class="btn btn-ghost" href="/servers">Для серверов</a>
          </div>
        </div>
      </div>
    </section>

    <section class="cta-band">
      <div class="container cta-inner">
        <div>
          <h2>Готовы начать?</h2>
          <p>Создайте аккаунт Zenithie Launcher и загрузите свой первый скин прямо сейчас.</p>
        </div>
        <a class="btn btn-primary" href="${user ? '/profile' : '/register'}">${user ? 'Открыть профиль' : 'Создать аккаунт'}</a>
      </div>
    </section>`;
    return renderLayout({ title: 'Главная', user, active: 'home', content, origin });
  }

  function renderSkinsPage(req, user, url) {
    const origin = getOrigin(req);
    const q = (url.searchParams.get('q') || '').trim();
    const sort = url.searchParams.get('sort') === 'name' ? 'name' : 'new';
    const pageSize = 24;
    const qLower = q.toLowerCase();
    const all = db.users
      .filter((u) => hasSkinFile(u.id))
      .filter((u) => !qLower || u.usernameLower.includes(qLower))
      .sort((a, b) => (sort === 'name'
        ? a.usernameLower.localeCompare(b.usernameLower)
        : (b.skinUpdatedAt || 0) - (a.skinUpdatedAt || 0)));
    const total = all.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    let page = Number.parseInt(url.searchParams.get('page') || '1', 10);
    if (!Number.isFinite(page) || page < 1) page = 1;
    if (page > pages) page = pages;
    const items = all.slice((page - 1) * pageSize, page * pageSize);

    const pageHref = (p) => {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (sort === 'name') params.set('sort', 'name');
      if (p > 1) params.set('page', String(p));
      const qs = params.toString();
      return qs ? `/skins?${qs}` : '/skins';
    };

    const cards = items.map((u) => {
      const skinUrl = `${origin}/textures/skins/${u.id}.png?v=${encodeURIComponent(u.skinUpdatedAt || 0)}`;
      const slim = u.skinModel === 'slim';
      return `<article class="skin-card">
        <div class="skin-card-stage"><canvas class="skin-face" width="96" height="96" data-face-url="${escapeHtml(skinUrl)}" aria-label="Скин игрока ${escapeHtml(u.username)}"></canvas></div>
        <div class="skin-card-meta">
          <a class="skin-card-name" href="/skins?q=${encodeURIComponent(u.username)}">${escapeHtml(u.username)}</a>
          <span class="chip chip-soft">${slim ? 'Slim' : 'Classic'}</span>
          <span class="skin-card-date">${escapeHtml(formatDate(u.skinUpdatedAt))}</span>
        </div>
      </article>`;
    }).join('');

    const pagination = pages > 1
      ? `<nav class="pagination" aria-label="Страницы каталога">
          ${page > 1 ? `<a class="page-link" href="${pageHref(page - 1)}">← Назад</a>` : '<span class="page-link is-disabled">← Назад</span>'}
          <span class="page-info">Страница ${page} из ${pages}</span>
          ${page < pages ? `<a class="page-link" href="${pageHref(page + 1)}">Вперёд →</a>` : '<span class="page-link is-disabled">Вперёд →</span>'}
        </nav>`
      : '';

    const content = `
    <section class="section skins-section">
      <div class="container">
        <div class="page-head">
          <div>
            <p class="eyebrow">Каталог скинов</p>
            <h1>Скины игроков Zenithie Launcher</h1>
            <p class="page-lead">Публичный каталог загруженных скинов. Найдите игрока по нику и посмотрите его скин.</p>
          </div>
          <div class="page-head-badge"><span class="chip">${total} ${total === 1 ? 'скин' : 'скинов'}</span></div>
        </div>
        <form class="skins-toolbar" method="get" action="/skins">
          <input type="search" name="q" value="${escapeHtml(q)}" placeholder="Поиск по нику игрока" aria-label="Поиск по нику игрока" maxlength="16">
          <select name="sort" aria-label="Сортировка">
            <option value="new"${sort === 'new' ? ' selected' : ''}>Сначала новые</option>
            <option value="name"${sort === 'name' ? ' selected' : ''}>По имени</option>
          </select>
          <button class="btn btn-primary" type="submit">Найти</button>
          ${q ? `<a class="btn btn-ghost" href="/skins">Сбросить</a>` : ''}
        </form>
        ${items.length
          ? `<div class="skins-grid">${cards}</div>${pagination}`
          : `<div class="empty-state"><p>Пока нет скинов, подходящих под запрос. ${user ? 'Загрузите свой в <a href="/profile">профиле</a>.' : '<a href="/register">Зарегистрируйтесь</a> и загрузите первый скин.'}</p></div>`}
      </div>
    </section>`;
    return renderLayout({ title: 'Скины', user, active: 'skins', content, origin });
  }

  function renderDownloadsPage(req, user) {
    const origin = getOrigin(req);
    const apiRoot = `${origin}/api`;
    const content = `
    <section class="section">
      <div class="container">
        <div class="page-head">
          <div>
            <p class="eyebrow">Загрузки</p>
            <h1>Скины в Minecraft через authlib-injector</h1>
            <p class="page-lead">Чтобы скин и плащ появились в игре, лаунчер запускает Minecraft с authlib-injector и указывает на API-root Zenithie Launcher.</p>
          </div>
        </div>
        <div class="download-grid">
          <article class="panel download-card">
            <div class="panel-head"><h2>authlib-injector</h2><span class="chip chip-soft">Java-агент</span></div>
            <p class="panel-text">authlib-injector — открытый проект, который подменяет Yggdrasil-запросы игры на выбранный сервер авторизации и текстур. Скачайте последний релиз с GitHub.</p>
            <div class="form-actions">
              <a class="btn btn-primary" href="https://github.com/yushijinhun/authlib-injector/releases" target="_blank" rel="noopener noreferrer">Скачать authlib-injector</a>
            </div>
            <p class="field-hint">В поставке Zenithie Launcher файл <code>authlib-injector.jar</code> уже лежит в папке <code>jars</code> и подключается автоматически.</p>
          </article>
          <article class="panel download-card">
            <div class="panel-head"><h2>Zenithie Launcher</h2><span class="chip chip-soft">Лаунчер</span></div>
            <p class="panel-text">В лаунчере откройте страницу аккаунтов, нажмите «Add Zenithie Launcher» и укажите API-root, логин и пароль от аккаунта на этом сайте.</p>
            <p class="field-caption">API-root</p>
            <div class="code-row">
              <code id="dl-api-root">${escapeHtml(apiRoot)}</code>
              <button class="copy-btn" type="button" data-copy-target="dl-api-root">Скопировать</button>
            </div>
          </article>
        </div>
        <div class="panel steps-panel">
          <h2>Ручной запуск (любой другой лаунчер)</h2>
          <ol class="steps steps-vertical">
            <li><span class="step-num">1</span><div><h3>Добавьте агент</h3><p>В JVM-аргументах укажите <code>-javaagent:authlib-injector.jar=${escapeHtml(apiRoot)}</code>.</p></div></li>
            <li><span class="step-num">2</span><div><h3>Войдите в игру</h3><p>Введите логин и пароль от аккаунта Zenithie Launcher — токен будет проверен на нашем сервере.</p></div></li>
            <li><span class="step-num">3</span><div><h3>Готово</h3><p>Игра запросит профиль и текстуры у Zenithie Launcher, и скин с плащом появятся на персонаже.</p></div></li>
          </ol>
        </div>
      </div>
    </section>`;
    return renderLayout({ title: 'Загрузки', user, active: 'downloads', content, origin });
  }

  function renderServersPage(req, user) {
    const origin = getOrigin(req);
    const apiRoot = `${origin}/api`;
    const endpoints = [
      ['POST', '/authserver/authenticate', 'Вход по логину и паролю, выдача accessToken и профиля'],
      ['POST', '/authserver/refresh', 'Обновление accessToken'],
      ['POST', '/authserver/validate', 'Проверка токена'],
      ['POST', '/authserver/invalidate', 'Отзыв токена'],
      ['POST', '/authserver/signout', 'Выход из всех сессий пользователя'],
      ['POST', '/sessionserver/session/minecraft/join', 'Заход игрока на сервер (serverId)'],
      ['GET', '/sessionserver/session/minecraft/hasJoined', 'Проверка игрока сервером'],
      ['GET', '/sessionserver/session/minecraft/profile/{uuid}', 'Профиль с подписанными текстурами'],
      ['PUT', '/sessionserver/session/minecraft/profile/{uuid}/skin', 'Загрузка скина по Bearer-токену']
    ];
    const rows = endpoints.map(([m, p, d]) => `<tr><td><code class="method method-${m.toLowerCase()}">${m}</code></td><td><code>/api${p}</code></td><td>${d}</td></tr>`).join('');
    const content = `
    <section class="section">
      <div class="container">
        <div class="page-head">
          <div>
            <p class="eyebrow">Для серверов</p>
            <h1>Авторизация и скины для вашего сервера</h1>
            <p class="page-lead">Zenithie Launcher даёт серверу готовую авторизацию игроков и систему скинов: без собственного AuthMe и лишних плагинов.</p>
          </div>
        </div>
        <div class="feature-grid">
          <article class="feature-card">
            <span class="feature-icon icon-shield" aria-hidden="true"></span>
            <h3>Авторизация игроков</h3>
            <p>Игроки заходят на сервер под своими аккаунтами Zenithie Launcher. Сервер проверяет вход через join/hasJoined.</p>
          </article>
          <article class="feature-card">
            <span class="feature-icon icon-skin" aria-hidden="true"></span>
            <h3>Скины и плащи</h3>
            <p>Текстуры отдаются с RSA-подписью, а список доменов для skinDomains указан в метаданных API.</p>
          </article>
          <article class="feature-card">
            <span class="feature-icon icon-key" aria-hidden="true"></span>
            <h3>Yggdrasil-совместимость</h3>
            <p>Стандартные запросы authserver и sessionserver — подключите сервер так же, как к любому Yggdrasil-сервису.</p>
          </article>
        </div>
        <div class="panel api-root-panel">
          <p class="field-caption">API-root сервера</p>
          <div class="code-row">
            <code id="srv-api-root">${escapeHtml(apiRoot)}</code>
            <button class="copy-btn" type="button" data-copy-target="srv-api-root">Скопировать</button>
          </div>
        </div>
        <div class="panel endpoints-panel">
          <h2>Эндпоинты</h2>
          <div class="table-wrap">
            <table class="endpoints-table">
              <thead><tr><th>Метод</th><th>Путь</th><th>Назначение</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
        </div>
      </div>
    </section>`;
    return renderLayout({ title: 'Для серверов', user, active: 'servers', content, origin });
  }

  function renderFaqPage(user) {
    const items = [
      ['Что такое Zenithie Launcher?', 'Zenithie Launcher — альтернативный сервис Minecraft: аккаунты, скины, плащи и Yggdrasil-совместимый API для авторизации в игре.'],
      ['Сколько стоит сервис?', 'Регистрация, скины, плащи и API полностью бесплатны.'],
      ['Как зарегистрироваться?', 'Нажмите «Регистрация», укажите имя пользователя (3–16 латинских букв, цифр или подчёркиваний), пароль от 6 символов и повторите пароль.'],
      ['Как загрузить скин?', 'Откройте профиль после входа: выберите PNG-файл 64×64 или 64×32 пикселя, укажите модель classic или slim и нажмите «Загрузить скин».'],
      ['Почему скин не виден в игре?', 'Убедитесь, что лаунчер передаёт authlib-injector с API-root этого сайта и что вы вошли в игру под аккаунтом Zenithie Launcher.'],
      ['Какие версии Minecraft поддерживаются?', 'Любые версии, совместимые с authlib-injector; старые версии можно подключить через legacy-режим лаунчера.'],
      ['Можно ли менять скин и плащ?', 'Да, в профиле можно загрузить новый файл или удалить скин. Изменения сразу отображаются в API.'],
      ['Можно ли использовать Zenithie Launcher на своём сервере?', 'Да, откройте страницу «Для серверов»: API-root и список эндпоинтов помогут подключить авторизацию и скины.']
    ];
    const list = items.map(([q, a]) => `<details class="faq-item"><summary>${escapeHtml(q)}</summary><div class="faq-body"><p>${escapeHtml(a)}</p></div></details>`).join('');
    const content = `
    <section class="section">
      <div class="container">
        <div class="page-head">
          <div>
            <p class="eyebrow">FAQ</p>
            <h1>Частые вопросы</h1>
            <p class="page-lead">Ответы на популярные вопросы о регистрации, скинах и подключении к игре.</p>
          </div>
        </div>
        <div class="faq-list">${list}</div>
      </div>
    </section>`;
    return renderLayout({ title: 'FAQ', user, active: 'faq', content, origin: '' });
  }

  function renderAlert(kind, message) {
    if (!message) return '';
    return `<div class="alert alert-${kind}" role="${kind === 'error' ? 'alert' : 'status'}">${escapeHtml(message)}</div>`;
  }

  function renderAuthPage({ mode, user, error = '', username = '' }) {
    const isRegister = mode === 'register';
    const title = isRegister ? 'Регистрация' : 'Вход в аккаунт';
    const content = `
    <section class="auth-section">
      <div class="container auth-container">
        <div class="auth-card">
          <p class="eyebrow">${isRegister ? 'Новый аккаунт Zenithie Launcher' : 'Личный кабинет Zenithie Launcher'}</p>
          <h1>${isRegister ? 'Создайте аккаунт' : 'Войдите в аккаунт'}</h1>
          <p class="auth-lead">${isRegister ? 'Один аккаунт — для сайта, лаунчера и игры. После регистрации вы сразу попадёте в профиль.' : 'Используйте имя пользователя и пароль, указанные при регистрации. Регистр букв в имени не важен.'}</p>
          ${renderAlert('error', error)}
          <form class="form" method="post" action="${isRegister ? '/register' : '/login'}" novalidate>
            <div class="form-field">
              <label for="username">Имя пользователя</label>
              <input id="username" name="username" type="text" value="${escapeHtml(username)}" autocomplete="username" minlength="3" maxlength="16" pattern="[A-Za-z0-9_]{3,16}" placeholder="Steve_2026" required>
              ${isRegister ? '<p class="field-hint">От 3 до 16 символов: латинские буквы, цифры и подчёркивание.</p>' : ''}
            </div>
            <div class="form-field">
              <label for="password">Пароль</label>
              <input id="password" name="password" type="password" autocomplete="${isRegister ? 'new-password' : 'current-password'}" minlength="6" maxlength="256" placeholder="Не менее 6 символов" required>
            </div>
            ${isRegister ? `<div class="form-field">
              <label for="password2">Повторите пароль</label>
              <input id="password2" name="password2" type="password" autocomplete="new-password" minlength="6" maxlength="256" placeholder="Ещё раз" required>
            </div>` : ''}
            <button class="btn btn-primary btn-block" type="submit">${isRegister ? 'Зарегистрироваться и войти' : 'Войти'}</button>
          </form>
          <p class="auth-switch">${isRegister ? 'Уже есть аккаунт? <a href="/login">Войти</a>' : 'Ещё нет аккаунта? <a href="/register">Зарегистрироваться</a>'}</p>
        </div>
        <aside class="auth-aside">
          <h2>Как это работает</h2>
          <ol class="mini-steps">
            <li><span>1</span><p>Создайте аккаунт с уникальным именем.</p></li>
            <li><span>2</span><p>Загрузите скин и плащ в профиле.</p></li>
            <li><span>3</span><p>Укажите API-root лаунчера и войдите в игру.</p></li>
          </ol>
          <a class="api-link" href="/api">Посмотреть метаданные API <span aria-hidden="true">→</span></a>
        </aside>
      </div>
    </section>`;
    return renderLayout({ title, user, active: isRegister ? 'register' : 'login', content, origin: '' });
  }

  function renderProfilePage(req, user, view = {}) {
    const origin = getOrigin(req);
    const hasSkin = hasSkinFile(user.id);
    const hasCape = hasCapeFile(user.id);
    const model = view.selectedModel === 'slim' ? 'slim' : (user.skinModel === 'slim' ? 'slim' : 'classic');
    const skinVersion = user.skinUpdatedAt || Date.now();
    const capeVersion = user.capeUpdatedAt || Date.now();
    const skinUrl = `${origin}/textures/skins/${user.id}.png?v=${encodeURIComponent(skinVersion)}`;
    const capeUrl = `${origin}/textures/capes/${user.id}.png?v=${encodeURIComponent(capeVersion)}`;
    const modelLabel = model === 'slim' ? 'Slim — тонкие руки (3 px)' : 'Classic — стандартные руки (4 px)';
    const alerts = `${renderAlert('error', view.error || '')}${renderAlert('success', view.success || '')}`;
    const content = `
    <section class="profile-section">
      <div class="container">
        <div class="page-head">
          <div>
            <p class="eyebrow">Личный кабинет</p>
            <h1>Профиль игрока</h1>
            <p class="page-lead">Управляйте скином и плащом. Изменения сразу попадают в Yggdrasil-профиль и становятся доступны лаунчеру.</p>
          </div>
          <div class="page-head-badge"><span class="status-ok"><i aria-hidden="true"></i>аккаунт активен</span></div>
        </div>
        ${alerts}
        <div class="profile-layout">
          <aside class="panel preview-panel">
            <div class="panel-head">
              <h2>Предпросмотр скина</h2>
              <span class="chip">${model === 'slim' ? 'Slim' : 'Classic'}</span>
            </div>
            <div class="preview-stage">
              <canvas id="skin-preview" class="skin-canvas" width="256" height="512" data-skin-url="${hasSkin ? escapeHtml(skinUrl) : ''}" data-model="${model}" data-has-skin="${hasSkin ? '1' : '0'}" aria-label="Двухмерный предпросмотр скина"${hasSkin ? '' : ' hidden'}></canvas>
              <p id="skin-preview-empty" class="preview-empty"${hasSkin ? ' hidden' : ''}>Скин ещё не загружен. Загрузите PNG 64×64 или 64×32, и здесь появится предпросмотр.</p>
            </div>
            <p class="preview-note">2D-вид спереди: голова, корпус, руки и ноги. Второй слой (шапка, куртка, рукава, штаны) накладывается поверх основного.</p>
          </aside>
          <div class="profile-stack">
            <section class="panel account-panel">
              <div class="panel-head">
                <h2>Данные аккаунта</h2>
              </div>
              <dl class="account-grid">
                <div><dt>Имя пользователя</dt><dd class="account-name">${escapeHtml(user.username)}</dd></div>
                <div><dt>UUID</dt><dd><code class="uuid-code">${escapeHtml(user.id)}</code></dd></div>
                <div><dt>Модель скина</dt><dd>${escapeHtml(modelLabel)}</dd></div>
                <div><dt>Аккаунт создан</dt><dd>${escapeHtml(formatDate(user.createdAt))}</dd></div>
              </dl>
              <div class="account-links">
                ${hasSkin ? `<a class="text-link" href="${escapeHtml(skinUrl)}" download="skin-${escapeHtml(user.id)}.png">Скачать текущий скин</a>` : ''}
                ${hasCape ? `<a class="text-link" href="${escapeHtml(capeUrl)}" download="cape-${escapeHtml(user.id)}.png">Скачать текущий плащ</a>` : ''}
                ${!hasSkin && !hasCape ? '<span class="muted">Файлы текстур ещё не загружены.</span>' : ''}
              </div>
            </section>

            <div class="upload-grid">
              <section class="panel upload-panel">
                <div class="panel-head">
                  <h2>Скин</h2>
                  <span class="chip chip-soft">PNG 64×64 или 64×32</span>
                </div>
                <p class="panel-text">Файл должен быть настоящим PNG с сигнатурой и размером 64×64 или 64×32 пикселя. Для формата 64×32 доступна только модель classic.</p>
                <form class="form" method="post" action="/profile/skin" enctype="multipart/form-data">
                  <div class="form-field">
                    <label for="skin-file">Файл скина</label>
                    <input id="skin-file" name="file" type="file" accept="image/png,.png" required>
                  </div>
                  <fieldset class="model-options">
                    <legend>Модель скина</legend>
                    <label class="radio-card">
                      <input type="radio" name="model" value="classic"${model === 'classic' ? ' checked' : ''}>
                      <span><strong>Classic</strong><small>Стандартные руки — 4 px</small></span>
                    </label>
                    <label class="radio-card">
                      <input type="radio" name="model" value="slim"${model === 'slim' ? ' checked' : ''}>
                      <span><strong>Slim</strong><small>Тонкие руки — 3 px</small></span>
                    </label>
                  </fieldset>
                  <div class="form-actions">
                    <button class="btn btn-primary" type="submit">${hasSkin ? 'Обновить скин' : 'Загрузить скин'}</button>
                  </div>
                </form>
                <form class="inline-form" method="post" action="/profile/skin/delete">
                  <button class="btn btn-danger-ghost" type="submit"${hasSkin ? '' : ' disabled'}>Удалить скин</button>
                  <span class="field-hint">${hasSkin ? 'Файл скина будет удалён из профиля.' : 'Скин пока не загружен.'}</span>
                </form>
              </section>

              <section class="panel upload-panel">
                <div class="panel-head">
                  <h2>Плащ</h2>
                  <span class="chip chip-soft">PNG 64×32</span>
                </div>
                <p class="panel-text">Загрузите изображение плаща размером 64×32 пикселя. Плащ отображается на спине персонажа и подписывается вместе со скином.</p>
                <form class="form" method="post" action="/profile/cape" enctype="multipart/form-data">
                  <div class="form-field">
                    <label for="cape-file">Файл плаща</label>
                    <input id="cape-file" name="file" type="file" accept="image/png,.png" required>
                  </div>
                  <div class="form-actions">
                    <button class="btn btn-primary" type="submit">${hasCape ? 'Обновить плащ' : 'Загрузить плащ'}</button>
                  </div>
                </form>
                ${hasCape ? `<div class="current-cape"><span class="field-caption">Текущий плащ</span><img class="cape-texture" src="${escapeHtml(capeUrl)}" alt="Текущий плащ пользователя ${escapeHtml(user.username)}" width="64" height="32" loading="lazy"></div>` : ''}
              </section>
            </div>

            <section class="panel api-hint-panel">
              <div>
                <p class="field-caption">API-root для лаунчера</p>
                <code id="profile-api-root">${escapeHtml(origin)}/api</code>
              </div>
              <button class="copy-btn" type="button" data-copy-target="profile-api-root">Скопировать</button>
            </section>
          </div>
        </div>
      </div>
    </section>`;
    return renderLayout({ title: 'Профиль', user, active: 'profile', content, origin });
  }

  function renderNotFound(user) {
    const content = `
    <section class="auth-section">
      <div class="container auth-container single">
        <div class="auth-card not-found-card">
          <p class="eyebrow">Ошибка 404</p>
          <h1>Страница не найдена</h1>
          <p class="auth-lead">Возможно, ссылка устарела или адрес введён с опечаткой. Вернитесь на главную или откройте профиль.</p>
          <div class="hero-actions">
            <a class="btn btn-primary" href="/">На главную</a>
            <a class="btn btn-ghost" href="${user ? '/profile' : '/login'}">${user ? 'В профиль' : 'Войти'}</a>
          </div>
        </div>
      </div>
    </section>`;
    return renderLayout({ title: 'Страница не найдена', user, active: '', content, origin: '' });
  }

  function renderErrorPage(user) {
    const content = `
    <section class="auth-section">
      <div class="container auth-container single">
        <div class="auth-card not-found-card">
          <p class="eyebrow">Ошибка 500</p>
          <h1>Что-то пошло не так</h1>
          <p class="auth-lead">На сервере произошла внутренняя ошибка. Попробуйте обновить страницу или повторить действие чуть позже.</p>
          <div class="hero-actions"><a class="btn btn-primary" href="/">На главную</a></div>
        </div>
      </div>
    </section>`;
    return renderLayout({ title: 'Ошибка сервера', user, active: '', content, origin: '' });
  }

  function handleRegisterGet(req, res, user) {
    return sendHtml(res, 200, renderAuthPage({ mode: 'register', user }));
  }

  function handleRegisterPost(req, res, body) {
    const user = getWebSession(req)?.user || null;
    const username = typeof body.username === 'string' ? body.username : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const password2 = typeof body.password2 === 'string' ? body.password2
      : typeof body.confirm === 'string' ? body.confirm
      : typeof body.passwordConfirm === 'string' ? body.passwordConfirm
      : typeof body.confirmPassword === 'string' ? body.confirmPassword : '';
    let error = '';
    let status = 400;
    if (!USERNAME_RE.test(username)) {
      error = 'Имя пользователя должно содержать от 3 до 16 символов: латинские буквы, цифры и подчёркивание.';
    } else if (password.length < 6) {
      error = 'Пароль должен содержать не менее 6 символов.';
    } else if (password.length > 256) {
      error = 'Пароль слишком длинный: допускается не более 256 символов.';
    } else if (password !== password2) {
      error = 'Пароли не совпадают.';
    } else if (findUserByUsername(username)) {
      error = 'Это имя пользователя уже занято. Выберите другое.';
      status = 409;
    }
    if (error) {
      return sendHtml(res, status, renderAuthPage({ mode: 'register', user, error, username }));
    }
    const { salt, hash } = hashNewPassword(password);
    const newUser = {
      id: crypto.randomUUID().replace(/-/g, ''),
      username,
      usernameLower: username.toLowerCase(),
      passwordSalt: salt,
      passwordHash: hash,
      createdAt: Date.now(),
      skinModel: 'classic',
      skinUpdatedAt: null,
      capeUpdatedAt: null
    };
    db.users.push(newUser);
    const session = createWebSession(newUser.id);
    saveDb();
    return redirect(res, '/profile', { 'Set-Cookie': sessionCookieHeader(session.id) });
  }

  function handleLoginGet(req, res, user) {
    return sendHtml(res, 200, renderAuthPage({ mode: 'login', user }));
  }

  function handleLoginPost(req, res, body) {
    const current = getWebSession(req)?.user || null;
    const username = typeof body.username === 'string' ? body.username : '';
    const password = typeof body.password === 'string' ? body.password : '';
    let error = '';
    if (!username || !password) {
      error = 'Введите имя пользователя и пароль.';
    }
    if (!error) {
      const found = verifyUserCredentials(username, password);
      if (!found) {
        error = 'Неверное имя пользователя или пароль.';
      } else {
        const session = createWebSession(found.id);
        saveDb();
        return redirect(res, '/profile', { 'Set-Cookie': sessionCookieHeader(session.id) });
      }
    }
    const status = username && password ? 401 : 400;
    return sendHtml(res, status, renderAuthPage({ mode: 'login', user: current, error, username }));
  }

  function handleLogoutPost(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies[SESSION_COOKIE];
    if (sid) {
      const before = db.sessions.length;
      db.sessions = db.sessions.filter((session) => session.id !== sid);
      if (db.sessions.length !== before) saveDb();
    }
    return redirect(res, '/', { 'Set-Cookie': clearSessionCookieHeader() });
  }

  function handleProfileGet(req, res, found, url) {
    const view = {};
    const updated = url.searchParams.get('updated');
    const deleted = url.searchParams.get('deleted');
    if (updated === 'skin') view.success = 'Скин успешно обновлён.';
    else if (updated === 'cape') view.success = 'Плащ успешно обновлён.';
    else if (deleted === 'skin') view.success = 'Скин удалён.';
    return sendHtml(res, 200, renderProfilePage(req, found.user, view));
  }

  async function handleProfileSkinPost(req, res, found) {
    let parts;
    try {
      parts = await readMultipart(req);
    } catch (err) {
      if (err instanceof HttpError) {
        const status = err.status === 413 ? 413 : 400;
        const message = err.status === 413 ? 'Файл слишком большой. Максимальный размер — 1 МБ.' : err.publicMessage;
        return sendHtml(res, status, renderProfilePage(req, found.user, { error: message }));
      }
      throw err;
    }
    const filePart = parts.file;
    if (!filePart || !Buffer.isBuffer(filePart.data) || filePart.data.length === 0) {
      return sendHtml(res, 400, renderProfilePage(req, found.user, { error: 'Файл не выбран. Выберите PNG-файл скина.' }));
    }
    const check = validateSkinPng(filePart.data);
    let modelRaw = parts.model && typeof parts.model.value === 'string' ? parts.model.value.trim().toLowerCase() : 'classic';
    const selectedModel = modelRaw === 'slim' ? 'slim' : (modelRaw === 'classic' || modelRaw === '' ? 'classic' : (found.user.skinModel === 'slim' ? 'slim' : 'classic'));
    if (!check.ok) {
      return sendHtml(res, 400, renderProfilePage(req, found.user, { error: check.error, selectedModel }));
    }
    const model = modelRaw === '' ? 'classic' : modelRaw;
    if (model !== 'classic' && model !== 'slim') {
      return sendHtml(res, 400, renderProfilePage(req, found.user, { error: 'Недопустимая модель скина. Выберите classic или slim.', selectedModel }));
    }
    const files = profileFiles(found.user.id);
    try {
      atomicWriteFileSync(files.skinPath, filePart.data, 0o644);
      found.user.skinModel = model;
      found.user.skinUpdatedAt = Date.now();
      saveDb();
    } catch (err) {
      console.error('Ошибка сохранения скина:', err.message);
      return sendHtml(res, 500, renderProfilePage(req, found.user, { error: 'Не удалось сохранить скин. Попробуйте ещё раз.', selectedModel }));
    }
    return redirect(res, '/profile?updated=skin');
  }

  async function handleProfileCapePost(req, res, found) {
    let parts;
    try {
      parts = await readMultipart(req);
    } catch (err) {
      if (err instanceof HttpError) {
        const status = err.status === 413 ? 413 : 400;
        const message = err.status === 413 ? 'Файл слишком большой. Максимальный размер — 1 МБ.' : err.publicMessage;
        return sendHtml(res, status, renderProfilePage(req, found.user, { error: message }));
      }
      throw err;
    }
    const filePart = parts.file;
    if (!filePart || !Buffer.isBuffer(filePart.data) || filePart.data.length === 0) {
      return sendHtml(res, 400, renderProfilePage(req, found.user, { error: 'Файл не выбран. Выберите PNG-файл плаща.' }));
    }
    const check = validateCapePng(filePart.data);
    if (!check.ok) {
      return sendHtml(res, 400, renderProfilePage(req, found.user, { error: check.error }));
    }
    const files = profileFiles(found.user.id);
    try {
      atomicWriteFileSync(files.capePath, filePart.data, 0o644);
      found.user.capeUpdatedAt = Date.now();
      saveDb();
    } catch (err) {
      console.error('Ошибка сохранения плаща:', err.message);
      return sendHtml(res, 500, renderProfilePage(req, found.user, { error: 'Не удалось сохранить плащ. Попробуйте ещё раз.' }));
    }
    return redirect(res, '/profile?updated=cape');
  }

  function handleProfileSkinDeletePost(req, res, found) {
    const files = profileFiles(found.user.id);
    try {
      try { fs.unlinkSync(files.skinPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      found.user.skinModel = 'classic';
      found.user.skinUpdatedAt = null;
      saveDb();
    } catch (err) {
      console.error('Ошибка удаления скина:', err.message);
      return sendHtml(res, 500, renderProfilePage(req, found.user, { error: 'Не удалось удалить скин. Попробуйте ещё раз.' }));
    }
    return redirect(res, '/profile?deleted=skin');
  }

  async function handleWeb(req, res, url, pathname) {
    const method = req.method || 'GET';
    const webSession = getWebSession(req);
    const user = webSession ? webSession.user : null;

    if (pathname === '/' && method === 'GET') {
      return sendHtml(res, 200, renderLanding(req, user));
    }

    if (pathname === '/skins') {
      if (method !== 'GET') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET' });
      return sendHtml(res, 200, renderSkinsPage(req, user, url));
    }

    if (pathname === '/downloads') {
      if (method !== 'GET') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET' });
      return sendHtml(res, 200, renderDownloadsPage(req, user));
    }

    if (pathname === '/servers') {
      if (method !== 'GET') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET' });
      return sendHtml(res, 200, renderServersPage(req, user));
    }

    if (pathname === '/faq') {
      if (method !== 'GET') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET' });
      return sendHtml(res, 200, renderFaqPage(user));
    }

    if (pathname === '/register') {
      if (method === 'GET') return handleRegisterGet(req, res, user);
      if (method === 'POST') {
        const body = await readUrlEncoded(req);
        return handleRegisterPost(req, res, body);
      }
      return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET, POST' });
    }

    if (pathname === '/login') {
      if (method === 'GET') return handleLoginGet(req, res, user);
      if (method === 'POST') {
        const body = await readUrlEncoded(req);
        return handleLoginPost(req, res, body);
      }
      return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET, POST' });
    }

    if (pathname === '/logout') {
      if (method !== 'POST') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'POST' });
      return handleLogoutPost(req, res);
    }

    if (pathname === '/profile') {
      if (method !== 'GET') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET' });
      if (!webSession) return redirect(res, '/login');
      return handleProfileGet(req, res, webSession, url);
    }

    if (pathname === '/profile/skin') {
      if (method !== 'POST') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'POST' });
      if (!webSession) return redirect(res, '/login');
      return handleProfileSkinPost(req, res, webSession);
    }

    if (pathname === '/profile/cape') {
      if (method !== 'POST') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'POST' });
      if (!webSession) return redirect(res, '/login');
      return handleProfileCapePost(req, res, webSession);
    }

    if (pathname === '/profile/skin/delete') {
      if (method !== 'POST') return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'POST' });
      if (!webSession) return redirect(res, '/login');
      return handleProfileSkinDeletePost(req, res, webSession);
    }

    return sendHtml(res, 404, renderNotFound(user));
  }

  function serveTexture(req, res, pathname) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET, HEAD' });
    }
    const match = /^\/textures\/(skins|capes)\/([A-Za-z0-9-]+)\.png$/.exec(pathname);
    if (!match) return sendText(res, 404, 'Файл не найден.');
    const kind = match[1];
    const uuid = normalizeUuid(match[2]);
    if (!uuid) return sendText(res, 404, 'Файл не найден.');
    const filePath = kind === 'skins' ? path.join(skinsDir, `${uuid}.png`) : path.join(capesDir, `${uuid}.png`);
    let data;
    try {
      data = fs.readFileSync(filePath);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendText(res, 404, 'Файл не найден.');
      throw err;
    }
    const headers = {
      ...securityHeadersBase(),
      'Content-Type': 'image/png',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin'
    };
    res.writeHead(200, headers);
    if (method === 'HEAD') return res.end();
    return res.end(data);
  }

  function serveAsset(req, res, pathname) {
    const method = req.method || 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      return sendText(res, 405, 'Метод не поддерживается.', { Allow: 'GET, HEAD' });
    }
    let relative;
    try { relative = decodeURIComponent(pathname.slice('/assets/'.length)); } catch { return sendText(res, 404, 'Файл не найден.'); }
    if (!relative || relative.includes('\0') || relative.includes('..') || relative.includes('\\') || relative.startsWith('/')) {
      return sendText(res, 404, 'Файл не найден.');
    }
    const filePath = path.resolve(publicDir, relative);
    if (!filePath.startsWith(publicDir + path.sep)) return sendText(res, 404, 'Файл не найден.');
    let data;
    try { data = fs.readFileSync(filePath); } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendText(res, 404, 'Файл не найден.');
      throw err;
    }
    const ext = path.extname(relative).toLowerCase();
    const mime = ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.js' ? 'text/javascript; charset=utf-8'
      : ext === '.svg' ? 'image/svg+xml; charset=utf-8'
      : ext === '.png' ? 'image/png'
      : ext === '.ico' ? 'image/x-icon'
      : 'application/octet-stream';
    res.writeHead(200, {
      ...securityHeadersBase(),
      'Content-Type': mime,
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=300'
    });
    if (method === 'HEAD') return res.end();
    return res.end(data);
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendText(res, 400, 'Некорректный запрос.');
    }
    const rawPath = url.pathname || '/';
    let pathname;
    try { pathname = decodeURIComponent(rawPath); } catch { pathname = rawPath; }
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'OPTIONS' && (pathname === '/api' || pathname.startsWith('/api/'))) {
      res.writeHead(204, {
        ...securityHeadersBase(),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '600'
      });
      return res.end();
    }

    try {
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return await handleApi(req, res, url, pathname);
      }
      if (pathname.startsWith('/textures/')) {
        return serveTexture(req, res, pathname);
      }
      if (pathname.startsWith('/assets/')) {
        return serveAsset(req, res, pathname);
      }
      return await handleWeb(req, res, url, pathname);
    } catch (err) {
      if (err instanceof HttpError) {
        if (pathname.startsWith('/api')) {
          return sendJson(res, err.status, {
            error: err.apiError || 'IllegalArgumentException',
            errorMessage: err.apiMessage || err.message || 'Invalid request.'
          });
        }
        return sendText(res, err.status, err.publicMessage || 'Ошибка запроса.');
      }
      console.error('Внутренняя ошибка:', err && err.stack ? err.stack : err);
      if (res.headersSent) {
        try { res.end(); } catch {}
        return;
      }
      if (pathname.startsWith('/api')) {
        return sendJson(res, 500, { error: 'InternalServerError', errorMessage: 'Internal server error.' });
      }
      const user = getWebSession(req)?.user || null;
      return sendHtml(res, 500, renderErrorPage(user));
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      console.error('Необработанная ошибка запроса:', err && err.stack ? err.stack : err);
      if (!res.headersSent) {
        try { sendText(res, 500, 'Внутренняя ошибка сервера.'); } catch {}
      } else {
        try { res.end(); } catch {}
      }
    });
  });

  return { server, dataDir, db, keys, dbPath, keysPath };
}

function startServer(options = {}) {
  const app = createApp(options);
  const portRaw = options.port !== undefined ? options.port : process.env.PORT;
  const port = portRaw === undefined || portRaw === '' ? 8090 : Number(portRaw);
  const host = options.host || process.env.HOST || '0.0.0.0';
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Некорректный порт: ${portRaw}`);
  }
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    app.server.once('error', onError);
    app.server.listen(port, host, () => {
      app.server.removeListener('error', onError);
      const address = app.server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      const close = () => new Promise((res) => {
        if (!app.server.listening) return res();
        app.server.close(() => res());
        if (typeof app.server.closeAllConnections === 'function') {
          try { app.server.closeIdleConnections(); } catch {}
        }
      });
      resolve({ ...app, port: actualPort, host, close });
    });
  });
}

if (require.main === module) {
  startServer().then((app) => {
    console.log(`${SERVER_NAME} запущен: http://localhost:${app.port}/`);
    console.log(`API-root: http://localhost:${app.port}/api`);
    console.log(`Данные: ${app.dataDir}`);
    const shutdown = () => { app.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 1500).unref(); };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }).catch((err) => {
    console.error('Не удалось запустить сервер:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = { createApp, startServer, SERVER_NAME, IMPLEMENTATION_NAME, IMPLEMENTATION_VERSION };
