import qrcode from './vendor/qrcode.mjs';
import { createPairingUrl, readPairingCodeFromFragment } from './pairing.js';
import { isPictureInPictureActive, supportsPictureInPicture, togglePictureInPicture } from './picture-in-picture.js';
import {
  canUseLocalNotifications,
  getLocalNotificationAvailabilityMessage,
  motionThresholdForSensitivity,
  requestLocalNotificationPermission,
  showLocalNotification
} from './local-notifications.js';
import { createSignalInbox } from './signal-inbox.js';
import { createCameraMediaConstraints } from './camera-media.js';
import { isFullscreen, supportsFullscreen, toggleFullscreen } from './fullscreen.js';
import {
  forgetPairingToken,
  loadPairingToken,
  savePairingToken
} from './persistent-pairing.js';

const $ = selector => document.querySelector(selector);
const homeScreen = $('#home-screen');
const cameraScreen = $('#camera-screen');
const monitorScreen = $('#monitor-screen');
const cameraVideo = $('#local-video');
const remoteVideo = $('#remote-video');
const cameraSelect = $('#camera-select');
const microphoneSelect = $('#microphone-select');
const cameraStatus = $('#camera-status');
const monitorStatus = $('#monitor-status');

let socket;
let peer;
let localStream;
let dataChannel;
let selectedRole;
let pairTimer;
let pairDeadline;
let remoteMuted = false;
let remoteTorch = false;
let cameraFacing = 'environment';
let remoteCapabilities = {};
let motionTimer;
let volumeFrame;
let analysisSource;
let analysisContext;
let microphoneContext;
let microphoneAnalyser;
let microphoneMeterFrame;
let iceConfiguration;
let previousFrame;
const lastAlertAt = new Map();
let pendingIceCandidates = [];
let pairingUrl;
let peerConnectTimer;
let reconnectTimer;
let reconnectDelay = 1000;
let pairingToken;
let makingOffer = false;
let iceRestartTimer;
let iceRestartAttempts = 0;
const pendingMonitorSignals = createSignalInbox();

function showScreen(screen) {
  for (const candidate of [homeScreen, cameraScreen, monitorScreen]) candidate.hidden = candidate !== screen;
}

function explainError(error) {
  const messages = {
    NotAllowedError: 'Permissão de câmera ou microfone negada. Autorize o acesso nas configurações do navegador.',
    NotFoundError: 'Não foi encontrada uma câmera ou um microfone neste aparelho.',
    NotReadableError: 'O dispositivo está em uso por outro aplicativo ou não pôde ser iniciado.',
    SecurityError: 'O navegador bloqueou o acesso. Abra o site em HTTPS ou em localhost.',
    TypeError: 'Este navegador não oferece os recursos necessários para iniciar a câmera.'
  };
  return messages[error?.name] || error?.message || 'Não foi possível iniciar. Tente novamente.';
}

