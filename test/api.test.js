'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const SERVER_ENTRY = path.join(__dirname, '..', 'server.js');
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function makePng(width, height, rgba) {
  const color = Array.isArray(rgba) ? rgba : [80, 180, 110, 255];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const o = rowStart + 1 + x * 4;
      raw[o] = color[0];
      raw[o + 1] = color[1];
      raw[o + 2] = color[2];
      raw[o + 3] = color[3] === undefined ? 255 : color[3];
    }
  }
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function buildMultipart(parts) {
  const boundary = '----ZenithieLauncherTest' + crypto.randomBytes(10).toString('hex');
  const chunks = [];
  for (const part of parts) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`;
    if (part.filename !== undefined) header += `; filename="${part.filename}"`;
    header += '\r\n';
    if (part.contentType) header += `Content-Type: ${part.contentType}\r\n`;
    header += '\r\n';
    chunks.push(Buffer.from(header, 'utf8'));
    chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.value === undefined ? '' : part.value), 'utf8'));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

function getSetCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function extractSessionCookie(res) {
  for (const raw of getSetCookies(res)) {
    const match = /(?:^|,\s*)zenithie_session=([^;,\s]+)/.exec(raw);
    if (match && match[1]) return { cookie: `zenithie_session=${match[1]}`, raw };
  }
  return null;
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish();
    }, 2500);
    child.once('exit', finish);
    try { child.kill('SIGTERM'); } catch { finish(); }
  });
}

async function launchServer(port, dataDir) {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      PUBLIC_ORIGIN: '',
      SKIN_DOMAINS: '',
      COOKIE_SECURE: ''
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  let logs = '';
  const append = (chunk) => {
    logs += chunk.toString('utf8');
    if (logs.length > 60000) logs = logs.slice(-60000);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Сервер завершился раньше времени (код ${child.exitCode}).\n${logs}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api`);
      if (res.ok) {
        await res.arrayBuffer();
        return { child, logs: () => logs, port, base: `http://127.0.0.1:${port}` };
      }
    } catch {}
    await sleep(80);
  }
  try { child.kill('SIGKILL'); } catch {}
  throw new Error(`Сервер не запустился за 15 секунд.\n${logs}`);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zenithie-launcher-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const state = { base: '', passed: 0 };
  let proc = null;

  const readDb = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  const findDbUser = (username) => {
    const db = readDb();
    return db.users.find((user) => user.usernameLower === username.toLowerCase());
  };
  const api = async (method, pathname, body, headers = {}) => {
    const init = { method, headers: { ...headers }, redirect: 'manual' };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(state.base + pathname, init);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { res, text, json };
  };
  const webForm = async (pathname, fields, headers = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) params.set(key, value);
    const res = await fetch(state.base + pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
      body: params.toString(),
      redirect: 'manual'
    });
    const text = await res.text();
    return { res, text };
  };
  const postMultipart = async (pathname, parts, headers = {}, method = 'POST') => {
    const mp = buildMultipart(parts);
    const res = await fetch(state.base + pathname, {
      method,
      headers: { 'Content-Type': mp.contentType, ...headers },
      body: mp.body,
      redirect: 'manual'
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { res, text, json };
  };
  const step = async (name, fn) => {
    try {
      await fn();
      state.passed += 1;
      console.log(`PASS ${name}`);
    } catch (err) {
      console.error(`FAIL ${name}`);
      throw err;
    }
  };
  const decodeAndVerifyProfile = (profileJson, requestBase, publicKeyPem, expectedUuid, expectedName) => {
    assert.equal(profileJson.id, expectedUuid);
    assert.equal(profileJson.name, expectedName);
    assert.ok(Array.isArray(profileJson.properties) && profileJson.properties.length === 1);
    const prop = profileJson.properties[0];
    assert.equal(prop.name, 'textures');
    assert.equal(typeof prop.value, 'string');
    assert.equal(typeof prop.signature, 'string');
    const verified = crypto.verify('sha1', Buffer.from(prop.value, 'utf8'), publicKeyPem, Buffer.from(prop.signature, 'base64'));
    assert.equal(verified, true, 'RSA-SHA1 signature must verify');
    const tampered = Buffer.from(prop.value + 'x', 'utf8');
    assert.equal(crypto.verify('sha1', tampered, publicKeyPem, Buffer.from(prop.signature, 'base64')), false);
    const textures = JSON.parse(Buffer.from(prop.value, 'base64').toString('utf8'));
    assert.equal(textures.profileId, expectedUuid);
    assert.equal(textures.profileName, expectedName);
    assert.equal(typeof textures.timestamp, 'number');
    assert.ok(textures.timestamp > 1700000000000);
    if (textures.textures.SKIN) {
      assert.equal(textures.textures.SKIN.url, `${requestBase}/textures/skins/${expectedUuid}.png`);
    }
    if (textures.textures.CAPE) {
      assert.equal(textures.textures.CAPE.url, `${requestBase}/textures/capes/${expectedUuid}.png`);
    }
    return textures;
  };

  try {
    const port = await getFreePort();
    proc = await launchServer(port, dataDir);
    state.base = proc.base;

    const dbAfterStart = readDb();
    assert.deepEqual(dbAfterStart.users, []);
    assert.ok(fs.existsSync(path.join(dataDir, 'db.json')), 'db.json should exist');
    assert.ok(fs.existsSync(path.join(dataDir, 'keys.json')), 'keys.json should exist');
    const keysFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'keys.json'), 'utf8'));
    assert.ok(keysFile.privateKey.includes('BEGIN PRIVATE KEY'), 'private key must be PKCS#8 PEM');
    assert.ok(keysFile.publicKey.includes('BEGIN PUBLIC KEY'), 'public key must be SPKI PEM');
    assert.equal(crypto.createPrivateKey(keysFile.privateKey).asymmetricKeyType, 'rsa');
    assert.equal(crypto.createPrivateKey(keysFile.privateKey).asymmetricKeyDetails.modulusLength, 2048);

    let metadata = null;
    await step('GET /api and /api/ return authlib-injector metadata and RSA public key', async () => {
      for (const apiPath of ['/api', '/api/']) {
        const { res, json } = await api('GET', apiPath);
        assert.equal(res.status, 200);
        assert.deepEqual(json.meta, {
          serverName: 'Zenithie Launcher',
          implementationName: 'ZenithieLauncher',
          implementationVersion: '1.0.0'
        });
        assert.deepEqual(json.skinDomains, ['localhost', '127.0.0.1']);
        assert.equal(json.signaturePublickey, keysFile.publicKey);
        assert.ok(json.signaturePublickey.includes('BEGIN PUBLIC KEY'));
        metadata = json;
      }
    });

    await step('GET / landing page and static assets render without external CDNs', async () => {
      const page = await fetch(state.base + '/');
      const html = await page.text();
      assert.equal(page.status, 200);
      assert.ok(html.includes('Zenithie Launcher'));
      assert.ok(html.includes('href="/register"'));
      assert.ok(html.includes('href="/login"'));
      assert.ok(html.includes('href="/skins"'));
      assert.ok(html.includes('href="/downloads"'));
      assert.ok(html.includes('href="/servers"'));
      assert.ok(html.includes('href="/faq"'));
      assert.ok(html.includes('/assets/style.css'));
      assert.ok(html.includes('/assets/app.js'));
      assert.ok(html.includes(state.base + '/api'));
      assert.ok(!/cdn\.|googleapis|unpkg|jsdelivr/i.test(html), 'landing must not use external CDNs');
      assert.match(page.headers.get('content-security-policy') || '', /default-src 'self'/);

      const expectedAssets = [
        ['/assets/style.css', /^text\/css/],
        ['/assets/app.js', /^text\/javascript/],
        ['/assets/favicon.svg', /^image\/svg\+xml/]
      ];
      for (const [assetPath, mime] of expectedAssets) {
        const asset = await fetch(state.base + assetPath);
        assert.equal(asset.status, 200, `${assetPath} should be served`);
        assert.match(asset.headers.get('content-type') || '', mime);
        assert.ok((await asset.text()).length > 20);
      }
      assert.equal((await fetch(state.base + '/assets/../server.js')).status, 404);
      assert.equal((await fetch(state.base + '/assets/%2e%2e/server.js')).status, 404);
    });

    await step('GET /skins, /downloads, /servers, /faq and /api/skins work', async () => {
      for (const [route, marker] of [['/skins', 'Скины'], ['/downloads', 'authlib-injector'], ['/servers', 'Для серверов'], ['/faq', 'Частые вопросы']]) {
        const res = await fetch(state.base + route);
        const html = await res.text();
        assert.equal(res.status, 200, `${route} should be 200`);
        assert.ok(html.includes('Zenithie Launcher'), `${route} should contain brand`);
        assert.ok(html.includes(marker), `${route} should contain "${marker}"`);
        assert.ok(html.includes('href="/faq"'), `${route} should have new nav`);
      }
      const skinsRes = await fetch(state.base + '/api/skins');
      assert.equal(skinsRes.status, 200);
      const skinsJson = await skinsRes.json();
      assert.ok(Array.isArray(skinsJson.skins));
      assert.equal(typeof skinsJson.total, 'number');
      assert.equal(skinsJson.page, 1);
    });

    const password = 'Secret123!';
    const username = 'Steve_Test';
    let webCookie = '';
    let uuid = '';
    let otherUuid = '';

    await step('POST /register creates account, sets HttpOnly SameSite=Lax cookie, redirects to /profile', async () => {
      const { res } = await webForm('/register', { username, password, password2: password });
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/profile');
      const cookie = extractSessionCookie(res);
      assert.ok(cookie, 'session cookie must be set');
      assert.match(cookie.raw, /HttpOnly/i);
      assert.match(cookie.raw, /SameSite=Lax/i);
      webCookie = cookie.cookie;

      const db = readDb();
      assert.equal(db.users.length, 1);
      assert.equal(db.users[0].username, username);
      assert.match(db.users[0].id, /^[a-f0-9]{32}$/);
      assert.notEqual(db.users[0].passwordHash, password);
      assert.ok(!db.users[0].passwordHash.includes(password));
      assert.equal(db.users[0].passwordSalt.length, 32);
      assert.ok(db.sessions.length >= 1);
      uuid = db.users[0].id;
      const keysText = fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8');
      assert.ok(!keysText.includes(password), 'db.json must not contain plaintext password');
    });

    await step('GET /profile requires login and renders account, canvas preview and both upload forms', async () => {
      const anon = await fetch(state.base + '/profile', { redirect: 'manual' });
      assert.equal(anon.status, 303);
      assert.equal(anon.headers.get('location'), '/login');

      const res = await fetch(state.base + '/profile', { headers: { Cookie: webCookie } });
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.ok(html.includes(username));
      assert.ok(html.includes(uuid));
      assert.ok(html.includes('id="skin-preview"'));
      assert.ok(html.includes('data-has-skin="0"'));
      assert.ok(html.includes('action="/profile/skin"'));
      assert.ok(html.includes('action="/profile/cape"'));
      assert.ok(html.includes('action="/profile/skin/delete"'));
      assert.ok(html.includes('name="model"'));
      assert.ok(html.includes('value="classic"'));
      assert.ok(html.includes('value="slim"'));
    });

    await step('duplicate registration is rejected case-insensitively with Russian message', async () => {
      const { res, text } = await webForm('/register', { username: 'STEVE_TEST', password, password2: password });
      assert.equal(res.status, 409);
      assert.ok(text.includes('уже занято'));
      assert.ok(text.includes('Регистрация'));
    });

    await step('register validation rejects bad username, short password and mismatch', async () => {
      let out = await webForm('/register', { username: 'ab', password, password2: password });
      assert.equal(out.res.status, 400);
      assert.ok(out.text.includes('от 3 до 16 символов'));
      out = await webForm('/register', { username: 'Valid_User', password: '12345', password2: '12345' });
      assert.equal(out.res.status, 400);
      assert.ok(out.text.includes('не менее 6 символов'));
      out = await webForm('/register', { username: 'Valid_User', password, password2: 'Different1' });
      assert.equal(out.res.status, 400);
      assert.ok(out.text.includes('не совпадают'));
      assert.equal(readDb().users.length, 1);
    });

    await step('POST /logout clears cookie and invalidates web session', async () => {
      const res = await fetch(state.base + '/logout', { method: 'POST', headers: { Cookie: webCookie }, redirect: 'manual' });
      assert.equal(res.status, 303);
      assert.match(getSetCookies(res).join(';'), /Max-Age=0/);
      const profile = await fetch(state.base + '/profile', { headers: { Cookie: webCookie }, redirect: 'manual' });
      assert.equal(profile.status, 303);
      assert.equal(profile.headers.get('location'), '/login');
    });

    await step('GET /login renders form; wrong web password is rejected in Russian', async () => {
      const page = await fetch(state.base + '/login');
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.ok(html.includes('action="/login"'));
      assert.ok(html.includes('name="password"'));
      const { res, text } = await webForm('/login', { username, password: 'WrongPass1' });
      assert.equal(res.status, 401);
      assert.ok(text.includes('Неверное имя пользователя или пароль.'));
      assert.equal(extractSessionCookie(res), null);
    });

    await step('POST /login logs in case-insensitively and sets a new session cookie', async () => {
      const { res } = await webForm('/login', { username: 'steve_test', password });
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/profile');
      const cookie = extractSessionCookie(res);
      assert.ok(cookie);
      assert.match(cookie.raw, /HttpOnly/i);
      assert.match(cookie.raw, /SameSite=Lax/i);
      webCookie = cookie.cookie;
      const profile = await fetch(state.base + '/profile', { headers: { Cookie: webCookie } });
      assert.equal(profile.status, 200);
      assert.ok((await profile.text()).includes(username));
    });

    let accessToken = '';
    let profileObj = null;

    await step('POST /authenticate works with different username case and returns expected shape', async () => {
      const { res, json } = await api('POST', '/api/authserver/authenticate', {
        username: 'STEVE_test',
        password,
        clientToken: 'client-one',
        requestUser: true,
        agent: { name: 'Minecraft', version: 1 }
      });
      assert.equal(res.status, 200);
      assert.match(json.accessToken, /^[a-f0-9]{64}$/);
      assert.equal(json.clientToken, 'client-one');
      assert.deepEqual(json.availableProfiles, [{ id: uuid, name: username }]);
      assert.deepEqual(json.selectedProfile, { id: uuid, name: username });
      assert.deepEqual(json.user, { id: uuid, username });
      assert.equal(json.selectedProfile.id, json.availableProfiles[0].id);
      accessToken = json.accessToken;
      profileObj = json.selectedProfile;
    });

    await step('POST /authenticate returns 403 Invalid credentials for wrong password and unknown user', async () => {
      const wrongPass = await api('POST', '/api/authserver/authenticate', { username, password: 'NopeNope1' });
      assert.equal(wrongPass.res.status, 403);
      assert.deepEqual(wrongPass.json, { error: 'ForbiddenOperationException', errorMessage: 'Invalid credentials.' });
      const unknown = await api('POST', '/api/authserver/authenticate', { username: 'NoSuchUser', password });
      assert.equal(unknown.res.status, 403);
      assert.deepEqual(unknown.json, { error: 'ForbiddenOperationException', errorMessage: 'Invalid credentials.' });
    });

    let newAccessToken = '';

    await step('POST /refresh issues a new token, keeps clientToken and invalidates the old token', async () => {
      const { res, json } = await api('POST', '/api/authserver/refresh', { accessToken, clientToken: 'client-one', requestUser: true });
      assert.equal(res.status, 200);
      assert.match(json.accessToken, /^[a-f0-9]{64}$/);
      assert.notEqual(json.accessToken, accessToken);
      assert.equal(json.clientToken, 'client-one');
      assert.deepEqual(json.selectedProfile, { id: uuid, name: username });
      assert.deepEqual(json.user, { id: uuid, username });
      newAccessToken = json.accessToken;

      const oldValidate = await api('POST', '/api/authserver/validate', { accessToken });
      assert.equal(oldValidate.res.status, 403);
      const fresh = await api('POST', '/api/authserver/refresh', { accessToken: '0'.repeat(64) });
      assert.equal(fresh.res.status, 403);
      assert.deepEqual(fresh.json, { error: 'ForbiddenOperationException', errorMessage: 'Invalid token.' });
      accessToken = newAccessToken;
    });

    await step('POST /validate returns 204 for a valid token and 403 otherwise', async () => {
      assert.equal((await api('POST', '/api/authserver/validate', { accessToken })).res.status, 204);
      assert.equal((await api('POST', '/api/authserver/validate', { accessToken, clientToken: 'client-one' })).res.status, 204);
      assert.equal((await api('POST', '/api/authserver/validate', { accessToken, clientToken: 'other-client' })).res.status, 403);
      assert.equal((await api('POST', '/api/authserver/validate', { accessToken: 'f'.repeat(64) })).res.status, 403);
    });

    await step('POST /invalidate deletes the token and makes it invalid', async () => {
      const inv = await api('POST', '/api/authserver/invalidate', { accessToken, clientToken: 'client-one' });
      assert.equal(inv.res.status, 204);
      assert.equal((await api('POST', '/api/authserver/validate', { accessToken })).res.status, 403);
      assert.equal((await api('POST', '/api/authserver/invalidate', { accessToken: 'missing-token' })).res.status, 204);
    });

    await step('POST /signout invalidates every token of the user; wrong password is rejected', async () => {
      const first = await api('POST', '/api/authserver/authenticate', { username, password, clientToken: 'client-two' });
      const second = await api('POST', '/api/authserver/authenticate', { username: 'steve_test', password, clientToken: 'client-three' });
      assert.equal(first.res.status, 200);
      assert.equal(second.res.status, 200);
      const bad = await api('POST', '/api/authserver/signout', { username, password: 'WrongPass1' });
      assert.equal(bad.res.status, 403);
      assert.deepEqual(bad.json, { error: 'ForbiddenOperationException', errorMessage: 'Invalid credentials.' });
      const out = await api('POST', '/api/authserver/signout', { username: 'STEVE_TEST', password });
      assert.equal(out.res.status, 204);
      assert.equal((await api('POST', '/api/authserver/validate', { accessToken: first.json.accessToken })).res.status, 403);
      assert.equal((await api('POST', '/api/authserver/validate', { accessToken: second.json.accessToken })).res.status, 403);
      const main = await api('POST', '/api/authserver/authenticate', { username, password, clientToken: 'client-main' });
      assert.equal(main.res.status, 200);
      accessToken = main.json.accessToken;
    });

    const skinSlim = makePng(64, 64, [42, 170, 96, 255]);
    const capeBlue = makePng(64, 32, [30, 90, 210, 255]);

    await step('PUT /profile/{uuid}/skin with Bearer token uploads slim skin and cape (204)', async () => {
      const { res, text } = await postMultipart(
        `/api/sessionserver/session/minecraft/profile/${uuid}/skin`,
        [
          { name: 'model', value: 'slim' },
          { name: 'file', filename: 'skin.png', contentType: 'image/png', data: skinSlim },
          { name: 'cape', filename: 'cape.png', contentType: 'image/png', data: capeBlue }
        ],
        { Authorization: `Bearer ${accessToken}` },
        'PUT'
      );
      assert.equal(res.status, 204);
      assert.equal(text, '');
      const savedSkin = fs.readFileSync(path.join(dataDir, 'textures', 'skins', `${uuid}.png`));
      const savedCape = fs.readFileSync(path.join(dataDir, 'textures', 'capes', `${uuid}.png`));
      assert.ok(savedSkin.equals(skinSlim));
      assert.ok(savedCape.equals(capeBlue));
      assert.equal(findDbUser(username).skinModel, 'slim');
    });

    let otherToken = '';
    await step('PUT skin rejects foreign token, missing token, invalid PNG, bad dimensions and bad model', async () => {
      const regOther = await webForm('/register', { username: 'Alex_Other', password: 'OtherPass1!', password2: 'OtherPass1!' });
      assert.equal(regOther.res.status, 303);
      const other = findDbUser('Alex_Other');
      assert.ok(other);
      otherUuid = other.id;
      const authOther = await api('POST', '/api/authserver/authenticate', { username: 'alex_other', password: 'OtherPass1!' });
      assert.equal(authOther.res.status, 200);
      otherToken = authOther.json.accessToken;

      const foreign = await postMultipart(
        `/api/sessionserver/session/minecraft/profile/${uuid}/skin`,
        [{ name: 'model', value: 'classic' }, { name: 'file', filename: 'hack.png', contentType: 'image/png', data: makePng(64, 64, [255, 0, 0, 255]) }],
        { Authorization: `Bearer ${otherToken}` },
        'PUT'
      );
      assert.equal(foreign.res.status, 403);
      assert.equal(foreign.json.error, 'ForbiddenOperationException');

      const noAuth = await postMultipart(
        `/api/sessionserver/session/minecraft/profile/${uuid}/skin`,
        [{ name: 'model', value: 'classic' }, { name: 'file', filename: 'x.png', contentType: 'image/png', data: makePng(64, 64) }],
        {},
        'PUT'
      );
      assert.equal(noAuth.res.status, 403);

      const notPng = await postMultipart(
        `/api/sessionserver/session/minecraft/profile/${uuid}/skin`,
        [{ name: 'model', value: 'classic' }, { name: 'file', filename: 'bad.png', contentType: 'image/png', data: Buffer.from('this is not a png') }],
        { Authorization: `Bearer ${accessToken}` },
        'PUT'
      );
      assert.equal(notPng.res.status, 400);

      const badDims = await postMultipart(
        `/api/sessionserver/session/minecraft/profile/${uuid}/skin`,
        [{ name: 'model', value: 'classic' }, { name: 'file', filename: 'bad-dims.png', contentType: 'image/png', data: makePng(64, 33) }],
        { Authorization: `Bearer ${accessToken}` },
        'PUT'
      );
      assert.equal(badDims.res.status, 400);

      const badModel = await postMultipart(
        `/api/sessionserver/session/minecraft/profile/${uuid}/skin`,
        [{ name: 'model', value: 'wide' }, { name: 'file', filename: 'ok.png', contentType: 'image/png', data: makePng(64, 64) }],
        { Authorization: `Bearer ${accessToken}` },
        'PUT'
      );
      assert.equal(badModel.res.status, 400);

      const savedSkin = fs.readFileSync(path.join(dataDir, 'textures', 'skins', `${uuid}.png`));
      assert.ok(savedSkin.equals(skinSlim), 'rejected uploads must not overwrite the existing skin');
    });

    let skinTextures = null;
    await step('GET profile?unsigned=false returns base64 JSON textures with valid RSA-SHA1 signature', async () => {
      const { res, json } = await api('GET', `/api/sessionserver/session/minecraft/profile/${uuid}?unsigned=false`);
      assert.equal(res.status, 200);
      const textures = decodeAndVerifyProfile(json, state.base, metadata.signaturePublickey, uuid, username);
      assert.equal(textures.textures.SKIN.metadata.model, 'slim');
      assert.equal(typeof textures.textures.CAPE.url, 'string');
      skinTextures = textures;

      const noQuery = await api('GET', `/api/sessionserver/session/minecraft/profile/${uuid}`);
      assert.equal(noQuery.res.status, 200);
      assert.equal(typeof noQuery.json.properties[0].signature, 'string');
      assert.equal(crypto.verify('sha1', Buffer.from(noQuery.json.properties[0].value, 'utf8'), metadata.signaturePublickey, Buffer.from(noQuery.json.properties[0].signature, 'base64')), true);
    });

    await step('GET profile returns 204 for unknown UUID', async () => {
      const unknown = await api('GET', `/api/sessionserver/session/minecraft/profile/${'0'.repeat(32)}`);
      assert.equal(unknown.res.status, 204);
      assert.equal(unknown.text, '');
      const malformed = await api('GET', '/api/sessionserver/session/minecraft/profile/not-a-uuid');
      assert.equal(malformed.res.status, 204);
    });

    await step('textures from signed profile are served as PNG at /textures/...; missing texture is 404', async () => {
      const skinRes = await fetch(skinTextures.textures.SKIN.url);
      assert.equal(skinRes.status, 200);
      assert.match(skinRes.headers.get('content-type') || '', /^image\/png/);
      assert.ok(Buffer.from(await skinRes.arrayBuffer()).equals(skinSlim));

      const capeRes = await fetch(skinTextures.textures.CAPE.url);
      assert.equal(capeRes.status, 200);
      assert.match(capeRes.headers.get('content-type') || '', /^image\/png/);
      assert.ok(Buffer.from(await capeRes.arrayBuffer()).equals(capeBlue));

      const missing = await fetch(`${state.base}/textures/skins/${otherUuid}.png`);
      assert.equal(missing.status, 404);
    });

    await step('POST join and GET hasJoined return signed profile for matching username/serverId', async () => {
      const serverId = 'server-test-12345';
      const join = await api('POST', '/api/sessionserver/session/minecraft/join', {
        accessToken,
        selectedProfile: uuid,
        serverId
      });
      assert.equal(join.res.status, 204);

      const joined = await api('GET', `/api/sessionserver/session/minecraft/hasJoined?username=steve_test&serverId=${encodeURIComponent(serverId)}`);
      assert.equal(joined.res.status, 200);
      const textures = decodeAndVerifyProfile(joined.json, state.base, metadata.signaturePublickey, uuid, username);
      assert.equal(textures.textures.SKIN.metadata.model, 'slim');

      const joinedExact = await api('GET', `/api/sessionserver/session/minecraft/hasJoined?username=${encodeURIComponent(username)}&serverId=${encodeURIComponent(serverId)}`);
      assert.equal(joinedExact.res.status, 200);

      const wrongServer = await api('GET', '/api/sessionserver/session/minecraft/hasJoined?username=steve_test&serverId=unknown-server');
      assert.equal(wrongServer.res.status, 204);
      const wrongUser = await api('GET', `/api/sessionserver/session/minecraft/hasJoined?username=Alex_Other&serverId=${encodeURIComponent(serverId)}`);
      assert.equal(wrongUser.res.status, 204);
    });

    await step('POST join returns 403 for invalid token, wrong profile or missing serverId', async () => {
      const badToken = await api('POST', '/api/sessionserver/session/minecraft/join', { accessToken: 'bad', selectedProfile: uuid, serverId: 's1' });
      assert.equal(badToken.res.status, 403);
      const wrongProfile = await api('POST', '/api/sessionserver/session/minecraft/join', { accessToken, selectedProfile: otherUuid, serverId: 's2' });
      assert.equal(wrongProfile.res.status, 403);
      const noServer = await api('POST', '/api/sessionserver/session/minecraft/join', { accessToken, selectedProfile: uuid });
      assert.equal(noServer.res.status, 403);
    });

    const webLegacySkin = makePng(64, 32, [205, 130, 55, 255]);
    let webCapeTexture = null;
    let legacySkinUrl = '';

    await step('web form POST /profile/skin uploads 64x32 classic skin and redirects with success message', async () => {
      const up = await postMultipart(
        '/profile/skin',
        [
          { name: 'file', filename: 'legacy.png', contentType: 'image/png', data: webLegacySkin },
          { name: 'model', value: 'classic' }
        ],
        { Cookie: webCookie }
      );
      assert.equal(up.res.status, 303);
      assert.equal(up.res.headers.get('location'), '/profile?updated=skin');
      const page = await fetch(state.base + '/profile?updated=skin', { headers: { Cookie: webCookie } });
      assert.equal(page.status, 200);
      assert.ok((await page.text()).includes('Скин успешно обновлён.'));

      const profile = await api('GET', `/api/sessionserver/session/minecraft/profile/${uuid}`);
      const textures = JSON.parse(Buffer.from(profile.json.properties[0].value, 'base64').toString('utf8'));
      assert.equal(textures.textures.SKIN.metadata.model, 'classic');
      legacySkinUrl = textures.textures.SKIN.url;
      const file = await fetch(legacySkinUrl);
      assert.equal(file.status, 200);
      assert.ok(Buffer.from(await file.arrayBuffer()).equals(webLegacySkin));
    });

    await step('web form POST /profile/cape uploads cape; invalid web uploads show Russian errors', async () => {
      webCapeTexture = makePng(64, 32, [15, 25, 35, 255]);
      const up = await postMultipart(
        '/profile/cape',
        [{ name: 'file', filename: 'cape2.png', contentType: 'image/png', data: webCapeTexture }],
        { Cookie: webCookie }
      );
      assert.equal(up.res.status, 303);
      assert.equal(up.res.headers.get('location'), '/profile?updated=cape');
      const page = await fetch(state.base + '/profile?updated=cape', { headers: { Cookie: webCookie } });
      assert.equal(page.status, 200);
      assert.ok((await page.text()).includes('Плащ успешно обновлён.'));

      const profile = await api('GET', `/api/sessionserver/session/minecraft/profile/${uuid}`);
      const textures = JSON.parse(Buffer.from(profile.json.properties[0].value, 'base64').toString('utf8'));
      const capeFile = await fetch(textures.textures.CAPE.url);
      assert.equal(capeFile.status, 200);
      assert.ok(Buffer.from(await capeFile.arrayBuffer()).equals(webCapeTexture));

      const badSkin = await postMultipart(
        '/profile/skin',
        [
          { name: 'file', filename: 'broken.png', contentType: 'image/png', data: Buffer.from('broken image data') },
          { name: 'model', value: 'classic' }
        ],
        { Cookie: webCookie }
      );
      assert.equal(badSkin.res.status, 400);
      assert.ok(badSkin.text.includes('Файл не является корректным PNG.'));
      assert.ok(!badSkin.text.includes('at Object.<anonymous>'));

      const badCape = await postMultipart(
        '/profile/cape',
        [{ name: 'file', filename: 'square.png', contentType: 'image/png', data: makePng(64, 64) }],
        { Cookie: webCookie }
      );
      assert.equal(badCape.res.status, 400);
      assert.ok(badCape.text.includes('Плащ должен быть PNG размером 64×32 пикселя.'));

      const still = await fetch(legacySkinUrl);
      assert.equal(still.status, 200);
      assert.ok(Buffer.from(await still.arrayBuffer()).equals(webLegacySkin));
    });

    await step('POST /profile/skin/delete removes SKIN from signed profile and deletes PNG (404)', async () => {
      const del = await fetch(state.base + '/profile/skin/delete', {
        method: 'POST',
        headers: { Cookie: webCookie },
        redirect: 'manual'
      });
      assert.equal(del.status, 303);
      assert.equal(del.headers.get('location'), '/profile?deleted=skin');
      const page = await fetch(state.base + '/profile?deleted=skin', { headers: { Cookie: webCookie } });
      assert.equal(page.status, 200);
      assert.ok((await page.text()).includes('Скин удалён.'));

      const profile = await api('GET', `/api/sessionserver/session/minecraft/profile/${uuid}?unsigned=false`);
      assert.equal(profile.res.status, 200);
      const textures = decodeAndVerifyProfile(profile.json, state.base, metadata.signaturePublickey, uuid, username);
      assert.equal('SKIN' in textures.textures, false);
      assert.ok(textures.textures.CAPE);
      assert.equal((await fetch(`${state.base}/textures/skins/${uuid}.png`)).status, 404);
      const cape = await fetch(textures.textures.CAPE.url);
      assert.equal(cape.status, 200);
      assert.ok(Buffer.from(await cape.arrayBuffer()).equals(webCapeTexture));
    });

    await step('restart reuses RSA keys and persists users, sessions and tokens', async () => {
      const keyBefore = metadata.signaturePublickey;
      await stopChild(proc.child);
      proc = null;

      const port2 = await getFreePort();
      proc = await launchServer(port2, dataDir);
      state.base = proc.base;

      const meta2 = await api('GET', '/api');
      assert.equal(meta2.res.status, 200);
      assert.equal(meta2.json.signaturePublickey, keyBefore);

      const valid = await api('POST', '/api/authserver/validate', { accessToken });
      assert.equal(valid.res.status, 204);

      const profile = await api('GET', `/api/sessionserver/session/minecraft/profile/${uuid}?unsigned=false`);
      assert.equal(profile.res.status, 200);
      const textures = decodeAndVerifyProfile(profile.json, state.base, meta2.json.signaturePublickey, uuid, username);
      assert.equal('SKIN' in textures.textures, false);
      assert.equal(textures.textures.CAPE.url, `${state.base}/textures/capes/${uuid}.png`);

      const login = await webForm('/login', { username: 'STEVE_TEST', password });
      assert.equal(login.res.status, 303);
      assert.equal(login.res.headers.get('location'), '/profile');
      assert.ok(extractSessionCookie(login.res));
    });

    console.log('ALL TESTS PASSED');
    console.log(`${state.passed} checks passed.`);
  } catch (err) {
    console.error('TESTS FAILED');
    console.error(err && err.stack ? err.stack : err);
    if (proc && typeof proc.logs === 'function') {
      console.error('--- server log ---');
      console.error(proc.logs());
    }
    process.exitCode = 1;
  } finally {
    if (proc && proc.child) await stopChild(proc.child);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => {
  console.error('TESTS FAILED');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
