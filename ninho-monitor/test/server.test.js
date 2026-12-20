import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { after, before, test } from 'node:test';
import { WebSocket } from 'ws';
import { createNinhoServer, hostAndOriginAreAllowed, makePairingCode } from '../server.js';
import qrcode from 'qrcode-generator';
import { createPairingUrl, readPairingCodeFromFragment } from '../public/pairing.js';
import { isPictureInPictureActive, supportsPictureInPicture, togglePictureInPicture } from '../public/picture-in-picture.js';
import { isFullscreen, supportsFullscreen, toggleFullscreen } from '../public/fullscreen.js';
import { createSignalInbox } from '../public/signal-inbox.js';
import { createCameraMediaConstraints } from '../public/camera-media.js';
import {
  forgetPairingToken,
  isValidPairingToken,
  loadPairingToken,
  savePairingToken
} from '../public/persistent-pairing.js';
import {
  canUseLocalNotifications,
  getLocalNotificationAvailabilityMessage,
  motionThresholdForSensitivity,
  requestLocalNotificationPermission,
  showLocalNotification
} from '../public/local-notifications.js';

const app = createNinhoServer({
  env: {
    NODE_ENV: 'test',
    ALLOWED_HOSTS: 'localhost,127.0.0.1',
    TURN_SECRET: '',
    TURN_URLS: '',
    TURN_CREDENTIAL_TTL_SECONDS: '3600'
  }
});
let address;

before(async () => {
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  address = app.server.address();
});

test('Picture-in-Picture detects standard and WebKit video APIs and reports unsupported browsers', async () => {
  const calls = [];
  const video = {
    requestPictureInPicture: async () => {
      calls.push('enter-standard');
      standardDocument.pictureInPictureElement = video;
    }
  };
  const standardDocument = {
    pictureInPictureEnabled: true,
    pictureInPictureElement: null,
    exitPictureInPicture: async () => {
      calls.push('exit-standard');
      standardDocument.pictureInPictureElement = null;
    }
  };

  assert.equal(supportsPictureInPicture(video, standardDocument), true);
  assert.equal(await togglePictureInPicture(video, standardDocument), true);
  assert.equal(isPictureInPictureActive(video, standardDocument), true);
  assert.equal(await togglePictureInPicture(video, standardDocument), false);
  assert.equal(isPictureInPictureActive(video, standardDocument), false);

  const webkitVideo = {
    webkitPresentationMode: 'inline',
    webkitSupportsPresentationMode: mode => mode === 'picture-in-picture',
    webkitSetPresentationMode(mode) {
      webkitVideo.webkitPresentationMode = mode;
      calls.push(mode);
    }
  };
  const webkitDocument = {};
  assert.equal(supportsPictureInPicture(webkitVideo, webkitDocument), true);
  assert.equal(await togglePictureInPicture(webkitVideo, webkitDocument), true);
  assert.equal(isPictureInPictureActive(webkitVideo, webkitDocument), true);
  assert.equal(await togglePictureInPicture(webkitVideo, webkitDocument), false);
  assert.deepEqual(calls, ['enter-standard', 'exit-standard', 'picture-in-picture', 'inline']);

  assert.equal(supportsPictureInPicture({}, {}), false);
  await assert.rejects(() => togglePictureInPicture({}, {}), /não oferece mini janela/);
});

test('fullscreen uses standard and WebKit video APIs and rejects unsupported browsers', async () => {
  const video = {};
  const container = {
    async requestFullscreen() {
      documentObject.fullscreenElement = container;
    }
  };
  const documentObject = {
    fullscreenEnabled: true,
    fullscreenElement: null,
    async exitFullscreen() {
      documentObject.fullscreenElement = null;
    }
  };
  assert.equal(supportsFullscreen(video, container, documentObject), true);
  assert.equal(await toggleFullscreen(video, container, documentObject), true);
  assert.equal(isFullscreen(video, container, documentObject), true);
  assert.equal(await toggleFullscreen(video, container, documentObject), false);
  assert.equal(isFullscreen(video, container, documentObject), false);

  const webkitVideo = {
    webkitSupportsFullscreen: true,
    webkitDisplayingFullscreen: false,
    webkitEnterFullscreen() {
      webkitVideo.webkitDisplayingFullscreen = true;
    },
    webkitExitFullscreen() {
      webkitVideo.webkitDisplayingFullscreen = false;
    }
  };
  assert.equal(supportsFullscreen(webkitVideo, {}, {}), true);
  assert.equal(await toggleFullscreen(webkitVideo, {}, {}), true);
  assert.equal(isFullscreen(webkitVideo, {}, {}), true);
  assert.equal(await toggleFullscreen(webkitVideo, {}, {}), false);
  assert.equal(supportsFullscreen({}, {}, {}), false);
  await assert.rejects(() => toggleFullscreen({}, {}, {}), /não oferece tela cheia/);
});