function websocketUrl() {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/signal`;
}

function getSavedPairingToken() {
  try {
    return loadPairingToken(window.localStorage);
  } catch {
    return null;
  }
}

function rememberPairingToken(token) {
  try {
    savePairingToken(window.localStorage, token);
    pairingToken = token;
    $('#forget-camera-pairing').hidden = false;
    $('#camera-pairing-note').hidden = false;
    $('#saved-pairing-card').hidden = false;
    return true;
  } catch {
    reportError('O vínculo funcionou, mas o navegador não permitiu salvá-lo. Será necessário parear novamente com código.');
    return false;
  }
}

function forgetSavedPairing() {
  if (!window.confirm('Remover o vínculo salvo deste navegador? A cópia no outro aparelho não será apagada.')) return;
  try {
    forgetPairingToken(window.localStorage);
    pairingToken = undefined;
    $('#forget-camera-pairing').hidden = true;
    $('#camera-pairing-note').hidden = true;
    $('#saved-pairing-card').hidden = true;
    const message = 'Vínculo removido deste aparelho. A cópia no outro aparelho continua válida.';
    if (selectedRole === 'camera') cameraStatus.textContent = message;
    else monitorStatus.textContent = message;
  } catch {
    reportError('O navegador não permitiu remover a credencial salva.');
  }
}

function schedulePersistentReconnect() {
  if (reconnectTimer || !selectedRole) return;
  pairingToken = pairingToken || getSavedPairingToken();
  if (!pairingToken) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  reportError(`Sinalização interrompida. Tentando retomar o vínculo em ${Math.ceil(delay / 1000)} s…`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    resumePersistentPairing().catch(() => schedulePersistentReconnect());
  }, delay);
}

async function resumePersistentPairing() {
  if (!selectedRole) return;
  pairingToken = pairingToken || getSavedPairingToken();
  if (!pairingToken) {
    reportError('Não há vínculo salvo neste navegador. Será necessário parear com um novo código.');
    return;
  }
  const ws = await connectSocket(handleRoleMessage);
  socket = ws;
  reconnectDelay = 1000;
  ws.send(JSON.stringify({ type: 'resume', role: selectedRole, token: pairingToken }));
}

function connectSocket(onMessage) {
  return new Promise((resolve, reject) => {
    if (!('WebSocket' in window)) {
      reject(new Error('Este navegador não oferece WebSocket.'));
      return;
    }
    const ws = new WebSocket(websocketUrl());
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error('O servidor não respondeu. Em uma demo gratuita, ele pode estar acordando; tente novamente em alguns segundos.'));
    }, 60000);
    ws.addEventListener('open', () => {
      clearTimeout(timeout);
      resolve(ws);
    }, { once: true });
    ws.addEventListener('error', () => {
      clearTimeout(timeout);
      reject(new Error('Não foi possível conectar ao servidor de sinalização.'));
    }, { once: true });
    ws.addEventListener('message', event => {
      try {
        onMessage(JSON.parse(event.data));
      } catch {
        reportError('O servidor enviou uma resposta inválida.');
      }
    });
    ws.addEventListener('close', event => {
      if (ws !== socket) return;
      if (event.code !== 1000 && event.code !== 1001) schedulePersistentReconnect();
    });
  });
}

function handleRoleMessage(message) {
  if (selectedRole === 'camera') handleCameraMessage(message);
  else if (selectedRole === 'monitor') handleMonitorMessage(message);
}

function reportError(message) {
  if (selectedRole === 'camera') cameraStatus.textContent = message;
  if (selectedRole === 'monitor') {
    monitorStatus.textContent = message;
    if (!$('#monitor-session').hidden) $('#connection-detail').textContent = message;
  }
}

function closeSession() {
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  clearInterval(pairTimer);
  clearTimeout(peerConnectTimer);
  clearTimeout(iceRestartTimer);
  stopLocalAlerts();
  lastAlertAt.clear();
  clearTimeout(motionTimer);
  cancelAnimationFrame(volumeFrame);
  motionTimer = undefined;
  volumeFrame = undefined;
  if (analysisSource) analysisSource.disconnect();
  analysisSource = undefined;
  if (analysisContext) analysisContext.close();
  analysisContext = undefined;
  stopMicrophoneMeter();
  if (dataChannel) dataChannel.close();
  dataChannel = undefined;
  if (peer) peer.close();
  peer = undefined;
  pairingUrl = undefined;
  pendingIceCandidates = [];
  pendingMonitorSignals.clear();
  if (socket) socket.close(1000, 'Sessão encerrada');
  socket = undefined;
  if (localStream) {
    for (const track of localStream.getTracks()) track.stop();
    localStream = undefined;
  }
  cameraVideo.srcObject = null;
  remoteVideo.srcObject = null;
  updatePictureInPictureButton();
  $('#monitor-session').hidden = true;
  $('#join-form').hidden = false;
  $('#pairing-card').hidden = true;
  $('#pairing-code').textContent = '';
  $('#pairing-qr').getContext('2d')?.clearRect(0, 0, $('#pairing-qr').width, $('#pairing-qr').height);
  $('#pairing-input').value = '';
  $('#camera-placeholder').hidden = false;
  $('#camera-live').hidden = true;
  $('#monitor-placeholder').hidden = false;
  $('#play-video').hidden = true;
  $('#motion-alert').checked = false;
  $('#volume-alert').checked = false;
  $('#microphone-status').textContent = 'Microfone inativo. Inicie a câmera para começar a captação.';
  $('#alert-status').textContent = 'Alertas desligados.';
  $('#alert-event-status').textContent = '';
  $('#connection-badge').innerHTML = '<span></span> Conectando';
  for (const control of [$('#switch-camera'), $('#mute-camera'), $('#resolution-select'), $('#zoom-range'), $('#torch-button')]) {
    control.disabled = true;
  }
  $('#torch-button').hidden = true;
  $('#zoom-control').hidden = true;
  remoteCapabilities = {};
  remoteMuted = false;
  remoteTorch = false;
  selectedRole = undefined;
}

function updateMicrophoneStatus(track) {
  const status = $('#microphone-status');
  if (!track) {
    status.textContent = 'Microfone não disponível. Encerre a sessão e reinicie a câmera para tentar novamente.';
  } else if (track.readyState === 'ended') {
    status.textContent = 'O navegador ou sistema interrompeu o microfone. Mantenha esta página ativa e reinicie a câmera se a captação não voltar.';
  } else if (track.muted) {
    status.textContent = 'A captação do microfone está pausada pelo navegador ou dispositivo.';
  } else if (!track.enabled) {
    status.textContent = 'O monitor silenciou o microfone. A faixa local continua ativa, mas o áudio não está sendo enviado.';
  } else if (microphoneContext?.state === 'suspended') {
    status.textContent = 'O navegador pausou o medidor de áudio; volte a manter esta página visível para retomar.';
  } else {
    status.textContent = 'Microfone ativo. A medição local mostra se sons do ambiente estão chegando.';
  }
}

function createMicrophoneAudioContext() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!AudioContext) return undefined;
  try {
    const context = new AudioContext();
    context.resume().catch(() => {});
    return context;
  } catch {
    return undefined;
  }
}

function stopMicrophoneMeter() {
  cancelAnimationFrame(microphoneMeterFrame);
  microphoneMeterFrame = undefined;
  microphoneAnalyser = undefined;
  if (microphoneContext) {
    microphoneContext.close().catch(() => {});
    microphoneContext = undefined;
  }
  $('#microphone-level').value = 0;
  $('#microphone-level-value').textContent = '0%';
}

function startMicrophoneMeter(track, context) {
  stopMicrophoneMeter();
  updateMicrophoneStatus(track);
  if (!context) {
    $('#microphone-status').textContent = 'O microfone está selecionado, mas este navegador não oferece o medidor local de áudio.';
    return;
  }
  try {
    microphoneContext = context;
    microphoneContext.addEventListener('statechange', () => {
      if (selectedRole === 'camera') updateMicrophoneStatus(track);
    });
    microphoneAnalyser = microphoneContext.createAnalyser();
    microphoneAnalyser.fftSize = 512;
    microphoneContext.createMediaStreamSource(new MediaStream([track])).connect(microphoneAnalyser);
    const samples = new Uint8Array(microphoneAnalyser.fftSize);
    const inspect = () => {
      if (!microphoneAnalyser) return;
      microphoneAnalyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) {
        const normalized = (sample - 128) / 128;
        sum += normalized * normalized;
      }
      const level = Math.min(100, Math.round(Math.sqrt(sum / samples.length) * 1000));
      $('#microphone-level').value = level;
      $('#microphone-level-value').textContent = `${level}%`;
      microphoneMeterFrame = requestAnimationFrame(inspect);
    };
    inspect();
  } catch {
    $('#microphone-status').textContent = 'O microfone está ativo, mas não foi possível iniciar o medidor local neste navegador.';
  }
  for (const event of ['mute', 'unmute', 'ended']) {
    track.addEventListener(event, () => {
      if (selectedRole === 'camera') updateMicrophoneStatus(track);
    });
  }
}

async function loadIceConfiguration() {
  const response = await fetch('/api/ice', { cache: 'no-store', credentials: 'same-origin' });
  if (!response.ok) throw new Error('Não foi possível obter a configuração de conexão. Tente novamente.');
  return response.json();
}

function sendSignal(data) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'signal', data }));
}

function scheduleIceRestart(activePeer, role, delayMs) {
  if (role !== 'camera' || activePeer !== peer || iceRestartTimer) return;
  if (iceRestartAttempts >= 3) {
    reportError('A mídia ainda não voltou. Confira a rede ou configure TURN; tente encerrar e retomar o vínculo salvo.');
    return;
  }
  iceRestartTimer = setTimeout(async () => {
    iceRestartTimer = undefined;
    if (activePeer !== peer || activePeer.connectionState === 'connected') return;
    if (activePeer.signalingState !== 'stable') {
      scheduleIceRestart(activePeer, role, 2000);
      return;
    }
    try {
      if (typeof activePeer.restartIce === 'function') {
        activePeer.restartIce();
      } else {
        await activePeer.setLocalDescription(await activePeer.createOffer({ iceRestart: true }));
        sendSignal({ type: 'offer', sdp: activePeer.localDescription.sdp });
      }
      iceRestartAttempts += 1;
    } catch (error) {
      reportError(`Não foi possível reiniciar a conexão de mídia: ${explainError(error)}`);
      scheduleIceRestart(activePeer, role, 3000);
    }
  }, delayMs);
}

function createPeer(configuration, role) {
  if (!('RTCPeerConnection' in window)) throw new Error('Este navegador não oferece WebRTC.');
  pendingIceCandidates = [];
  peer = new RTCPeerConnection(configuration);
  const activePeer = peer;
  clearTimeout(peerConnectTimer);
  peerConnectTimer = setTimeout(() => {
    if (peer !== activePeer || peer.connectionState === 'connected') return;
    const message = 'A mídia ainda não conectou. Confira a rede dos dois aparelhos; STUN não atravessa todas as redes e talvez seja necessário configurar TURN.';
    if (role === 'monitor') $('#connection-detail').textContent = message;
    else $('#pairing-status').textContent = message;
  }, 30000);
  peer.onicecandidate = event => {
    if (activePeer === peer && event.candidate) sendSignal({ type: 'candidate', candidate: event.candidate.toJSON() });
  };
  activePeer.oniceconnectionstatechange = () => {
    if (activePeer !== peer) return;
    const state = activePeer.iceConnectionState;
    const messages = {
      checking: 'Procurando uma rota de mídia entre os aparelhos (ICE)…',
      connected: 'Rota de mídia encontrada; concluindo a conexão segura.',
      completed: 'Rota de mídia pronta; aguardando o fluxo de vídeo.',
      disconnected: 'A rota de mídia foi interrompida; tentando recuperar a conexão…',
      failed: 'A negociação de mídia falhou. STUN público não atravessa todas as redes; configure um servidor TURN confiável.',
      closed: 'A negociação de mídia foi encerrada.'
    };
    if (!messages[state]) return;
    if (role === 'monitor') $('#connection-detail').textContent = messages[state];
    else $('#pairing-status').textContent = messages[state];
    if (state === 'failed') reportError(messages[state]);
    if (state === 'connected' || state === 'completed') {
      clearTimeout(iceRestartTimer);
      iceRestartAttempts = 0;
    } else if (state === 'disconnected' || state === 'failed') {
      scheduleIceRestart(activePeer, role, state === 'failed' ? 0 : 3000);
    }
  };
  activePeer.onicegatheringstatechange = () => {
    if (activePeer !== peer) return;
    if (role === 'monitor' && activePeer.iceGatheringState === 'gathering'
      && activePeer.iceConnectionState === 'new') {
      $('#connection-detail').textContent = 'Coletando rotas de rede para tentar estabelecer a conexão…';
    }
  };
  activePeer.onicecandidateerror = event => {
    if (activePeer !== peer) return;
    if (role === 'monitor' && activePeer.iceConnectionState !== 'connected') {
      const code = event.errorCode ? ` (${event.errorCode})` : '';
      $('#connection-detail').textContent = `Um servidor STUN/TURN não respondeu${code}. Verifique a rede ou configure TURN.`;
    }
  };
  activePeer.onconnectionstatechange = () => {
    if (activePeer !== peer) return;
    const state = activePeer.connectionState;
    if (role === 'monitor') {
      const badge = $('#connection-badge');
      badge.lastChild.textContent = ` ${state === 'connected' ? 'Conectado ponto a ponto' : state === 'failed' ? 'Conexão indisponível' : state === 'disconnected' ? 'Conexão interrompida' : 'Conectando'}`;
      if (state === 'connected') clearTimeout(peerConnectTimer);
      $('#connection-detail').textContent = state === 'connected'
        ? 'Mídia conectada diretamente ou por retransmissão TURN.'
        : state === 'failed'
          ? 'A negociação WebRTC falhou. Confira se os dois aparelhos estão online e se a rede permite STUN/TURN.'
          : state === 'disconnected'
            ? 'A conexão de mídia foi interrompida; aguardando recuperação da rede.'
            : 'Código aceito. Acordando o serviço e negociando a conexão de mídia…';
    } else if (role === 'camera' && state === 'connected') {
      clearTimeout(peerConnectTimer);
      $('#pairing-status').textContent = 'Conectado. O áudio e o vídeo estão sendo transmitidos diretamente.';
    }
    if (state === 'failed') reportError('A conexão de mídia falhou. Verifique a rede e a configuração STUN/TURN.');
  };
  if (role === 'camera') {
    for (const track of localStream.getTracks()) peer.addTrack(track, localStream);
    dataChannel = peer.createDataChannel('ninho-controls');
    bindDataChannel(dataChannel);
    activePeer.onnegotiationneeded = async () => {
      if (makingOffer || activePeer !== peer || activePeer.signalingState !== 'stable') return;
      makingOffer = true;
      try {
        await activePeer.setLocalDescription(await activePeer.createOffer());
        sendSignal({ type: 'offer', sdp: activePeer.localDescription.sdp });
      } catch (error) {
        reportError(`Não foi possível iniciar a conexão: ${explainError(error)}`);
      } finally {
        makingOffer = false;
      }
    };
  } else {
    activePeer.ondatachannel = event => {
      if (activePeer !== peer) {
        event.channel.close();
        return;
      }
      dataChannel = event.channel;
      bindDataChannel(dataChannel);
    };
    activePeer.ontrack = event => {
      if (activePeer !== peer) return;
      remoteVideo.srcObject = event.streams[0] || new MediaStream([event.track]);
      $('#monitor-placeholder').hidden = true;
      $('#connection-detail').textContent = 'Mídia recebida. Iniciando reprodução neste aparelho…';
      playRemoteVideo();
      startLocalAlerts();
    };
  }
  return peer;
}

function bindDataChannel(channel) {
  channel.onopen = () => {
    if (channel !== dataChannel) return;
    enableRemoteControls(true);
    if (selectedRole === 'camera') {
      sendControlMessage({ type: 'capabilities', capabilities: getCameraCapabilities() });
    } else if (selectedRole === 'monitor') {
      sendControl('resolution', Number($('#resolution-select').value));
    }
  };
  channel.onclose = () => {
    if (channel === dataChannel) enableRemoteControls(false);
  };
  channel.onmessage = event => {
    if (channel !== dataChannel) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (selectedRole === 'monitor') {
      if (message?.type === 'capabilities' && message.capabilities && typeof message.capabilities === 'object') {
        remoteCapabilities = message.capabilities;
        configureRemoteControls();
      } else if (message?.type === 'state' && message.muted === true) {
        remoteMuted = message.value === true;
        $('#mute-camera').textContent = remoteMuted ? 'Ativar microfone' : 'Silenciar microfone';
      }
      return;
    }
    if (selectedRole === 'camera' && message?.type === 'control') applyRemoteControl(message.action, message.value);
  };
}

function sendControlMessage(message) {
  if (dataChannel?.readyState === 'open') dataChannel.send(JSON.stringify(message));
}

function enableRemoteControls(enabled) {
  for (const control of [$('#switch-camera'), $('#mute-camera'), $('#resolution-select')]) control.disabled = !enabled;
  configureRemoteControls();
}

function getCameraCapabilities() {
  const track = localStream?.getVideoTracks()[0];
  const capabilities = track?.getCapabilities?.() || {};
  return {
    zoom: Number.isFinite(capabilities.zoom?.min) && Number.isFinite(capabilities.zoom?.max)
      ? { min: capabilities.zoom.min, max: capabilities.zoom.max, step: capabilities.zoom.step || 0.1 }
      : null,
    torch: Array.isArray(capabilities.torch) ? capabilities.torch.includes(true) : capabilities.torch === true
  };
}

function configureRemoteControls() {
  const enabled = dataChannel?.readyState === 'open';
  const zoom = remoteCapabilities.zoom;
  $('#zoom-control').hidden = !enabled || !zoom;
  if (zoom) {
    const range = $('#zoom-range');
    range.min = String(zoom.min);
    range.max = String(zoom.max);
    range.step = String(zoom.step);
    range.value = String(zoom.min);
    range.disabled = !enabled;
    $('#zoom-value').textContent = `${zoom.min}×`;
  }
  const torchButton = $('#torch-button');
  torchButton.hidden = !enabled || remoteCapabilities.torch !== true;
  torchButton.disabled = !enabled || remoteCapabilities.torch !== true;
}

async function startCamera() {
  selectedRole = 'camera';
  pairingToken = getSavedPairingToken() || undefined;
  cameraStatus.textContent = '';
  $('#start-camera').disabled = true;
  let meterContext;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Este navegador não oferece acesso à câmera. Abra o site em HTTPS.');
    meterContext = createMicrophoneAudioContext();
    localStream = await navigator.mediaDevices.getUserMedia(createCameraMediaConstraints({
      cameraDeviceId: cameraSelect.value,
      microphoneDeviceId: microphoneSelect.value,
      cameraFacing
    }));
    cameraVideo.srcObject = localStream;
    startMicrophoneMeter(localStream.getAudioTracks()[0], meterContext);
    meterContext = undefined;
    $('#camera-placeholder').hidden = true;
    $('#camera-live').hidden = false;
    await refreshDevices();
    cameraStatus.textContent = 'Conectando ao serviço de sinalização…';
    try {
      socket = await connectSocket(handleRoleMessage);
    } catch (error) {
      if (pairingToken) {
        reportError(`Câmera ativa. ${explainError(error)} Tentando retomar o vínculo salvo…`);
        schedulePersistentReconnect();
        return;
      }
      throw error;
    }
    cameraStatus.textContent = '';
    if (pairingToken) {
      socket.send(JSON.stringify({ type: 'resume', role: 'camera', token: pairingToken }));
    } else {
      socket.send(JSON.stringify({ type: 'create' }));
    }
  } catch (error) {
    cameraStatus.textContent = explainError(error);
    meterContext?.close().catch(() => {});
    if (localStream) {
      stopMicrophoneMeter();
      for (const track of localStream.getTracks()) track.stop();
      localStream = undefined;
      cameraVideo.srcObject = null;
    }
    $('#camera-placeholder').hidden = false;
    $('#camera-live').hidden = true;
    $('#start-camera').disabled = false;
  }
}

function handleCameraMessage(message) {
  if (message.type === 'created') {
    $('#pairing-card').hidden = false;
    $('#pairing-code').textContent = message.code;
    try {
      pairingUrl = createPairingUrl(location.origin, message.code);
      renderPairingQr(pairingUrl);
    } catch (error) {
      reportError(`Não foi possível gerar o QR localmente: ${explainError(error)}`);
    }
    $('#start-camera').textContent = 'Código criado';
    $('#pairing-status').textContent = 'Aguardando o monitor conectar…';
    pairDeadline = Date.now() + message.expiresInSeconds * 1000;
    pairTimer = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((pairDeadline - Date.now()) / 1000));
      $('#pairing-status').textContent = remaining
        ? `Aguardando o monitor conectar… ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`
        : 'Código expirado. Encerre e crie outro para tentar novamente.';
    }, 500);
  } else if (message.type === 'peer-connected') {
    const saved = message.pairingToken ? rememberPairingToken(message.pairingToken) : false;
    clearInterval(pairTimer);
    $('#pairing-card').hidden = message.resumed === true;
    $('#pairing-status').textContent = message.resumed
      ? 'Vínculo retomado. Reconectando áudio e vídeo…'
      : saved
        ? 'Monitor conectado e vínculo salvo neste navegador. Estabelecendo transmissão…'
        : 'Monitor conectado. Estabelecendo transmissão…';
    $('#connection-detail').textContent = 'Monitor pareado. Negociando a conexão WebRTC…';
    if (message.resumed) resetPeerConnection();
    loadIceConfiguration()
      .then(configuration => {
        iceConfiguration = configuration;
        createPeer(configuration, 'camera');
      })
      .catch(error => reportError(explainError(error)));
  } else if (message.type === 'resumed') {
    $('#pairing-card').hidden = true;
    $('#pairing-status').textContent = message.peerConnected
      ? 'Vínculo retomado. Reconectando áudio e vídeo…'
      : 'Vínculo retomado. Aguardando a câmera do monitor ficar disponível…';
    $('#start-camera').textContent = 'Vínculo salvo';
    $('#start-camera').disabled = true;
  } else if (message.type === 'signal') {
    handleCameraSignal(message.data).catch(error => reportError(explainError(error)));
  } else if (message.type === 'error') {
    cameraStatus.textContent = message.message;
  } else if (message.type === 'expired') {
    $('#pairing-status').textContent = 'Código expirado. Encerre e crie outro para tentar novamente.';
  } else if (message.type === 'peer-disconnected') {
    $('#pairing-status').textContent = 'O outro aparelho desconectou. Este vínculo pode ser retomado quando voltar.';
  }
}

function resetPeerConnection() {
  clearTimeout(peerConnectTimer);
  clearTimeout(iceRestartTimer);
  iceRestartAttempts = 0;
  if (dataChannel) dataChannel.close();
  dataChannel = undefined;
  if (peer) peer.close();
  peer = undefined;
  pendingIceCandidates = [];
  pendingMonitorSignals.clear();
  stopLocalAlerts();
  remoteVideo.srcObject = null;
  $('#monitor-placeholder').hidden = false;
  enableRemoteControls(false);
}

async function handleCameraSignal(data) {
  if (!peer || !data) return;
  if (data.type === 'answer') {
    await peer.setRemoteDescription({ type: 'answer', sdp: data.sdp });
    await flushPendingIceCandidates();
  } else if (data.type === 'candidate' && data.candidate) {
    await addIceCandidate(data.candidate);
  }
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const devices = await navigator.mediaDevices.enumerateDevices();
  updateDeviceList(cameraSelect, devices.filter(device => device.kind === 'videoinput'), 'Câmera padrão');
  updateDeviceList(microphoneSelect, devices.filter(device => device.kind === 'audioinput'), 'Microfone padrão');
}

function updateDeviceList(select, devices, defaultLabel) {
  const selected = select.value;
  select.replaceChildren(new Option(defaultLabel, ''));
  devices.forEach((device, index) => {
    select.add(new Option(device.label || `Dispositivo ${index + 1}`, device.deviceId));
  });
  if (devices.some(device => device.deviceId === selected)) select.value = selected;
}

async function replaceDevice(kind, deviceId) {
  if (!localStream) return;
  let meterContext;
  try {
    if (kind === 'audio') meterContext = createMicrophoneAudioContext();
    const constraints = kind === 'video'
      ? { video: deviceId ? { deviceId: { exact: deviceId } } : { facingMode: cameraFacing }, audio: false }
      : {
          audio: {
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
            echoCancellation: { ideal: false },
            noiseSuppression: { ideal: false },
            autoGainControl: { ideal: false }
          },
          video: false
        };
    const replacement = await navigator.mediaDevices.getUserMedia(constraints);
    const nextTrack = kind === 'video' ? replacement.getVideoTracks()[0] : replacement.getAudioTracks()[0];
    const previousTrack = kind === 'video' ? localStream.getVideoTracks()[0] : localStream.getAudioTracks()[0];
    if (previousTrack && peer) {
      const sender = peer.getSenders().find(item => item.track === previousTrack);
      if (sender) await sender.replaceTrack(nextTrack);
    }
    if (previousTrack) {
      localStream.removeTrack(previousTrack);
      previousTrack.stop();
    }
    localStream.addTrack(nextTrack);
    if (kind === 'audio') {
      startMicrophoneMeter(nextTrack, meterContext);
      meterContext = undefined;
    }
    replacement.getTracks().filter(track => track !== nextTrack).forEach(track => track.stop());
    if (kind === 'video') cameraVideo.srcObject = localStream;
    if (dataChannel?.readyState === 'open') sendControlMessage({ type: 'capabilities', capabilities: getCameraCapabilities() });
  } catch (error) {
    meterContext?.close().catch(() => {});
    cameraStatus.textContent = `Não foi possível trocar o dispositivo: ${explainError(error)}`;
    await refreshDevices();
  }
}

async function applyRemoteControl(action, value) {
  const track = localStream?.getVideoTracks()[0];
  const audioTrack = localStream?.getAudioTracks()[0];
  try {
    if (action === 'switch-camera' && track) {
      cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment';
      const next = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: cameraFacing } },
        audio: false
      });
      const nextTrack = next.getVideoTracks()[0];
      const sender = peer?.getSenders().find(item => item.track === track);
      if (sender) await sender.replaceTrack(nextTrack);
      localStream.removeTrack(track);
      track.stop();
      localStream.addTrack(nextTrack);
      cameraVideo.srcObject = localStream;
      await refreshDevices();
      sendControlMessage({ type: 'capabilities', capabilities: getCameraCapabilities() });
    } else if (action === 'mute' && audioTrack && typeof value === 'boolean') {
      audioTrack.enabled = !value;
      updateMicrophoneStatus(audioTrack);
      sendControlMessage({ type: 'state', muted: true, value });
    } else if (action === 'resolution' && track && [360, 720, 1080].includes(value)) {
      const height = value;
      await track.applyConstraints({ width: { ideal: Math.round(height * 16 / 9) }, height: { ideal: height } });
    } else if (action === 'zoom' && track && Number.isFinite(value)) {
      const caps = track.getCapabilities?.();
      if (caps?.zoom && value >= caps.zoom.min && value <= caps.zoom.max) {
        await track.applyConstraints({ advanced: [{ zoom: value }] });
      }
    } else if (action === 'torch' && track && typeof value === 'boolean') {
      const caps = track.getCapabilities?.();
      if (caps?.torch === true || Array.isArray(caps?.torch) && caps.torch.includes(true)) {
        await track.applyConstraints({ advanced: [{ torch: value }] });
        remoteTorch = value;
      }
    }
  } catch {
    cameraStatus.textContent = 'O navegador ou dispositivo não conseguiu aplicar esse controle.';
  }
}

function sendControl(action, value) {
  sendControlMessage({ type: 'control', action, value });
}

async function joinCamera(event) {
  event.preventDefault();
  selectedRole = 'monitor';
  const code = $('#pairing-input').value.trim();
  if (!/^[A-Za-z0-9_-]{32}$/.test(code)) {
    monitorStatus.textContent = 'Digite o código completo de 32 caracteres.';
    return;
  }
  $('#join-button').disabled = true;
  monitorStatus.textContent = 'Conectando ao serviço de sinalização… Se a demo gratuita estiver suspensa, aguarde o serviço acordar.';
  try {
    iceConfiguration = await loadIceConfiguration();
    socket = await connectSocket(handleRoleMessage);
    socket.send(JSON.stringify({ type: 'join', code }));
    monitorStatus.textContent = 'Validando código…';
  } catch (error) {
    monitorStatus.textContent = explainError(error);
    $('#join-button').disabled = false;
  }
}

async function resumeSavedMonitor() {
  selectedRole = 'monitor';
  pairingToken = getSavedPairingToken() || undefined;
  if (!pairingToken) {
    monitorStatus.textContent = 'Não há vínculo salvo neste navegador. Use o código temporário da câmera.';
    $('#saved-pairing-card').hidden = true;
    return;
  }
  $('#resume-pairing').disabled = true;
  monitorStatus.textContent = 'Retomando vínculo salvo…';
  try {
    iceConfiguration = await loadIceConfiguration();
    socket = await connectSocket(handleRoleMessage);
    socket.send(JSON.stringify({ type: 'resume', role: 'monitor', token: pairingToken }));
  } catch (error) {
    monitorStatus.textContent = explainError(error);
    $('#resume-pairing').disabled = false;
  }
}

function handleMonitorMessage(message) {
  if (message.type === 'joined') {
    const saved = message.pairingToken ? rememberPairingToken(message.pairingToken) : false;
    $('#join-form').hidden = true;
    $('#saved-pairing-card').hidden = true;
    $('#monitor-session').hidden = false;
    monitorStatus.textContent = '';
    $('#connection-detail').textContent = saved
      ? 'Vínculo salvo neste navegador. Negociando a conexão de mídia…'
      : 'Código aceito. Negociando a conexão de mídia…';
    try {
      createPeer(iceConfiguration, 'monitor');
      pendingMonitorSignals.flush(handleMonitorSignal)
        .catch(error => reportError(`Não foi possível negociar a conexão: ${explainError(error)}`));
    } catch (error) {
      reportError(explainError(error));
    }
  } else if (message.type === 'resumed') {
    $('#join-form').hidden = true;
    $('#saved-pairing-card').hidden = true;
    $('#monitor-session').hidden = false;
    monitorStatus.textContent = '';
    $('#connection-detail').textContent = message.peerConnected
      ? 'Vínculo retomado. Reconectando transmissão segura…'
      : 'Vínculo retomado. Aguardando a câmera ficar disponível…';
    $('#connection-badge').lastChild.textContent = ' Vínculo salvo';
  } else if (message.type === 'signal') {
    pendingMonitorSignals.receive(message.data, data => handleMonitorSignal(data)
      .catch(error => reportError(`Não foi possível negociar a conexão: ${explainError(error)}`)));
  } else if (message.type === 'error') {
    monitorStatus.textContent = message.message;
    $('#join-button').disabled = false;
    $('#resume-pairing').disabled = false;
    socket?.close(1000, 'Pareamento recusado');
    socket = undefined;
  } else if (message.type === 'peer-disconnected') {
    reportError('A câmera desconectou. O vínculo salvo permite retomá-lo quando ela voltar.');
    $('#connection-badge').lastChild.textContent = ' Sinalização interrompida';
  } else if (message.type === 'peer-connected' && message.resumed === true) {
    resetPeerConnection();
    $('#connection-detail').textContent = 'A câmera voltou. Negociando a conexão de mídia…';
    try {
      createPeer(iceConfiguration, 'monitor');
    } catch (error) {
      reportError(explainError(error));
    }
  } else if (message.type === 'expired') {
    monitorStatus.textContent = 'O código expirou. Peça outro código à câmera.';
  }
}

async function playRemoteVideo() {
  try {
    await remoteVideo.play();
    $('#play-video').hidden = true;
    $('#connection-detail').textContent = 'Áudio e vídeo recebidos neste aparelho.';
  } catch {
    $('#play-video').hidden = false;
    $('#connection-detail').textContent = 'O navegador bloqueou a reprodução automática. Toque no botão sobre o vídeo para iniciar áudio e imagem.';
  }
}

function updatePictureInPictureButton() {
  const button = $('#pip-button');
  const status = $('#pip-status');
  const supported = supportsPictureInPicture(remoteVideo, document);
  const videoReady = Boolean(remoteVideo.srcObject
    && !remoteVideo.paused
    && remoteVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
  button.disabled = !supported || !videoReady;
  button.textContent = isPictureInPictureActive(remoteVideo, document)
    ? 'Voltar à página'
    : 'Abrir em mini janela';
  if (!supported) {
    status.textContent = 'Mini janela indisponível pela página. Tente o PiP do navegador/sistema, se oferecido; caso contrário, mantenha esta página em primeiro plano.';
  } else if (!videoReady) {
    status.textContent = 'A mini janela ficará disponível quando a reprodução do vídeo começar.';
  } else {
    status.textContent = 'Abra a mini janela por este botão. O navegador pode interromper áudio ou vídeo em segundo plano.';
  }
}

function updateFullscreenButton() {
  const button = $('#fullscreen-button');
  const status = $('#fullscreen-status');
  const supported = supportsFullscreen(remoteVideo, $('.monitor-video-wrap'), document);
  const videoReady = Boolean(remoteVideo.srcObject
    && !remoteVideo.paused
    && remoteVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
  button.disabled = !supported || !videoReady;
  button.textContent = isFullscreen(remoteVideo, $('.monitor-video-wrap'), document)
    ? 'Sair da tela cheia'
    : 'Abrir em tela cheia';
  if (!supported) {
    status.textContent = 'Tela cheia não disponível neste navegador. Gire o celular ou use os controles de zoom do navegador.';
  } else if (!videoReady) {
    status.textContent = 'A tela cheia ficará disponível quando a reprodução do vídeo começar.';
  } else {
    status.textContent = 'Toque para ampliar o vídeo. Alguns navegadores móveis usam a tela cheia nativa.';
  }
}

async function handleFullscreenClick() {
  if (!supportsFullscreen(remoteVideo, $('.monitor-video-wrap'), document)) {
    updateFullscreenButton();
    return;
  }
  if (!remoteVideo.srcObject || remoteVideo.paused) {
    $('#fullscreen-status').textContent = 'Aguarde a reprodução do vídeo antes de abrir a tela cheia.';
    return;
  }
  try {
    await toggleFullscreen(remoteVideo, $('.monitor-video-wrap'), document);
    updateFullscreenButton();
  } catch (error) {
    $('#fullscreen-status').textContent = error?.name === 'NotAllowedError'
      ? 'O navegador bloqueou a tela cheia. Toque novamente após iniciar o vídeo.'
      : error?.message || 'Não foi possível ampliar o vídeo neste navegador.';
  }
}

async function handlePictureInPictureClick() {
  if (!supportsPictureInPicture(remoteVideo, document)) {
    updatePictureInPictureButton();
    return;
  }
  if (!remoteVideo.srcObject || remoteVideo.paused) {
    $('#pip-status').textContent = 'Aguarde a reprodução do vídeo antes de abrir a mini janela.';
    return;
  }
  try {
    await togglePictureInPicture(remoteVideo, document);
    updatePictureInPictureButton();
  } catch (error) {
    $('#pip-status').textContent = error?.name === 'NotAllowedError'
      ? 'O navegador bloqueou a mini janela. Toque novamente após iniciar o vídeo.'
      : error?.message || 'Não foi possível abrir a mini janela neste navegador.';
  }
}

async function handleMonitorSignal(data) {
  if (!peer || !data) return;
  if (data.type === 'offer') {
    $('#connection-detail').textContent = 'Oferta recebida. Preparando a resposta WebRTC…';
    await peer.setRemoteDescription({ type: 'offer', sdp: data.sdp });
    await flushPendingIceCandidates();
    await peer.setLocalDescription(await peer.createAnswer());
    sendSignal({ type: 'answer', sdp: peer.localDescription.sdp });
    $('#connection-detail').textContent = 'Resposta enviada. Aguardando conexão de mídia; redes restritas podem exigir TURN.';
  } else if (data.type === 'candidate' && data.candidate) {
    await addIceCandidate(data.candidate);
  }
}

async function addIceCandidate(candidate) {
  if (!peer?.remoteDescription) {
    pendingIceCandidates.push(candidate);
    return;
  }
  await peer.addIceCandidate(candidate);
}

async function flushPendingIceCandidates() {
  const candidates = pendingIceCandidates;
  pendingIceCandidates = [];
  for (const candidate of candidates) await peer.addIceCandidate(candidate);
}

function startLocalAlerts() {
  updateAlertMonitoring();
}

function stopLocalAlerts() {
  clearTimeout(motionTimer);
  cancelAnimationFrame(volumeFrame);
  motionTimer = undefined;
  volumeFrame = undefined;
  if (analysisSource) analysisSource.disconnect();
  analysisSource = undefined;
  if (analysisContext) analysisContext.close();
  analysisContext = undefined;
  previousFrame = undefined;
}

function triggerLocalAlert(kind) {
  const now = Date.now();
  if (now - (lastAlertAt.get(kind) || 0) < 30000) return;
  lastAlertAt.set(kind, now);
  const statusMessages = {
    movimento: 'Movimento percebido neste aparelho.',
    'nível de áudio': 'Nível de áudio acima do limite neste aparelho.'
  };
  const notificationBodies = {
    movimento: 'Foi observada mudança de imagem acima da sensibilidade escolhida.',
    'nível de áudio': 'O nível de áudio ultrapassou o limite escolhido; isso não identifica choro.'
  };
  $('#alert-event-status').textContent = statusMessages[kind] || 'Alerta local neste aparelho.';
  if ('vibrate' in navigator) navigator.vibrate(150);
  const titles = {
    movimento: 'Movimento observado',
    'nível de áudio': 'Nível de áudio elevado'
  };
  if (window.Notification?.permission === 'granted') {
    void showLocalNotification(
      navigator,
      titles[kind] || 'Alerta local',
      notificationBodies[kind] || 'Uma condição observada atingiu o limite configurado.',
      `ninho-${kind}`,
      window
    ).catch(() => {
      $('#notification-permission-status').textContent = 'O alerta apareceu nesta página, mas o navegador não conseguiu mostrá-lo nas notificações do sistema.';
    });
  }
}

function startMotionAnalysis() {
  const video = remoteVideo;
  const canvas = $('#analysis-canvas');
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    $('#alert-status').textContent = 'Análise de movimento indisponível neste navegador.';
    return;
  }
  canvas.width = 32;
  canvas.height = 24;
  const sample = () => {
    if (!$('#motion-alert').checked) return;
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const frame = new Uint8Array(canvas.width * canvas.height);
      for (let i = 0, p = 0; i < pixels.length; i += 4, p += 1) {
        frame[p] = (pixels[i] * 3 + pixels[i + 1] * 6 + pixels[i + 2]) / 10;
      }
      if (previousFrame) {
        let diff = 0;
        for (let i = 0; i < frame.length; i += 1) diff += Math.abs(frame[i] - previousFrame[i]);
        const threshold = motionThresholdForSensitivity($('#motion-threshold').value);
        if (diff / frame.length > threshold) triggerLocalAlert('movimento');
      }
      previousFrame = frame;
    }
    motionTimer = setTimeout(sample, 500);
  };
  sample();
}

async function startVolumeAnalysis() {
  const stream = remoteVideo.srcObject;
  if (!stream || !window.AudioContext) {
    $('#alert-status').textContent = 'Análise de volume indisponível neste navegador.';
    return;
  }
  try {
    analysisContext = new AudioContext();
    await analysisContext.resume();
    analysisSource = analysisContext.createMediaStreamSource(stream);
    const analyser = analysisContext.createAnalyser();
    analyser.fftSize = 512;
    analysisSource.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const inspect = () => {
      if (!$('#volume-alert').checked || !analysisContext) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const sample of data) {
        const normalized = (sample - 128) / 128;
        sum += normalized * normalized;
      }
      const rms = Math.sqrt(sum / data.length) * 100;
      if (rms > Number($('#volume-threshold').value)) triggerLocalAlert('nível de áudio');
      volumeFrame = requestAnimationFrame(inspect);
    };
    inspect();
  } catch {
    $('#alert-status').textContent = 'O navegador não permitiu iniciar a análise local de volume.';
  }
}

function updateAlertMonitoring() {
  stopLocalAlerts();
  const motion = $('#motion-alert').checked;
  const volume = $('#volume-alert').checked;
  if (motion && remoteVideo.srcObject) startMotionAnalysis();
  if (volume && remoteVideo.srcObject) startVolumeAnalysis();
  $('#alert-status').textContent = motion || volume
    ? 'Análise local ativa enquanto esta sessão e página estiverem executando. Notificações do sistema são opcionais.'
    : 'Alertas desligados.';
}

function refreshNotificationControls() {
  const button = $('#enable-notifications');
  const status = $('#notification-permission-status');
  const available = canUseLocalNotifications(window, navigator);
  const permission = window.Notification?.permission;
  for (const id of ['motion-alert', 'volume-alert', 'motion-threshold', 'volume-threshold']) {
    $(`#${id}`).disabled = false;
  }
  button.disabled = !available || permission !== 'default';
  if (!available) {
    button.textContent = 'Notificações indisponíveis';
    status.textContent = getLocalNotificationAvailabilityMessage(window, navigator);
  } else if (permission === 'granted') {
    button.textContent = 'Notificações permitidas';
    status.textContent = 'Notificações do sistema permitidas neste aparelho.';
  } else if (permission === 'denied') {
    button.textContent = 'Permissão bloqueada';
    status.textContent = 'Permita notificações nas configurações para receber avisos do sistema. Os alertas na página continuam disponíveis.';
  } else {
    button.textContent = 'Permitir notificações locais';
    status.textContent = 'Opcional: permita avisos do sistema. Sem permissão, o alerta aparece somente nesta página.';
  }
}

