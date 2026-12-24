# Zenithie Launcher

Самодостаточный сервер аккаунтов, скинов и плащей для **Zenithie Launcher** и Minecraft. Аналог ely.by: сайт с регистрацией и личным кабинетом, Yggdrasil-совместимый API и метаданные для `authlib-injector`. Работает на чистом Node.js — **без npm-зависимостей** и установки пакетов.

## Возможности

- Регистрация и вход на сайте, cookie-сессия (`HttpOnly`, `SameSite=Lax`), пароли хранятся как `scrypt`-хеш со случайной солью.
- Yggdrasil-подобный API: `authenticate`, `refresh`, `validate`, `invalidate`, `signout`, `join`, `hasJoined`, профиль с текстурами и загрузка скина через `PUT`.
- Скины PNG `64×64` или `64×32`, модели `classic` и `slim`; плащи PNG `64×32`.
- Текстуры профиля подписываются RSA-SHA1 (PKCS#1 v1.5); публичный ключ отдаётся в метаданных `authlib-injector`.
- 2D-предпросмотр скина на `<canvas>` прямо в браузере, без внешних CDN и библиотек.
- Все данные — в `data/`: `db.json`, `keys.json`, `textures/skins`, `textures/capes`. Файлы записываются атомарно.

## Быстрый старт

Требуется Node.js 18+ (проверено на Node.js v26). Установка зависимостей не нужна.

```bat
start.cmd
```

или из терминала:

```bat
node server.js
```

После запуска:

- сайт: <http://localhost:8090/>
- API-root для лаунчера: `http://localhost:8090/api`
- метаданные `authlib-injector`: <http://localhost:8090/api>

Сервер слушает `0.0.0.0:8090` и доступен в локальной сети по IP компьютера.

### Переменные окружения

| Переменная | По умолчанию | Назначение |
| --- | --- | --- |
| `PORT` | `8090` | Порт HTTP-сервера. |
| `HOST` | `0.0.0.0` | Интерфейс прослушивания. |
| `DATA_DIR` | `./data` рядом с `server.js` | Папка для `db.json`, `keys.json` и текстур. |
| `PUBLIC_ORIGIN` | не задан | Внешний адрес вида `https://auth.example.com`, который подставляется в URL текстур. Если не задан, берётся `Host` из запроса (например, `http://localhost:8090`). |
| `SKIN_DOMAINS` | `localhost,127.0.0.1` | Домены, перечисленные в `skinDomains` метаданных. Через запятую. |
| `COOKIE_SECURE` | не задан | Значение `1` добавляет флаг `Secure` cookie (используйте при работе через HTTPS). |

Пример запуска на другом порту:

```bat
set PORT=8095
node server.js
```

## Подключение Zenithie Launcher

1. Зарегистрируйтесь на сайте и войдите в профиль.
2. Загрузите скин (и при желании плащ) в личном кабинете.
3. Укажите в лаунчере / `authlib-injector` API-root:

   ```text
   http://localhost:8090/api
   ```

   Если лаунчер запускается на другом устройстве, замените `localhost` на IP или доменное имя компьютера с сервером. Для `authlib-injector` в аргументах JVM это выглядит так:

   ```text
   -javaagent:authlib-injector.jar=http://localhost:8090/api
   ```

4. Войдите в лаунчере логином и паролем от аккаунта Zenithie Launcher.

При первом подключении `authlib-injector` запрашивает `GET /api`, получает публичный ключ и `skinDomains`, затем проверяет подпись текстур. Если игра идёт не через `localhost`/`127.0.0.1`, добавьте её домен или IP в `SKIN_DOMAINS`, иначе загрузка текстур может быть отклонена:

```bat
set SKIN_DOMAINS=localhost,127.0.0.1,192.168.1.50,auth.example.com
node server.js
```

Для публичного доступа рекомендуется поставить сервер за HTTPS-реверс-прокси и задать `PUBLIC_ORIGIN=https://auth.example.com` (а также `COOKIE_SECURE=1`).

## Сайт

| Метод | Путь | Описание |
| --- | --- | --- |
| `GET` | `/` | Лендинг в стиле ely.by (белая тема, бренд Zenithie Launcher): одиночная игра, игра с друзьями, владельцы серверов, преимущества, CTA. |
| `GET` | `/skins` | Публичный каталог скинов: поиск по нику (`?q=`), сортировка (`?sort=new|name`), страницы (`?page=`). |
| `GET` | `/downloads` | Загрузки: authlib-injector, ручное подключение и API-root. |
| `GET` | `/servers` | Для владельцев серверов: возможности, API-root и таблица эндпоинтов. |
| `GET` | `/faq` | Частые вопросы и ответы. |
| `GET`, `POST` | `/register` | Регистрация: `username`, `password`, `password2`. Имя: `^[A-Za-z0-9_]{3,16}$`, пароль от 6 символов. После успеха создаётся cookie-сессия и выполняется редирект на `/profile`. |
| `GET`, `POST` | `/login` | Вход: `username`, `password`. Имя нечувствительно к регистру. |
| `POST` | `/logout` | Выход, сессия удаляется. |
| `GET` | `/profile` | Личный кабинет (только после входа): имя, UUID, 2D-предпросмотр скина, формы загрузки. |
| `POST` | `/profile/skin` | `multipart/form-data`: `file` (PNG), `model` (`classic` или `slim`). |
| `POST` | `/profile/cape` | `multipart/form-data`: `file` (PNG `64×32`). |
| `POST` | `/profile/skin/delete` | Удаляет файл скина из профиля. |

Проверка PNG: сигнатура PNG, первый чанк `IHDR`, размеры `64×64`/`64×32` для скина и `64×32` для плаща. Максимальный размер файла — 1 МБ. Ошибки показываются по-русски, стектрейсы в ответы не попадают.

## Yggdrasil API

Базовый путь: `/api`. Ответы — JSON, ошибки в формате `{"error":"...","errorMessage":"..."}`.

| Метод | Путь | Описание |
| --- | --- | --- |
| `GET` | `/api`, `/api/` | Метаданные `authlib-injector`: `meta`, `skinDomains`, `signaturePublickey`. |
| `GET` | `/api/skins` | Публичный каталог скинов (JSON): `?q=`, `?sort=new|name`, `?page=`, `?perPage=` → `{page, perPage, pages, total, query, sort, skins:[{id,name,model,updatedAt,skinUrl,capeUrl}]}`. |
| `POST` | `/api/authserver/authenticate` | `{username, password, clientToken?, requestUser?, agent?}` → `200` с `accessToken`, `clientToken`, `availableProfiles`, `selectedProfile`, `user`. Неверные данные → `403 ForbiddenOperationException` / `Invalid credentials.` |
| `POST` | `/api/authserver/refresh` | `{accessToken, clientToken?, requestUser?}` → `200` с новым `accessToken`. Невалидный токен → `403` / `Invalid token.` |
| `POST` | `/api/authserver/validate` | `{accessToken, clientToken?}` → `204` или `403`. |
| `POST` | `/api/authserver/invalidate` | `{accessToken, clientToken?}` → `204`. |
| `POST` | `/api/authserver/signout` | `{username, password}` → `204`, инвалидирует все токены пользователя. |
| `POST` | `/api/sessionserver/session/minecraft/join` | `{accessToken, selectedProfile, serverId}` → `204` или `403`. |
| `GET` | `/api/sessionserver/session/minecraft/hasJoined?username=&serverId=` | `200` с профилем и подписанными текстурами или `204`. |
| `GET` | `/api/sessionserver/session/minecraft/profile/{uuid}` | `200` с `{id, name, properties}` или `204`, если профиля нет. Подпись всегда присутствует (в том числе при `unsigned=false`). |
| `PUT` | `/api/sessionserver/session/minecraft/profile/{uuid}/skin` | `Authorization: Bearer <accessToken>`, `multipart/form-data`: `file`, `model`, опционально `cape` → `204`. Чужой/неверный токен → `403`, неверный PNG/модель → `400`. |

UUID профиля — 32 hex-символа без дефисов (UUID v4). Имя пользователя при входе нечувствительно к регистру, в ответах возвращается в том виде, в каком было задано при регистрации.

### Формат текстур

`properties[0]` профиля:

```json
{
  "name": "textures",
  "value": "<base64 от UTF-8 JSON>",
  "signature": "<base64 RSA-SHA1 PKCS#1 v1.5 подпись строки value>"
}
```

После декодирования `value`:

```json
{
  "timestamp": 1760000000000,
  "profileId": "<uuid32>",
  "profileName": "Steve_Example",
  "textures": {
    "SKIN": {
      "url": "http://localhost:8090/textures/skins/<uuid32>.png",
      "metadata": { "model": "slim" }
    },
    "CAPE": {
      "url": "http://localhost:8090/textures/capes/<uuid32>.png"
    }
  }
}
```

`SKIN` добавляется только при наличии файла скина, `CAPE` — только при наличии плаща. Подпись вычисляется как `crypto.sign('sha1', Buffer.from(value, 'utf8'), privateKey)`, где `value` — уже закодированная base64-строка.

### Примеры запросов

```bat
curl -X POST http://localhost:8090/api/authserver/authenticate ^
  -H "Content-Type: application/json" ^
  -d "{\"username\":\"Steve_Example\",\"password\":\"secret123\",\"clientToken\":\"my-launcher\",\"requestUser\":true}"
```

```bat
curl -X PUT http://localhost:8090/api/sessionserver/session/minecraft/profile/<uuid>/skin ^
  -H "Authorization: Bearer <accessToken>" ^
  -F "model=slim" ^
  -F "file=@skin.png" ^
  -F "cape=@cape.png"
```

```text
GET http://localhost:8090/api/sessionserver/session/minecraft/profile/<uuid>?unsigned=false
GET http://localhost:8090/textures/skins/<uuid>.png
```

## Хранение данных

```
data/
  db.json              пользователи, токены, веб-сессии
  keys.json            RSA-2048: privateKey (PKCS#8 PEM), publicKey (SPKI PEM)
  textures/
    skins/<uuid>.png
    capes/<uuid>.png
```

- `keys.json` создаётся при первом запуске через `crypto.generateKeyPairSync('rsa', { modulusLength: 2048, ... })` и затем переиспользуется. **Не удаляйте и не меняйте его без необходимости**: после замены ключа старые подписи перестанут проверяться, а `authlib-injector` может закешировать публичный ключ.
- `db.json` и `keys.json` записываются атомарно: временный файл в той же папке, `fsync`, затем переименование.
- Пароли не хранятся в открытом виде: `scrypt` (`N=16384, r=8, p=1`, 64 байта) со случайной 16-байтовой солью.
- Токены доступа и веб-сессии — случайные значения из `crypto.randomBytes`. Веб-сессия живёт 30 дней, сессия `join` для `hasJoined` — 5 минут.
- Для резервной копии достаточно скопировать папку `data/` при остановленном сервере.

## Тесты

```bat
node test/api.test.js
```

Тест сам запускает `server.js` на свободном порту с временной папкой `DATA_DIR`, поэтому не затрагивает рабочие `data/` и не требует останавливать запущенный сервер на 8090. Проверяются регистрация и вход через веб-формы, `authenticate`, неверный пароль, `refresh`, `validate`, `invalidate`, `signout`, загрузка скина и плаща, подпись текстур через `crypto.verify`, отдача PNG, `join`/`hasJoined`, регистронезависимость, веб-загрузка и удаление скина, перезапуск с сохранением ключей и токенов.

Успешный запуск завершается строкой `ALL TESTS PASSED` и кодом `0`; при ошибке выводится причина и код возврата ненулевой.

## Структура проекта

```
zenithie-launcher-site/
  server.js          HTTP-сервер, API, сайт, хранение
  start.cmd          запуск для Windows
  README.md          эта инструкция
  public/
    style.css        оформление сайта
    app.js           2D-предпросмотр скина и копирование API-root
    favicon.svg      иконка
  test/
    api.test.js      интеграционные тесты
  data/              создаётся при первом запуске
```

## Безопасность и ограничения

- Это самостоятельный локальный/приватный аккаунт-сервис, а не федеративный сервис. Он не связан с Mojang/Microsoft и не поддерживает вход по Microsoft-аккаунту.
- Встроенного HTTPS нет: для доступа из интернета используйте обратный прокси с TLS.
- Не запускайте несколько экземпляров сервера с одной и той же папкой `DATA_DIR`: запись в `db.json` рассчитана на один процесс.
- При утере `data/keys.json` подписи перестанут совпадать с закешированным ключом; при утере `data/db.json` пропадут аккаунты и токены.
- Не публикуйте папку `data/` в открытый доступ.