test('persistent pairing tokens are validated and saved only in browser storage', () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
  const token = Buffer.alloc(32, 7).toString('base64url');
  assert.equal(isValidPairingToken(token), true);
  assert.equal(isValidPairingToken('not-a-token'), false);
  savePairingToken(storage, token);
  assert.equal(loadPairingToken(storage), token);
  forgetPairingToken(storage);
  assert.equal(loadPairingToken(storage), null);
  assert.throws(() => savePairingToken(storage, 'invalid'), /inválida/);
});

test('local notifications require secure context and support service-worker or page notification APIs', async () => {
  let permissionRequests = 0;
  const windowObject = {
    isSecureContext: true,
    Notification: {
      permission: 'default',
      async requestPermission() {
        permissionRequests += 1;
        this.permission = 'granted';
        return this.permission;
      }
    }
  };
  const calls = [];
  const navigatorObject = {
    serviceWorker: {
      ready: Promise.resolve({
        async showNotification(title, options) {
          calls.push({ title, options });
        }
      })
    }
  };

  assert.equal(canUseLocalNotifications(windowObject, navigatorObject), true);
  assert.equal(canUseLocalNotifications({ ...windowObject, isSecureContext: false }, navigatorObject), false);
  assert.equal(canUseLocalNotifications(windowObject, {}), false);
  assert.match(getLocalNotificationAvailabilityMessage({ ...windowObject, isSecureContext: false }, navigatorObject), /HTTPS/);
  assert.match(getLocalNotificationAvailabilityMessage(
    { isSecureContext: true },
    {}
  ), /alertas na página/);
  assert.match(getLocalNotificationAvailabilityMessage(
    { isSecureContext: true },
    { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }
  ), /Tela de Início/);
  assert.equal(await requestLocalNotificationPermission(windowObject, navigatorObject), 'granted');
  assert.equal(permissionRequests, 1);
  await showLocalNotification(navigatorObject, 'Movimento observado', 'O monitor percebeu movimento.', 'ninho-movimento');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.tag, 'ninho-movimento');
  assert.equal(calls[0].options.data.url, '/');

  const nativeNotifications = [];
  class NativeNotification {
    constructor(title, options) {
      nativeNotifications.push({ title, options });
    }
    static permission = 'granted';
    static requestPermission = async () => 'granted';
  }
  assert.equal(canUseLocalNotifications(
    { isSecureContext: true, Notification: NativeNotification },
    {}
  ), true);
  await showLocalNotification(
    { serviceWorker: undefined },
    'Movimento observado',
    'Mudança de imagem.',
    'ninho-movimento',
    { Notification: NativeNotification }
  );
  assert.equal(nativeNotifications.length, 1);
  assert.equal(nativeNotifications[0].title, 'Movimento observado');
  await assert.rejects(() => showLocalNotification(
    {},
    'Alerta',
    'Teste',
    'test',
    { Notification: undefined }
  ), /não permite mostrar notificações/);

  await assert.rejects(() => requestLocalNotificationPermission(
    { ...windowObject, isSecureContext: false },
    navigatorObject
  ), /contexto/);
  await assert.rejects(() => showLocalNotification(
    { serviceWorker: { ready: Promise.resolve({}) } },
    'Alerta',
    'Teste',
    'test',
    { Notification: undefined }
  ), /não permite mostrar notificações/);
});