async function enableLocalNotifications() {
  const button = $('#enable-notifications');
  button.disabled = true;
  try {
    await requestLocalNotificationPermission(window, navigator);
    refreshNotificationControls();
    if (window.Notification.permission === 'granted') {
      $('#alert-status').textContent = 'Permissão concedida. Escolha os alertas que deseja ativar.';
    }
  } catch (error) {
    $('#notification-permission-status').textContent = error.message || 'Não foi possível solicitar notificações neste navegador.';
    button.disabled = false;
  }
}

function renderPairingQr(url) {
  const qr = qrcode(0, 'M');
  qr.addData(url, 'Byte');
  qr.make();
  const canvas = $('#pairing-qr');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas indisponível neste navegador.');
  const count = qr.getModuleCount();
  const cellSize = 4;
  const margin = 4;
  canvas.width = canvas.height = (count + margin * 2) * cellSize;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.save();
  context.translate(margin * cellSize, margin * cellSize);
  qr.renderTo2dContext(context, cellSize);
  context.restore();
}

function consumePairingFragment() {
  if (!location.hash) return;
  const code = readPairingCodeFromFragment(location.hash);
  history.replaceState(null, '', `${location.pathname}${location.search}`);
  if (code) {
    $('#pairing-input').value = code;
    monitorStatus.textContent = 'Link de pareamento recebido. Confira o aparelho da câmera e toque em Conectar.';
    $('#saved-pairing-card').hidden = !getSavedPairingToken();
    showScreen(monitorScreen);
  }
}

