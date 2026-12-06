(() => {
  'use strict';

  const STORAGE_KEY = 'gemini_photo_solver_v1';
  const PRESET_MODELS = [
    'gemini-3.1-pro-preview',
    'gemini-2.5-pro',
    'gemini-3.8-flash',
    'gemini-2.5-flash',
  ];
  const REQUEST_TIMEOUT_MS = 60000;
  const MAX_IMAGE_DIM = 1280;
  const JPEG_QUALITY = 0.78;

  const DEFAULT_SETTINGS = {
    apiKey: '',
    model: 'gemini-3.1-pro-preview',
    captureMode: 'single', // 'single' | 'batch'
    answerMode: 'short',   // 'short' | 'detailed'
    fontSize: 22,
    stealthBrightness: 85, // 85 -> #555555
  };

  // ===== Состояние =====
  let settings = loadSettings();
  let mediaStream = null;
  let videoTrack = null;
  let rearDevices = [];
  let currentDeviceIndex = 0;
  let zoomSupported = false;
  let minZoom = 1;
  let isWideZoom = false;

  let batchQueue = []; // [{ dataUrl, base64 }]
  let activeAbortController = null;
  let isRequestPending = false;
  let lastAnswerText = '';
  let lastAnswerMeta = '';

  // Стелс-состояние
  let stealthActive = false;
  let stealthPanicHidden = false;
  let stealthHasAnswer = false;
  let stealthTapTimer = null;
  let stealthLastTapTime = 0;
  let stealthExitTimer = null;
  let stealthExitTriggered = false;
  let wakeLock = null;

  // ===== DOM =====
  const el = {
    video: document.getElementById('camera-video'),
    flashFx: document.getElementById('flash-fx'),
    cameraError: document.getElementById('camera-error'),
    cameraErrorText: document.getElementById('camera-error-text'),
    btnRetryCamera: document.getElementById('btn-retry-camera'),
    btnErrorNative: document.getElementById('btn-error-native'),

    btnCaptureMode: document.getElementById('btn-capture-mode'),
    btnAnswerMode: document.getElementById('btn-answer-mode'),
    btnStealth: document.getElementById('btn-stealth'),
    btnSettings: document.getElementById('btn-settings'),
    apiKeyBanner: document.getElementById('api-key-banner'),

    batchBar: document.getElementById('batch-bar'),
    batchThumbs: document.getElementById('batch-thumbs'),
    btnSolveBatch: document.getElementById('btn-solve-batch'),

    btnZoom: document.getElementById('btn-zoom'),
    btnSwitchCam: document.getElementById('btn-switch-cam'),
    btnNativeCamera: document.getElementById('btn-native-camera'),
    nativeCameraInput: document.getElementById('native-camera-input'),
    btnShutter: document.getElementById('btn-shutter'),
    btnLastAnswer: document.getElementById('btn-last-answer'),

    loadingOverlay: document.getElementById('loading-overlay'),
    loadingText: document.getElementById('loading-text'),
    btnCancelRequest: document.getElementById('btn-cancel-request'),

    answerView: document.getElementById('answer-view'),
    answerModelBadge: document.getElementById('answer-model-badge'),
    btnCopyAnswer: document.getElementById('btn-copy-answer'),
    btnAnswerSettings: document.getElementById('btn-answer-settings'),
    answerContent: document.getElementById('answer-content'),
    btnNewPhoto: document.getElementById('btn-new-photo'),

    stealthOverlay: document.getElementById('stealth-overlay'),
    stealthExitZone: document.getElementById('stealth-exit-zone'),
    stealthAnswer: document.getElementById('stealth-answer'),

    settingsDialog: document.getElementById('settings-dialog'),
    btnCloseSettings: document.getElementById('btn-close-settings'),
    inputApiKey: document.getElementById('input-api-key'),
    btnToggleKey: document.getElementById('btn-toggle-key'),
    selectModel: document.getElementById('select-model'),
    customModelField: document.getElementById('custom-model-field'),
    inputCustomModel: document.getElementById('input-custom-model'),
    rangeFontSize: document.getElementById('range-font-size'),
    fontSizeValue: document.getElementById('font-size-value'),
    rangeStealthBrightness: document.getElementById('range-stealth-brightness'),
    stealthBrightnessValue: document.getElementById('stealth-brightness-value'),
    stealthPreview: document.getElementById('stealth-preview'),
    btnTestKey: document.getElementById('btn-test-key'),
    testKeyResult: document.getElementById('test-key-result'),
    btnSaveSettings: document.getElementById('btn-save-settings'),

    workCanvas: document.getElementById('work-canvas'),
  };

  // ===== Настройки и LocalStorage =====
  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw);
      return {
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : DEFAULT_SETTINGS.apiKey,
        model: typeof parsed.model === 'string' && parsed.model.trim()
          ? parsed.model.trim()
          : DEFAULT_SETTINGS.model,
        captureMode: parsed.captureMode === 'batch' ? 'batch' : 'single',
        answerMode: parsed.answerMode === 'detailed' ? 'detailed' : 'short',
        fontSize: clampInt(parsed.fontSize, 16, 48, DEFAULT_SETTINGS.fontSize),
        stealthBrightness: clampInt(parsed.stealthBrightness, 20, 180, DEFAULT_SETTINGS.stealthBrightness),
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Игнорируем переполнение/ограничения хранилища
    }
  }

  function clampInt(val, min, max, fallback) {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function brightnessToHex(value) {
    const v = clampInt(value, 0, 255, 85);
    const hex = v.toString(16).padStart(2, '0');
    return `#${hex}${hex}${hex}`;
  }

  function applyVisualSettings() {
    document.documentElement.style.setProperty('--answer-font-size', `${settings.fontSize}px`);
    const stealthHex = brightnessToHex(settings.stealthBrightness);
    document.documentElement.style.setProperty('--stealth-color', stealthHex);

    el.btnCaptureMode.textContent = settings.captureMode === 'batch' ? 'Серия' : '1 фото';
    el.btnCaptureMode.classList.toggle('active', settings.captureMode === 'batch');

    el.btnAnswerMode.textContent = settings.answerMode === 'detailed' ? 'С решением' : 'Только ответ';
    el.btnAnswerMode.classList.toggle('active', settings.answerMode === 'detailed');

    el.apiKeyBanner.classList.toggle('hidden', Boolean(settings.apiKey.trim()));
    renderBatchBar();
  }

  function vibrate(pattern) {
    try {
      if (navigator.vibrate) {
        navigator.vibrate(pattern);
      }
    } catch {
      // Игнорируем
    }
  }

  // ===== Камера =====
  function stopCamera() {
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) {
        track.stop();
      }
      mediaStream = null;
      videoTrack = null;
    }
  }

  function isLikelyFrontCamera(label) {
    return /(front|user|selfie|facetime|передн|фронт)/i.test(label || '');
  }

  function isLikelyRearCamera(label) {
    return /(back|rear|environment|задн|тыл)/i.test(label || '');
  }

  async function refreshRearDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((d) => d.kind === 'videoinput');
      const explicitRear = videoInputs.filter((d) => isLikelyRearCamera(d.label));
      const nonFront = videoInputs.filter((d) => !isLikelyFrontCamera(d.label));

      rearDevices = explicitRear.length > 0 ? explicitRear : nonFront;

      const activeId = videoTrack?.getSettings?.().deviceId;
      if (activeId) {
        const idx = rearDevices.findIndex((d) => d.deviceId === activeId);
        if (idx >= 0) currentDeviceIndex = idx;
      }

      if (rearDevices.length > 1) {
        el.btnSwitchCam.textContent = `Модуль ${currentDeviceIndex + 1}/${rearDevices.length}`;
        el.btnSwitchCam.classList.remove('hidden');
      } else {
        el.btnSwitchCam.classList.add('hidden');
      }
    } catch {
      el.btnSwitchCam.classList.add('hidden');
    }
  }

  function inspectZoomCapabilities() {
    zoomSupported = false;
    isWideZoom = false;
    el.btnZoom.classList.add('hidden');
    el.btnZoom.classList.remove('active');

    if (!videoTrack || typeof videoTrack.getCapabilities !== 'function') return;

    try {
      const caps = videoTrack.getCapabilities();
      if (caps && caps.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number') {
        if (caps.zoom.min < 0.95 && caps.zoom.max >= 1) {
          zoomSupported = true;
          minZoom = Math.max(0.5, Number(caps.zoom.min.toFixed(1)));
          const currentZoom = videoTrack.getSettings?.().zoom ?? 1;
          isWideZoom = currentZoom < 0.95;
          updateZoomButton();
          el.btnZoom.classList.remove('hidden');
        }
      }
    } catch {
      // Камера не поддерживает getCapabilities
    }
  }

  function updateZoomButton() {
    const wideLabel = minZoom <= 0.55 ? '0.5x' : `${minZoom}x`;
    el.btnZoom.textContent = isWideZoom ? `${wideLabel} → 1x` : `1x → ${wideLabel}`;
    el.btnZoom.classList.toggle('active', isWideZoom);
  }

  async function toggleHardwareZoom() {
    if (!zoomSupported || !videoTrack) return;
    const target = isWideZoom ? 1 : minZoom;
    try {
      await videoTrack.applyConstraints({ advanced: [{ zoom: target }] });
      isWideZoom = !isWideZoom;
      updateZoomButton();
    } catch {
      // Если устройство отклонило constraint, пробуем без advanced
      try {
        await videoTrack.applyConstraints({ zoom: target });
        isWideZoom = !isWideZoom;
        updateZoomButton();
      } catch {
        el.btnZoom.classList.add('hidden');
      }
    }
  }

  async function startCamera(deviceId = null) {
    stopCamera();
    el.cameraError.classList.add('hidden');

    if (!navigator.mediaDevices?.getUserMedia) {
      showCameraError('Браузер не поддерживает доступ к камере (нужен HTTPS). Используйте «Родную камеру».');
      return;
    }

    const videoConstraints = deviceId
      ? {
          deviceId: { exact: deviceId },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        }
      : {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        };

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });
      videoTrack = mediaStream.getVideoTracks()[0] || null;
      el.video.srcObject = mediaStream;
      await el.video.play().catch(() => {});

      await refreshRearDevices();
      inspectZoomCapabilities();
    } catch (err) {
      // Фолбэк на базовые constraints, если exact/resolution не подошли
      if (deviceId) {
        return startCamera(null);
      }
      const msg = err?.name === 'NotAllowedError'
        ? 'Доступ к камере запрещен. Разрешите камеру в настройках Chrome или нажмите «Родная камера».'
        : `Ошибка камеры: ${err?.message || err?.name || 'неизвестно'}`;
      showCameraError(msg);
    }
  }

  function showCameraError(message) {
    el.cameraErrorText.textContent = message;
    el.cameraError.classList.remove('hidden');
  }

  async function switchRearCamera() {
    if (rearDevices.length < 2) return;
    currentDeviceIndex = (currentDeviceIndex + 1) % rearDevices.length;
    const nextDevice = rearDevices[currentDeviceIndex];
    el.btnSwitchCam.textContent = `Модуль ${currentDeviceIndex + 1}/${rearDevices.length}`;
    await startCamera(nextDevice.deviceId);
  }

  // ===== Сжатие фото на canvas (1280px, JPEG 0.78) =====
  function compressDrawable(source, srcWidth, srcHeight) {
    if (!srcWidth || !srcHeight) {
      throw new Error('Кадр камеры еще не готов.');
    }

    let targetW = srcWidth;
    let targetH = srcHeight;
    const longest = Math.max(srcWidth, srcHeight);
    if (longest > MAX_IMAGE_DIM) {
      const scale = MAX_IMAGE_DIM / longest;
      targetW = Math.round(srcWidth * scale);
      targetH = Math.round(srcHeight * scale);
    }

    const canvas = el.workCanvas;
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.drawImage(source, 0, 0, targetW, targetH);

    const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    const base64 = dataUrl.split(',')[1];
    return { dataUrl, base64 };
  }

  function captureVideoFrame() {
    return compressDrawable(el.video, el.video.videoWidth, el.video.videoHeight);
  }

  function compressFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const result = compressDrawable(img, img.naturalWidth, img.naturalHeight);
          resolve(result);
        } catch (err) {
          reject(err);
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Не удалось прочитать изображение.'));
      };
      img.src = url;
    });
  }

  function triggerShutterFlash() {
    el.flashFx.classList.add('active');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        el.flashFx.classList.remove('active');
      });
    });
  }

  // ===== Очередь серии =====
  function renderBatchBar() {
    const show = settings.captureMode === 'batch' && batchQueue.length > 0;
    el.batchBar.classList.toggle('hidden', !show);
    if (!show) return;

    el.batchThumbs.innerHTML = '';
    batchQueue.forEach((item, index) => {
      const wrap = document.createElement('div');
      wrap.className = 'thumb-wrap';

      const img = document.createElement('img');
      img.src = item.dataUrl;
      img.alt = `Фото ${index + 1}`;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'thumb-remove';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', `Удалить фото ${index + 1}`);
      removeBtn.addEventListener('click', () => {
        batchQueue.splice(index, 1);
        renderBatchBar();
      });

      wrap.append(img, removeBtn);
      el.batchThumbs.appendChild(wrap);
    });

    el.btnSolveBatch.textContent = `Решить (${batchQueue.length})`;
  }

  async function handleCapturedImage(imageObj, fromStealth = false) {
    if (fromStealth) {
      await solveImages([imageObj], true);
      return;
    }

    if (settings.captureMode === 'batch') {
      batchQueue.push(imageObj);
      renderBatchBar();
      vibrate(25);
    } else {
      await solveImages([imageObj], false);
    }
  }

  // ===== Gemini API =====
  function buildPrompt() {
    if (settings.answerMode === 'detailed') {
      return (
        'Реши все задания на изображении. Отвечай на русском языке, кратко по шагам, ' +
        'в конце каждого задания четко укажи итоговый ответ. Без лишних вступлений.'
      );
    }
    return (
      'Реши все задания на изображении. Дай ТОЛЬКО краткие итоговые ответы на русском языке ' +
      'в формате «номер — ответ» (если номера нет, просто ответ). Без пояснений, без шагов и без воды.'
    );
  }

  function extractGeminiText(data) {
    const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    if (candidates.length === 0) {
      const blockReason = data?.promptFeedback?.blockReason;
      if (blockReason) {
        throw new Error(`Запрос заблокирован фильтром безопасности: ${blockReason}`);
      }
      throw new Error('Модель вернула пустой ответ (нет candidates).');
    }

    const first = candidates[0];
    const parts = Array.isArray(first?.content?.parts) ? first.content.parts : [];

    // Отсекаем части thinking-моделей с p.thought === true
    const visibleText = parts
      .filter((p) => p && p.thought !== true && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n')
      .trim();

    if (visibleText) return visibleText;

    const finishReason = first?.finishReason;
    throw new Error(
      finishReason
        ? `Ответ пуст (finishReason: ${finishReason}).`
        : 'Модель не вернула текстовый ответ.'
    );
  }

  async function callGemini({ apiKey, model, parts, timeoutMs = REQUEST_TIMEOUT_MS }) {
    const cleanKey = (apiKey || '').trim();
    const cleanModel = (model || '').trim();

    if (!cleanKey) {
      throw new Error('Не указан Gemini API Key. Откройте настройки ⚙️ и введите ключ.');
    }
    if (!cleanModel) {
      throw new Error('Не выбрана модель Gemini.');
    }

    const url =
      `https://generativelanguage.googleapis.com/v1beta/models/` +
      `${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(cleanKey)}`;

    const controller = new AbortController();
    activeAbortController = controller;
    const timerId = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = performance.now();

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts }],
        }),
        signal: controller.signal,
      });

      const elapsedMs = Math.round(performance.now() - startedAt);
      const rawText = await response.text();
      let json = null;
      try {
        json = rawText ? JSON.parse(rawText) : null;
      } catch {
        json = null;
      }

      if (!response.ok) {
        const apiErrMsg = json?.error?.message || rawText || response.statusText || 'Ошибка запроса';
        throw new Error(`HTTP ${response.status}: ${apiErrMsg}`);
      }

      const text = extractGeminiText(json);
      return { text, elapsedMs, model: cleanModel };
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error('Превышен таймаут запроса (60 сек) или запрос отменен.');
      }
      if (err instanceof TypeError) {
        throw new Error(`Сетевая ошибка (${err.message}). Проверьте интернет и VPN.`);
      }
      throw err;
    } finally {
      clearTimeout(timerId);
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
    }
  }

  async function solveImages(images, fromStealth = false) {
    if (isRequestPending || !images.length) return;

    if (!settings.apiKey.trim()) {
      if (fromStealth) {
        el.stealthAnswer.textContent = 'Нет API ключа';
        stealthHasAnswer = true;
        stealthPanicHidden = false;
        el.stealthAnswer.classList.remove('panic-hidden');
      } else {
        openSettings();
      }
      return;
    }

    isRequestPending = true;

    if (!fromStealth) {
      el.loadingText.textContent =
        images.length > 1
          ? `Отправка (${images.length} фото) в ${settings.model}...`
          : `Отправка в ${settings.model}...`;
      el.loadingOverlay.classList.remove('hidden');
    }

    const parts = [{ text: buildPrompt() }];
    for (const img of images) {
      parts.push({
        inlineData: {
          mimeType: 'image/jpeg',
          data: img.base64,
        },
      });
    }

    try {
      const result = await callGemini({
        apiKey: settings.apiKey,
        model: settings.model,
        parts,
      });

      const seconds = (result.elapsedMs / 1000).toFixed(1);
      lastAnswerText = result.text;
      lastAnswerMeta = `${result.model} • ${seconds}с`;
      el.btnLastAnswer.classList.remove('invisible');

      if (fromStealth || stealthActive) {
        stealthHasAnswer = true;
        stealthPanicHidden = false;
        el.stealthAnswer.textContent = result.text;
        el.stealthAnswer.classList.remove('panic-hidden');
        el.stealthAnswer.scrollTop = 0;
        vibrate([50, 50, 50]);
      } else {
        showAnswerScreen(result.text, lastAnswerMeta, false);
      }
    } catch (err) {
      const errText = err?.message || 'Неизвестная ошибка';
      if (fromStealth || stealthActive) {
        stealthHasAnswer = true;
        stealthPanicHidden = false;
        el.stealthAnswer.textContent = `Ошибка: ${errText}`;
        el.stealthAnswer.classList.remove('panic-hidden');
        vibrate([120, 60, 120]);
      } else {
        showAnswerScreen(`Ошибка:\n${errText}`, settings.model, true);
      }
    } finally {
      isRequestPending = false;
      el.loadingOverlay.classList.add('hidden');
    }
  }

  function showAnswerScreen(text, badgeText, isError) {
    el.answerModelBadge.textContent = badgeText;
    el.answerContent.textContent = text;
    el.answerContent.classList.toggle('error-text', Boolean(isError));
    el.answerContent.scrollTop = 0;
    el.answerView.classList.remove('hidden');
  }

  function hideAnswerScreen() {
    el.answerView.classList.add('hidden');
  }

  // ===== Стелс-режим =====
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
        });
      }
    } catch {
      // Wake Lock недоступен
    }
  }

  async function releaseWakeLock() {
    try {
      if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch {
      wakeLock = null;
    }
  }

  function enterStealthMode() {
    stealthActive = true;
    stealthPanicHidden = false;
    stealthHasAnswer = Boolean(el.stealthAnswer.textContent.trim());
    hideAnswerScreen();
    el.stealthOverlay.classList.remove('hidden');
    requestWakeLock();
    vibrate(30);
  }

  function exitStealthMode() {
    stealthActive = false;
    clearTimeout(stealthTapTimer);
    clearTimeout(stealthExitTimer);
    el.stealthOverlay.classList.add('hidden');
    releaseWakeLock();
    vibrate([30, 40, 30]);
  }

  function captureInStealth() {
    if (isRequestPending) return;
    try {
      const frame = captureVideoFrame();
      vibrate(40);
      handleCapturedImage(frame, true);
    } catch (err) {
      el.stealthAnswer.textContent = err?.message || 'Камера не готова';
      stealthHasAnswer = true;
      stealthPanicHidden = false;
      el.stealthAnswer.classList.remove('panic-hidden');
    }
  }

  function initStealthEvents() {
    // Долгое удержание (1.5 сек) в правом верхнем углу — выход из стелса
    const startExitHold = (e) => {
      e.stopPropagation();
      stealthExitTriggered = false;
      clearTimeout(stealthExitTimer);
      stealthExitTimer = setTimeout(() => {
        stealthExitTriggered = true;
        exitStealthMode();
      }, 1500);
    };

    const cancelExitHold = (e) => {
      e.stopPropagation();
      clearTimeout(stealthExitTimer);
    };

    el.stealthExitZone.addEventListener('pointerdown', startExitHold);
    el.stealthExitZone.addEventListener('pointerup', cancelExitHold);
    el.stealthExitZone.addEventListener('pointercancel', cancelExitHold);
    el.stealthExitZone.addEventListener('pointerleave', cancelExitHold);

    // Тап в любую точку — фото; двойной тап по ответу — Panic mode (скрыть/вернуть)
    let pointerStartX = 0;
    let pointerStartY = 0;

    el.stealthOverlay.addEventListener('pointerdown', (e) => {
      if (e.target === el.stealthExitZone) return;
      pointerStartX = e.clientX;
      pointerStartY = e.clientY;
    });

    el.stealthOverlay.addEventListener('pointerup', (e) => {
      if (!stealthActive || e.target === el.stealthExitZone || stealthExitTriggered) return;

      // Игнорируем скролл/свайп
      const dx = Math.abs(e.clientX - pointerStartX);
      const dy = Math.abs(e.clientY - pointerStartY);
      if (dx > 18 || dy > 18) return;

      const now = Date.now();
      const isDoubleTap = now - stealthLastTapTime <= 320;
      stealthLastTapTime = now;

      if (stealthHasAnswer) {
        if (isDoubleTap) {
          clearTimeout(stealthTapTimer);
          stealthLastTapTime = 0;
          stealthPanicHidden = !stealthPanicHidden;
          el.stealthAnswer.classList.toggle('panic-hidden', stealthPanicHidden);
          return;
        }

        clearTimeout(stealthTapTimer);
        stealthTapTimer = setTimeout(() => {
          captureInStealth();
        }, 320);
      } else {
        captureInStealth();
      }
    });
  }

  // ===== Настройки UI =====
  function syncSettingsForm() {
    el.inputApiKey.value = settings.apiKey;
    el.inputApiKey.type = 'password';

    if (PRESET_MODELS.includes(settings.model)) {
      el.selectModel.value = settings.model;
      el.customModelField.classList.add('hidden');
      el.inputCustomModel.value = '';
    } else {
      el.selectModel.value = '__custom__';
      el.customModelField.classList.remove('hidden');
      el.inputCustomModel.value = settings.model;
    }

    el.rangeFontSize.value = String(settings.fontSize);
    el.fontSizeValue.textContent = `${settings.fontSize}px`;

    el.rangeStealthBrightness.value = String(settings.stealthBrightness);
    const hex = brightnessToHex(settings.stealthBrightness);
    el.stealthBrightnessValue.textContent = hex;
    el.stealthPreview.style.color = hex;

    el.testKeyResult.classList.add('hidden');
    el.testKeyResult.textContent = '';
    el.testKeyResult.classList.remove('ok', 'err');
  }

  function getSelectedModelFromForm() {
    if (el.selectModel.value === '__custom__') {
      return el.inputCustomModel.value.trim() || DEFAULT_SETTINGS.model;
    }
    return el.selectModel.value;
  }

  function openSettings() {
    syncSettingsForm();
    if (typeof el.settingsDialog.showModal === 'function') {
      el.settingsDialog.showModal();
    } else {
      el.settingsDialog.setAttribute('open', '');
    }
  }

  function closeSettings() {
    if (typeof el.settingsDialog.close === 'function') {
      el.settingsDialog.close();
    } else {
      el.settingsDialog.removeAttribute('open');
    }
  }

  async function runApiKeyTest() {
    const apiKey = el.inputApiKey.value.trim();
    const model = getSelectedModelFromForm();

    el.btnTestKey.disabled = true;
    el.testKeyResult.classList.remove('hidden', 'ok', 'err');
    el.testKeyResult.textContent = `Проверка ${model}...`;

    try {
      const res = await callGemini({
        apiKey,
        model,
        parts: [{ text: 'Ответь одним словом: ОК' }],
      });
      el.testKeyResult.classList.add('ok');
      el.testKeyResult.textContent =
        `✅ 200 OK (${res.elapsedMs} мс)\nМодель: ${res.model}\nОтвет: ${res.text}`;
    } catch (err) {
      el.testKeyResult.classList.add('err');
      el.testKeyResult.textContent = `❌ ${err?.message || 'Ошибка проверки'}`;
    } finally {
      el.btnTestKey.disabled = false;
    }
  }

  // ===== Обработчики событий =====
  function bindEvents() {
    el.btnCaptureMode.addEventListener('click', () => {
      settings.captureMode = settings.captureMode === 'single' ? 'batch' : 'single';
      if (settings.captureMode === 'single') {
        batchQueue = [];
      }
      saveSettings();
      applyVisualSettings();
    });

    el.btnAnswerMode.addEventListener('click', () => {
      settings.answerMode = settings.answerMode === 'short' ? 'detailed' : 'short';
      saveSettings();
      applyVisualSettings();
    });

    el.btnStealth.addEventListener('click', enterStealthMode);
    el.btnSettings.addEventListener('click', openSettings);
    el.btnAnswerSettings.addEventListener('click', openSettings);
    el.apiKeyBanner.addEventListener('click', openSettings);

    el.btnRetryCamera.addEventListener('click', () => startCamera());
    el.btnErrorNative.addEventListener('click', () => el.nativeCameraInput.click());
    el.btnNativeCamera.addEventListener('click', () => el.nativeCameraInput.click());

    el.nativeCameraInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const compressed = await compressFile(file);
        await handleCapturedImage(compressed, false);
      } catch (err) {
        showAnswerScreen(`Ошибка обработки фото:\n${err?.message || err}`, settings.model, true);
      }
    });

    el.btnSwitchCam.addEventListener('click', switchRearCamera);
    el.btnZoom.addEventListener('click', toggleHardwareZoom);

    el.btnShutter.addEventListener('click', async () => {
      if (isRequestPending) return;
      try {
        triggerShutterFlash();
        const frame = captureVideoFrame();
        await handleCapturedImage(frame, false);
      } catch (err) {
        showAnswerScreen(`Ошибка съемки:\n${err?.message || err}`, settings.model, true);
      }
    });

    el.btnSolveBatch.addEventListener('click', async () => {
      if (!batchQueue.length || isRequestPending) return;
      const toSend = batchQueue.slice();
      batchQueue = [];
      renderBatchBar();
      await solveImages(toSend, false);
    });

    el.btnLastAnswer.addEventListener('click', () => {
      if (lastAnswerText) {
        showAnswerScreen(lastAnswerText, lastAnswerMeta || settings.model, false);
      }
    });

    el.btnCancelRequest.addEventListener('click', () => {
      if (activeAbortController) {
        activeAbortController.abort();
      }
    });

    el.btnNewPhoto.addEventListener('click', hideAnswerScreen);

    el.btnCopyAnswer.addEventListener('click', async () => {
      const text = el.answerContent.textContent || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = el.btnCopyAnswer.textContent;
        el.btnCopyAnswer.textContent = 'Скопировано';
        setTimeout(() => {
          el.btnCopyAnswer.textContent = orig;
        }, 1200);
      } catch {
        // Буфер обмена недоступен
      }
    });

    // Настройки
    el.btnCloseSettings.addEventListener('click', closeSettings);
    el.settingsDialog.addEventListener('click', (e) => {
      if (e.target === el.settingsDialog) closeSettings();
    });

    el.btnToggleKey.addEventListener('click', () => {
      el.inputApiKey.type = el.inputApiKey.type === 'password' ? 'text' : 'password';
    });

    el.selectModel.addEventListener('change', () => {
      el.customModelField.classList.toggle('hidden', el.selectModel.value !== '__custom__');
    });

    el.rangeFontSize.addEventListener('input', () => {
      el.fontSizeValue.textContent = `${el.rangeFontSize.value}px`;
    });

    el.rangeStealthBrightness.addEventListener('input', () => {
      const hex = brightnessToHex(el.rangeStealthBrightness.value);
      el.stealthBrightnessValue.textContent = hex;
      el.stealthPreview.style.color = hex;
    });

    el.btnTestKey.addEventListener('click', runApiKeyTest);

    el.btnSaveSettings.addEventListener('click', () => {
      settings.apiKey = el.inputApiKey.value.trim();
      settings.model = getSelectedModelFromForm();
      settings.fontSize = clampInt(el.rangeFontSize.value, 16, 48, DEFAULT_SETTINGS.fontSize);
      settings.stealthBrightness = clampInt(
        el.rangeStealthBrightness.value,
        20,
        180,
        DEFAULT_SETTINGS.stealthBrightness
      );
      saveSettings();
      applyVisualSettings();
      closeSettings();
    });

    // Перезапуск камеры при возврате на вкладку (если ОС остановила трек)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (!videoTrack || videoTrack.readyState === 'ended') {
          const activeDevice = rearDevices[currentDeviceIndex]?.deviceId || null;
          startCamera(activeDevice);
        }
        if (stealthActive) {
          requestWakeLock();
        }
      }
    });

    initStealthEvents();
  }

  // ===== Инициализация =====
  applyVisualSettings();
  bindEvents();
  startCamera();
})();