test('motion sensitivity lowers the detection threshold and clamps to the supported range', () => {
  assert.equal(motionThresholdForSensitivity(1), 22);
  assert.equal(motionThresholdForSensitivity(10), 4);
  assert.equal(motionThresholdForSensitivity(0), motionThresholdForSensitivity(1));
  assert.equal(motionThresholdForSensitivity(11), motionThresholdForSensitivity(10));
  assert.throws(() => motionThresholdForSensitivity('invalid'), /numérica/);
});

test('camera capture prefers microphone audio without echo, noise, or automatic gain filtering', () => {
  const defaults = createCameraMediaConstraints();
  assert.deepEqual(defaults.audio, {
    echoCancellation: { ideal: false },
    noiseSuppression: { ideal: false },
    autoGainControl: { ideal: false }
  });
  assert.equal(defaults.video.facingMode, 'environment');

  const selected = createCameraMediaConstraints({
    cameraDeviceId: 'camera-1',
    microphoneDeviceId: 'microphone-1',
    cameraFacing: 'user'
  });
  assert.deepEqual(selected.audio.deviceId, { exact: 'microphone-1' });
  assert.deepEqual(selected.video.deviceId, { exact: 'camera-1' });
  assert.equal(selected.video.facingMode, undefined);
});

after(() => app.close());