for (const button of document.querySelectorAll('[data-role]')) {
  button.addEventListener('click', () => {
    if (button.dataset.role === 'camera') {
      selectedRole = 'camera';
      pairingToken = getSavedPairingToken() || undefined;
      $('#forget-camera-pairing').hidden = !pairingToken;
      $('#camera-pairing-note').hidden = !pairingToken;
      if (pairingToken) $('#start-camera').textContent = 'Iniciar câmera e retomar vínculo salvo';
      showScreen(cameraScreen);
    } else {
      selectedRole = 'monitor';
      pairingToken = getSavedPairingToken() || undefined;
      $('#saved-pairing-card').hidden = !pairingToken;
      $('#resume-pairing').disabled = false;
      showScreen(monitorScreen);
    }
  });
}
document.querySelectorAll('[data-home]').forEach(button => button.addEventListener('click', () => {
  closeSession();
  $('#start-camera').disabled = false;
  $('#start-camera').textContent = 'Iniciar câmera e criar código';
  $('#join-button').disabled = false;
  $('#camera-status').textContent = '';
  $('#monitor-status').textContent = 'A conexão usa WebRTC com criptografia ponto a ponto.';
  showScreen(homeScreen);
}));
$('#start-camera').addEventListener('click', startCamera);
$('#join-form').addEventListener('submit', joinCamera);
$('#resume-pairing').addEventListener('click', resumeSavedMonitor);
$('#forget-camera-pairing').addEventListener('click', forgetSavedPairing);
$('#forget-monitor-pairing').addEventListener('click', forgetSavedPairing);
$('#end-session').addEventListener('click', () => {
  closeSession();
  $('#join-button').disabled = false;
  $('#monitor-status').textContent = 'Conexão encerrada.';
});
$('#play-video').addEventListener('click', playRemoteVideo);
$('#fullscreen-button').addEventListener('click', handleFullscreenClick);
$('#pip-button').addEventListener('click', handlePictureInPictureClick);
document.addEventListener('fullscreenchange', updateFullscreenButton);
remoteVideo.addEventListener('webkitbeginfullscreen', updateFullscreenButton);
remoteVideo.addEventListener('webkitendfullscreen', updateFullscreenButton);
remoteVideo.addEventListener('loadeddata', updatePictureInPictureButton);
remoteVideo.addEventListener('playing', updatePictureInPictureButton);
remoteVideo.addEventListener('pause', updatePictureInPictureButton);
remoteVideo.addEventListener('enterpictureinpicture', updatePictureInPictureButton);
remoteVideo.addEventListener('leavepictureinpicture', updatePictureInPictureButton);
remoteVideo.addEventListener('webkitpresentationmodechanged', updatePictureInPictureButton);
remoteVideo.addEventListener('loadeddata', updateFullscreenButton);
remoteVideo.addEventListener('playing', updateFullscreenButton);
remoteVideo.addEventListener('pause', updateFullscreenButton);
$('#camera-select').addEventListener('change', () => replaceDevice('video', cameraSelect.value));
$('#microphone-select').addEventListener('change', () => replaceDevice('audio', microphoneSelect.value));
$('#copy-code').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('#pairing-code').textContent);
    $('#copy-code').textContent = 'Código copiado';
  } catch {
    cameraStatus.textContent = 'Não foi possível copiar. Selecione e copie o código manualmente.';
  }
});
$('#copy-link').addEventListener('click', async () => {
  if (!pairingUrl) {
    cameraStatus.textContent = 'O link de pareamento ainda não está disponível.';
    return;
  }
  try {
    await navigator.clipboard.writeText(pairingUrl);
    $('#copy-link').textContent = 'Link copiado';
  } catch {
    cameraStatus.textContent = 'Não foi possível copiar. Use o QR ou compartilhe o código manualmente.';
  }
});
$('#switch-camera').addEventListener('click', () => sendControl('switch-camera', true));
$('#mute-camera').addEventListener('click', () => {
  remoteMuted = !remoteMuted;
  sendControl('mute', remoteMuted);
  $('#mute-camera').textContent = remoteMuted ? 'Ativar microfone' : 'Silenciar microfone';
});
$('#resolution-select').addEventListener('change', () => sendControl('resolution', Number($('#resolution-select').value)));
$('#zoom-range').addEventListener('input', () => {
  const zoom = Number($('#zoom-range').value);
  $('#zoom-value').textContent = `${zoom.toFixed(1)}×`;
  sendControl('zoom', zoom);
});
$('#torch-button').addEventListener('click', () => {
  remoteTorch = !remoteTorch;
  sendControl('torch', remoteTorch);
  $('#torch-button').textContent = remoteTorch ? 'Desligar flash' : 'Ligar flash';
});
$('#motion-alert').addEventListener('change', updateAlertMonitoring);
$('#volume-alert').addEventListener('change', updateAlertMonitoring);
$('#volume-threshold').addEventListener('input', updateAlertMonitoring);
$('#motion-threshold').addEventListener('input', () => {
  $('#motion-threshold-value').textContent = $('#motion-threshold').value;
});
$('#enable-notifications').addEventListener('click', enableLocalNotifications);
navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);