function connect() {
  return new Promise((resolve, reject) => {
    const url = `ws://127.0.0.1:${address.port}/signal`;
    const ws = new WebSocket(url, { origin: `http://127.0.0.1:${address.port}` });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextMessage(ws) {
  return new Promise((resolve, reject) => {
    const onMessage = data => {
      cleanup();
      resolve(JSON.parse(data.toString()));
    };
    const onError = error => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

function nextMessages(ws, count) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const onMessage = data => {
      messages.push(JSON.parse(data.toString()));
      if (messages.length === count) {
        cleanup();
        resolve(messages);
      }
    };
    const onError = error => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

function getWithHeaders(port, headers) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path: '/', headers }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
}

test('pairing code carries 192 random bits in a URL-safe 32-character token', () => {
  const code = makePairingCode();
  assert.match(code, /^[A-Za-z0-9_-]{32}$/);
  assert.notEqual(makePairingCode(), code);
});

test('pairing URL keeps its bearer code in a validated, local fragment and creates a QR payload', async () => {
  const code = makePairingCode();
  const link = createPairingUrl('https://ninho.example.com', code);
  const url = new URL(link);
  assert.equal(url.origin, 'https://ninho.example.com');
  assert.equal(url.pathname, '/');
  assert.equal(url.search, '');
  assert.equal(readPairingCodeFromFragment(url.hash), code);
  assert.equal(readPairingCodeFromFragment('#join=invalid'), null);
  assert.throws(() => createPairingUrl('javascript:alert(1)', code), /Origem/);
  assert.throws(() => createPairingUrl('https://ninho.example.com', 'short'), /Código/);

  const qr = qrcode(0, 'M');
  qr.addData(link, 'Byte');
  qr.make();
  assert.ok(qr.getModuleCount() >= 21);
  assert.equal(qr.isDark(0, 0), true);

  const response = await fetch(`http://127.0.0.1:${address.port}/vendor/qrcode.mjs`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /javascript/);
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  assert.match(await response.text(), /export default qrcode/);

  const pipModule = await fetch(`http://127.0.0.1:${address.port}/picture-in-picture.js`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  });
  assert.equal(pipModule.status, 200);
  assert.match(pipModule.headers.get('content-type'), /javascript/);
  assert.match(await pipModule.text(), /requestPictureInPicture/);
});

test('monitor buffers offer before joined and early ICE until its peer connection is initialized', async () => {
  const inbox = createSignalInbox();
  const delivered = [];
  const handle = async signal => delivered.push(signal.type);

  inbox.receive({ type: 'offer' }, handle);
  inbox.receive({ type: 'candidate' }, handle);
  assert.deepEqual(delivered, []);

  await inbox.flush(handle);
  assert.deepEqual(delivered, ['offer', 'candidate']);

  await inbox.receive({ type: 'candidate' }, handle);
  assert.deepEqual(delivered, ['offer', 'candidate', 'candidate']);
  inbox.clear();
  inbox.receive({ type: 'candidate' }, handle);
  inbox.receive({ type: 'offer' }, handle);
  await inbox.flush(handle);
  assert.deepEqual(delivered, ['offer', 'candidate', 'candidate', 'candidate', 'offer']);
  inbox.clear();
  inbox.receive({ type: 'answer' }, handle);
  assert.deepEqual(delivered, ['offer', 'candidate', 'candidate', 'candidate', 'offer']);
});

test('same-origin host validation rejects mismatched and malformed origins', () => {
  const allowedHosts = new Set(['ninho.example.com']);
  const request = origin => ({ headers: { host: 'ninho.example.com', origin } });
  assert.equal(hostAndOriginAreAllowed(request('https://ninho.example.com'), allowedHosts, true), true);
  assert.equal(hostAndOriginAreAllowed(request('https://attacker.example'), allowedHosts, true), false);
  assert.equal(hostAndOriginAreAllowed(request('null'), allowedHosts, true), false);
  assert.equal(hostAndOriginAreAllowed({ headers: { host: 'attacker.example', origin: 'https://attacker.example' } }, allowedHosts), false);
  assert.equal(hostAndOriginAreAllowed({ headers: { host: 'ninho.example.com' } }, allowedHosts), true);
  assert.equal(hostAndOriginAreAllowed({ headers: { host: 'ninho.example.com' } }, allowedHosts, true), false);
});

test('Render external hostname is allowed exactly and never as a wildcard', async () => {
  assert.throws(() => createNinhoServer({
    env: { ALLOWED_HOSTS: 'localhost', RENDER_EXTERNAL_HOSTNAME: '*.onrender.com' }
  }), /Hostname inválido/);
  assert.throws(() => createNinhoServer({
    env: { ALLOWED_HOSTS: 'localhost', RENDER_EXTERNAL_HOSTNAME: 'https://ninho.onrender.com/path' }
  }), /Hostname inválido/);

  const renderApp = createNinhoServer({
    env: { ALLOWED_HOSTS: 'localhost', RENDER_EXTERNAL_HOSTNAME: 'ninho.onrender.com' }
  });
  await new Promise(resolve => renderApp.server.listen(0, '127.0.0.1', resolve));
  const port = renderApp.server.address().port;
  try {
    const accepted = await getWithHeaders(port, {
      host: 'ninho.onrender.com',
      origin: 'https://ninho.onrender.com'
    });
    assert.equal(accepted, 200);

    const rejected = await getWithHeaders(port, {
      host: 'sub.ninho.onrender.com',
      origin: 'https://sub.ninho.onrender.com'
    });
    assert.equal(rejected, 403);
  } finally {
    renderApp.close();
  }
});

test('WebSocket upgrade rejects a cross-origin browser request', async () => {
  const status = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${address.port}/signal`, {
      origin: 'https://attacker.example'
    });
    ws.once('unexpected-response', (_request, response) => resolve(response.statusCode));
    ws.once('error', () => {});
    setTimeout(() => reject(new Error('WebSocket origin check timed out')), 2000).unref();
  });
  assert.equal(status, 403);
});

test('HTTP serves the app, refreshes the static cache, and never caches ICE configuration', async () => {
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const home = await fetch(baseUrl, { headers: { Host: `127.0.0.1:${address.port}` } });
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('set-cookie'), null);
  const homeSource = await home.text();
  assert.match(homeSource, /Permitir notificações locais/);
  assert.match(homeSource, /GEGCamera/);
  assert.match(homeSource, /Safari do iPhone/);
  assert.match(homeSource, /id="theme-toggle"/);
  assert.match(homeSource, /id="saved-pairing-card"/);
  assert.match(homeSource, /Alerta de choro indisponível/);
  assert.match(homeSource, /Nível de áudio \(não é choro\)/);
  assert.match(homeSource, /microphone-level/);
  assert.match(homeSource, /alternar de app ou bloquear a tela/);

  const appSource = await (await fetch(`${baseUrl}/app.js`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  })).text();
  assert.match(appSource, /visibilitychange/);
  assert.doesNotMatch(appSource, /pagehide['"]\s*,\s*closeSession/);
  const persistentPairingSource = await (await fetch(`${baseUrl}/persistent-pairing.js`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  })).text();
  assert.match(persistentPairingSource, /gegcamera-pair-token-v1/);
  const fullscreenSource = await (await fetch(`${baseUrl}/fullscreen.js`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  })).text();
  assert.match(fullscreenSource, /webkitEnterFullscreen/);

  const styles = await fetch(`${baseUrl}/styles.css`, { headers: { Host: `127.0.0.1:${address.port}` } });
  assert.equal(styles.status, 200);
  const stylesSource = await styles.text();
  assert.match(stylesSource, /--color-butter:\s*#ffe9a8/);
  assert.match(stylesSource, /data-theme="night"/);
  assert.match(stylesSource, /prefers-reduced-motion:\s*reduce/);

  const manifest = await fetch(`${baseUrl}/manifest.webmanifest`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  });
  assert.equal(manifest.status, 200);
  assert.equal((await manifest.json()).short_name, 'GEGCamera');

  const serviceWorker = await fetch(`${baseUrl}/sw.js`, { headers: { Host: `127.0.0.1:${address.port}` } });
  assert.equal(serviceWorker.status, 200);
  const serviceWorkerSource = await serviceWorker.text();
  const cacheVersion = serviceWorkerSource.match(/const CACHE_NAME = '([^']+)'/)?.[1];
  assert.match(cacheVersion, /^gegcamera-static-v\d+$/);
  assert.match(serviceWorkerSource, /camera-media\.js/);
  assert.match(serviceWorkerSource, /persistent-pairing\.js/);
  assert.match(serviceWorkerSource, /nursery-room\.svg/);
  assert.match(serviceWorkerSource, /notificationclick/);

  const nursery = await fetch(`${baseUrl}/nursery-room.svg`, { headers: { Host: `127.0.0.1:${address.port}` } });
  assert.equal(nursery.status, 200);
  assert.match(nursery.headers.get('content-type'), /image\/svg\+xml/);

  const notifications = await fetch(`${baseUrl}/local-notifications.js`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  });
  assert.equal(notifications.status, 200);
  assert.match(await notifications.text(), /showNotification/);

  const capture = await fetch(`${baseUrl}/camera-media.js`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  });
  assert.equal(capture.status, 200);
  assert.match(await capture.text(), /noiseSuppression/);

  const health = await fetch(`${baseUrl}/healthz`, { headers: { Host: `127.0.0.1:${address.port}` } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store, private');
  assert.deepEqual(await health.json(), { status: 'ok' });
  const containerHealth = await fetch(`${baseUrl}/healthz`, {
    headers: { Host: 'unlisted.example' }
  });
  assert.equal(containerHealth.status, 200);
  assert.deepEqual(await containerHealth.json(), { status: 'ok' });

  const ice = await fetch(`${baseUrl}/api/ice`, { headers: { Host: `127.0.0.1:${address.port}` } });
  assert.equal(ice.status, 200);
  assert.match(ice.headers.get('cache-control'), /no-store/);
  assert.equal((await ice.json()).iceServers[0].urls[0], 'stun:stun.l.google.com:19302');

  const requests = await Promise.all(Array.from({ length: 12 }, () => fetch(`${baseUrl}/api/ice`, {
    headers: { Host: `127.0.0.1:${address.port}` }
  })));
  assert.ok(requests.some(response => response.status === 429));
});

test('TURN credentials are temporary and secret-bearing URLs are rejected', async () => {
  const secret = 'a-test-secret-longer-than-thirty-two-characters';
  assert.throws(() => createNinhoServer({
    env: {
      ALLOWED_HOSTS: '127.0.0.1',
      TURN_SECRET: secret,
      TURN_URLS: 'turn:user:password@turn.example.com:3478'
    }
  }), /sem credenciais embutidas/);

  const turnApp = createNinhoServer({
    env: {
      ALLOWED_HOSTS: '127.0.0.1',
      TURN_SECRET: secret,
      TURN_URLS: 'turn:turn.example.com:3478?transport=udp'
    }
  });
  await new Promise(resolve => turnApp.server.listen(0, '127.0.0.1', resolve));
  const port = turnApp.server.address().port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/ice`, {
      headers: { Host: `127.0.0.1:${port}` }
    });
    const configuration = await response.json();
    const turn = configuration.iceServers.find(server => server.username);
    assert.ok(turn);
    assert.match(turn.username, /^\d+:ninho$/);
    assert.equal(typeof turn.credential, 'string');
    assert.equal(turn.credentialType, 'password');
    assert.equal(JSON.stringify(configuration).includes(secret), false);
  } finally {
    turnApp.close();
  }
});

test('pairing is single-use and relays the complete offer/answer/ICE signaling flow only to its peer', async () => {
  const camera = await connect();
  const createdPromise = nextMessage(camera);
  camera.send(JSON.stringify({ type: 'create' }));
  const created = await createdPromise;
  assert.equal(created.type, 'created');
  assert.equal(created.expiresInSeconds, 120);

  const monitor = await connect();
  const connectedPromise = nextMessage(camera);
  const joinedPromise = nextMessage(monitor);
  monitor.send(JSON.stringify({ type: 'join', code: created.code }));
  assert.equal((await joinedPromise).type, 'joined');
  assert.equal((await connectedPromise).type, 'peer-connected');

  const offerSdp = `v=0\r\n${'a=candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host\r\n'.repeat(110)}`;
  assert.ok(offerSdp.length > 6000);
  assert.ok(offerSdp.length < 7600);
  const forwardedPromise = nextMessage(monitor);
  camera.send(JSON.stringify({ type: 'signal', data: { type: 'offer', sdp: offerSdp } }));
  assert.deepEqual(await forwardedPromise, {
    type: 'signal',
    data: { type: 'offer', sdp: offerSdp }
  });

  const answerPromise = nextMessage(camera);
  monitor.send(JSON.stringify({ type: 'signal', data: { type: 'answer', sdp: 'v=0\r\n' } }));
  assert.deepEqual(await answerPromise, {
    type: 'signal',
    data: { type: 'answer', sdp: 'v=0\r\n' }
  });

  const candidateFromCamera = {
    candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 50000 typ host',
    sdpMid: '0',
    sdpMLineIndex: 0,
    usernameFragment: 'abcd'
  };
  const candidateFromMonitor = {
    candidate: 'candidate:2 1 UDP 2122252543 192.0.2.2 50001 typ host',
    sdpMid: '0',
    sdpMLineIndex: 0,
    usernameFragment: 'efgh'
  };
  const monitorCandidatePromise = nextMessage(monitor);
  camera.send(JSON.stringify({ type: 'signal', data: { type: 'candidate', candidate: candidateFromCamera } }));
  assert.deepEqual(await monitorCandidatePromise, {
    type: 'signal',
    data: { type: 'candidate', candidate: candidateFromCamera }
  });

  const cameraCandidatePromise = nextMessage(camera);
  monitor.send(JSON.stringify({ type: 'signal', data: { type: 'candidate', candidate: candidateFromMonitor } }));
  assert.deepEqual(await cameraCandidatePromise, {
    type: 'signal',
    data: { type: 'candidate', candidate: candidateFromMonitor }
  });

  const oversizedSdp = `v=0\r\n${'x'.repeat(7596)}`;
  assert.equal(oversizedSdp.length, 7601);
  const oversizedErrorPromise = nextMessage(camera);
  camera.send(JSON.stringify({ type: 'signal', data: { type: 'offer', sdp: oversizedSdp } }));
  assert.deepEqual(await oversizedErrorPromise, {
    type: 'error',
    message: 'Descrição SDP excede o limite de 7600 caracteres.'
  });

  const invalidActionPromise = nextMessage(camera);
  camera.send(JSON.stringify({ type: 'restart' }));
  assert.deepEqual(await invalidActionPromise, {
    type: 'error',
    message: 'Ação não permitida.'
  });

  const replay = await connect();
  const rejectedPromise = nextMessage(replay);
  replay.send(JSON.stringify({ type: 'join', code: created.code }));
  assert.equal((await rejectedPromise).type, 'error');

  for (const ws of [camera, monitor, replay]) ws.close();
});

test('a persistent pairing resumes after either signaling socket disconnects without closing its peer', async () => {
  const camera = await connect();
  const createdPromise = nextMessage(camera);
  camera.send(JSON.stringify({ type: 'create' }));
  const created = await createdPromise;

  const monitor = await connect();
  const cameraConnectedPromise = nextMessage(camera);
  const joinedPromise = nextMessage(monitor);
  monitor.send(JSON.stringify({ type: 'join', code: created.code }));
  const joined = await joinedPromise;
  const initialCameraPeer = await cameraConnectedPromise;
  assert.equal(joined.type, 'joined');
  assert.match(joined.pairingToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(initialCameraPeer.pairingToken, joined.pairingToken);

  const monitorDisconnected = nextMessage(camera);
  monitor.close();
  assert.deepEqual(await monitorDisconnected, { type: 'peer-disconnected' });
  assert.equal(camera.readyState, WebSocket.OPEN);

  const resumedMonitor = await connect();
  const resumedMonitorMessages = nextMessages(resumedMonitor, 2);
  const cameraResumedPromise = nextMessage(camera);
  resumedMonitor.send(JSON.stringify({
    type: 'resume',
    role: 'monitor',
    token: joined.pairingToken
  }));
  assert.deepEqual(await resumedMonitorMessages, [
    { type: 'resumed', peerConnected: true },
    { type: 'peer-connected', resumed: true }
  ]);
  assert.deepEqual(await cameraResumedPromise, { type: 'peer-connected', resumed: true });

  const monitorDisconnectedAgain = nextMessage(resumedMonitor);
  const cameraClosed = new Promise(resolve => camera.once('close', resolve));
  camera.close();
  assert.deepEqual(await monitorDisconnectedAgain, { type: 'peer-disconnected' });
  await cameraClosed;

  const resumedCamera = await connect();
  const monitorCameraPeerConnected = nextMessage(resumedMonitor);
  const resumedCameraMessages = nextMessages(resumedCamera, 2);
  resumedCamera.send(JSON.stringify({
    type: 'resume',
    role: 'camera',
    token: joined.pairingToken
  }));
  assert.deepEqual(await resumedCameraMessages, [
    { type: 'resumed', peerConnected: true },
    { type: 'peer-connected', resumed: true }
  ]);
  assert.deepEqual(await monitorCameraPeerConnected, { type: 'peer-connected', resumed: true });

  const forwardedPromise = nextMessage(resumedMonitor);
  resumedCamera.send(JSON.stringify({ type: 'signal', data: { type: 'offer', sdp: 'v=0\r\n' } }));
  assert.deepEqual(await forwardedPromise, {
    type: 'signal',
    data: { type: 'offer', sdp: 'v=0\r\n' }
  });

  const cameraClosedAgain = new Promise(resolve => resumedCamera.once('close', resolve));
  const monitorClosedAgain = new Promise(resolve => resumedMonitor.once('close', resolve));
  resumedCamera.close();
  resumedMonitor.close();
  await Promise.all([cameraClosedAgain, monitorClosedAgain]);

  const cameraAfterReload = await connect();
  const cameraAfterReloadPromise = nextMessage(cameraAfterReload);
  cameraAfterReload.send(JSON.stringify({
    type: 'resume',
    role: 'camera',
    token: joined.pairingToken
  }));
  assert.deepEqual(await cameraAfterReloadPromise, { type: 'resumed', peerConnected: false });

  const monitorAfterReload = await connect();
  const cameraAfterReloadPeer = nextMessage(cameraAfterReload);
  const monitorAfterReloadMessages = nextMessages(monitorAfterReload, 2);
  monitorAfterReload.send(JSON.stringify({
    type: 'resume',
    role: 'monitor',
    token: joined.pairingToken
  }));
  assert.deepEqual(await monitorAfterReloadMessages, [
    { type: 'resumed', peerConnected: true },
    { type: 'peer-connected', resumed: true }
  ]);
  assert.deepEqual(await cameraAfterReloadPeer, { type: 'peer-connected', resumed: true });

  for (const ws of [cameraAfterReload, monitorAfterReload]) ws.close();
});