const themeToggle = $('#theme-toggle');
const themeColor = document.querySelector('meta[name="theme-color"]');
let themeChosen = false;
function applyTheme(theme) {
  const isNight = theme === 'night';
  document.documentElement.dataset.theme = isNight ? 'night' : 'day';
  themeToggle.setAttribute('aria-pressed', String(isNight));
  themeToggle.setAttribute('aria-label', isNight ? 'Ativar modo dia' : 'Ativar modo noite');
  themeToggle.querySelector('span').textContent = isNight ? 'Modo dia' : 'Modo noite';
  themeColor.setAttribute('content', isNight ? '#18343D' : '#FFF8E7');
}
applyTheme(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'day');
themeToggle.addEventListener('click', () => {
  themeChosen = true;
  applyTheme(document.documentElement.dataset.theme === 'night' ? 'day' : 'night');
});
window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', event => {
  if (!themeChosen) applyTheme(event.matches ? 'night' : 'day');
});

updatePictureInPictureButton();
updateFullscreenButton();
refreshNotificationControls();
function resumeVisibleMedia() {
  if (document.visibilityState !== 'visible') return;
  if (selectedRole && pairingToken && socket?.readyState === WebSocket.CLOSED) {
    schedulePersistentReconnect();
  }
  const audioTrack = localStream?.getAudioTracks()[0];
  if (selectedRole === 'camera') {
    updateMicrophoneStatus(audioTrack);
    microphoneContext?.resume().catch(() => {});
    if (cameraVideo.srcObject) cameraVideo.play().catch(() => {});
  }
  if (selectedRole === 'monitor' && remoteVideo.srcObject) playRemoteVideo();
  if (peer && peer.connectionState !== 'connected' && selectedRole === 'monitor') {
    $('#connection-detail').textContent = 'Página retomada. Aguardando o navegador restabelecer a conexão de mídia…';
  }
}
document.addEventListener('visibilitychange', resumeVisibleMedia);
window.addEventListener('pageshow', resumeVisibleMedia);
window.addEventListener('hashchange', consumePairingFragment);
consumePairingFragment();

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('/sw.js').catch(() => {
    console.warn('O modo instalável não pôde ser ativado neste navegador.');
  });
}
