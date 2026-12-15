// Тренажёр аттестации учителей


const STORAGE_KEY = 'teacher-trainer-custom-v3';
const COUNTS_KEY = 'teacher-trainer-counts-v1';
const DEFAULT_INFORMATICS_HINT = '40 вопросов: 10 общих + 30 заданий';

// —— Кнопки главной: редактируемый текст и скрытие от пользователей ——
const BUTTON_KEYS = ['general_first', 'info_first', 'tasks_first', 'general_highest', 'info_highest', 'tasks_highest'];
const DEFAULT_BUTTON_LABELS = {
  general_first: 'Тренажёр общих вопросов',
  info_first: 'Тренажёр по информатике',
  tasks_first: 'Тренажёр по заданиям',
  general_highest: 'Тренажёр общих вопросов',
  info_highest: 'Тренажёр по информатике',
  tasks_highest: 'Тренажёр по заданиям'
};
function sanitizeButtonLabels(v) {
  const out = {};
  if (v && typeof v === 'object') {
    BUTTON_KEYS.forEach(function(k) {
      if (typeof v[k] === 'string') {
        const t = sanitizeText(v[k], 100).trim();
        if (t) out[k] = t;
      }
    });
  }
  return out;
}
function sanitizeButtonHidden(v) {
  const out = {};
  if (v && typeof v === 'object') {
    BUTTON_KEYS.forEach(function(k) { if (v[k]) out[k] = true; });
  }
  return out;
}


// —— Безопасность ——
function isSafeHttpUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const u = url.trim();
  try {
    const parsed = new URL(u, window.location.href);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function sanitizeUrl(url) {
  if (!url) return '';
  const u = String(url).trim();
  if (isSafeHttpUrl(u)) return u;
  return '';
}

function isSafeDataImageUrl(url) {
  if (!url || typeof url !== 'string') return false;
  // только изображения data:image/...;base64,
  return /^data:image\/(png|jpeg|jpg|gif|webp|bmp);base64,/i.test(url.trim());
}

function sanitizeImageSrc(src) {
  if (!src) return '';
  const s = String(src).trim();
  if (isSafeDataImageUrl(s)) return s;
  if (isSafeHttpUrl(s)) return s;
  return '';
}

function sanitizeText(s, maxLen) {
  let t = String(s == null ? '' : s);
  if (maxLen && t.length > maxLen) t = t.slice(0, maxLen);
  return t;
}

// —— Сжатие картинок перед сохранением ——
// Картинки хранятся как base64 прямо в документе Firebase, поэтому крупные
// исходники сильно замедляют загрузку данных. Пережимаем в JPEG с разумным
// максимальным размером стороны — это на порядок уменьшает вес документа.
function compressImageDataUrl(rawDataUrl, opts) {
  opts = opts || {};
  const maxDim = opts.maxDim || 1600;
  const quality = opts.quality || 0.82;
  return new Promise(function(resolve) {
    if (!rawDataUrl || /^data:image\/gif/i.test(rawDataUrl)) {
      // GIF не трогаем — canvas.toDataURL убьёт анимацию
      resolve(rawDataUrl);
      return;
    }
    try {
      const img = new Image();
      img.onload = function() {
        const w = img.naturalWidth, h = img.naturalHeight;
        if (!w || !h) { resolve(rawDataUrl); return; }
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        try {
          const canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, cw, ch);
          const out = canvas.toDataURL('image/jpeg', quality);
          // используем сжатый вариант, только если он реально меньше исходного
          resolve(out && out.length < rawDataUrl.length ? out : rawDataUrl);
        } catch (e) {
          resolve(rawDataUrl);
        }
      };
      img.onerror = function() { resolve(rawDataUrl); };
      img.src = rawDataUrl;
    } catch (e) {
      resolve(rawDataUrl);
    }
  });
}



let currentQuiz = {
  questions: [],
  index: 0,
  score: 0,
  type: null,
  level: null, // 'first' | 'highest'
  answered: false,
  selected: [],
  // per-question state: { answered, selected, wasCorrect, order }
  // order = permutation of option indices for display
  states: []
};

const QUIZ_PROGRESS_KEY = 'teacher-trainer-quiz-progress';

function saveQuizProgress() {
  try {
    if (!currentQuiz || !currentQuiz.questions || !currentQuiz.questions.length) {
      sessionStorage.removeItem(QUIZ_PROGRESS_KEY);
      return;
    }
    // не сохраняем огромные dataURL повторно лишний раз — уже в questions
    const payload = {
      quiz: currentQuiz,
      timerSeconds: typeof quizTimerSeconds === 'number' ? quizTimerSeconds : 0,
      savedAt: Date.now()
    };
    sessionStorage.setItem(QUIZ_PROGRESS_KEY, JSON.stringify(payload));
  } catch (e) {
    console.warn('Не удалось сохранить прогресс', e);
  }
}

function clearQuizProgress() {
  try { sessionStorage.removeItem(QUIZ_PROGRESS_KEY); } catch (e) {}
}

function restoreQuizProgress() {
  try {
    const raw = sessionStorage.getItem(QUIZ_PROGRESS_KEY);
    if (!raw) return false;
    const payload = JSON.parse(raw);
    if (!payload || !payload.quiz || !payload.quiz.questions || !payload.quiz.questions.length) {
      clearQuizProgress();
      return false;
    }
    currentQuiz = payload.quiz;
    quizTimerSeconds = payload.timerSeconds || 0;
    showPage('quiz-page');
    startQuizTimer(true); // continue without reset
    renderQuestion();
    return true;
  } catch (e) {
    console.warn('Не удалось восстановить прогресс', e);
    clearQuizProgress();
    return false;
  }
}

let quizTimerInterval = null;
let quizTimerSeconds = 0;

let manageMode = 'general'; // 'general' | 'informatics'
let manageLevel = 'first'; // 'first' | 'highest'
let activeSectorId = null;
let editingId = null; // { key, index } или null
let optionFieldCount = 0;

// —— Нормализация вопроса (поддержка старого формата correct: number) ——
function normalizeQuestion(q) {
  if (q && q.kind === 'task') return q;
  let correct = q.correct;
  if (!Array.isArray(correct)) {
    correct = typeof correct === 'number' ? [correct] : [];
  }
  return { ...q, correct };
}

function isMulti(q) {
  return Array.isArray(q.correct) && q.correct.length > 1;
}

// —— localStorage ——
function emptyStore() {
  return {
    siteTitle: 'Тренажёр для подготовки к аттестации учителей',
    extraBlocks: [],
    informaticsHintFirst: DEFAULT_INFORMATICS_HINT,
    informaticsHintHighest: DEFAULT_INFORMATICS_HINT,
    shareTasksFirst: false,
    shareTasksHighest: false,
    tasksSectorFilterFirst: null,
    tasksSectorFilterHighest: null,
    buttonLabels: {},
    buttonHidden: {},
    first: { general: [], sectors: [] },
    highest: { general: [], sectors: [] }
  };
}

function newSectorId() {
  return 's_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function levelKey() {
  return manageLevel === 'highest' ? 'highest' : 'first';
}

let cloudCache = null;
let cloudLoading = false;
let cloudSaveTimer = null;
const RTDB_PATH = 'content/main';

/** once('value') с таймаутом — чтобы загрузка не зависала навсегда */
function onceWithTimeout(ref, ms) {
  ms = ms || 15000;
  return new Promise(function(resolve, reject) {
    var settled = false;
    var timer = setTimeout(function() {
      if (settled) return;
      settled = true;
      reject(new Error('Таймаут ' + Math.round(ms / 1000) + 'с'));
    }, ms);
    try {
      ref.once('value', function(snap) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(snap);
      }, function(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err || new Error('Ошибка Firebase'));
      });
    } catch (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    }
  });
}

/** Ждём готовности Firebase (SDK + init) — кроссбраузерно */
function waitForFirebase(maxMs) {
  maxMs = maxMs || 20000;
  return new Promise(function(resolve, reject) {
    var start = Date.now();
    (function tick() {
      if (firebaseReady && window.firebase && firebase.database) {
        resolve(true);
        return;
      }
      if (Date.now() - start > maxMs) {
        reject(new Error('Firebase не готов'));
        return;
      }
      if (!window.firebase && typeof bootFirebase === 'function') {
        try { bootFirebase(); } catch (e) {}
      } else if (window.firebase && !firebaseReady) {
        try { initFirebase(); } catch (e) {}
      }
      setTimeout(tick, 100);
    })();
  });
}

function getDatabaseUrl() {
  var cfg = window.FIREBASE_CONFIG || {};
  var url = (cfg.databaseURL || 'https://trenezher-default-rtdb.firebaseio.com').replace(/\/$/, '');
  return url;
}

/** Чтение через REST API (работает без WebSocket, быстрее при блокировках) */
function restGet(path) {
  var url = getDatabaseUrl() + '/' + String(path || '').replace(/^\/+/, '') + '.json';
  return fetch(url, { method: 'GET', cache: 'no-store' })
    .then(function(res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
}

function restGetWithTimeout(path, ms) {
  ms = ms || 30000;
  return new Promise(function(resolve, reject) {
    var done = false;
    var t = setTimeout(function() {
      if (done) return;
      done = true;
      reject(new Error('REST таймаут ' + Math.round(ms / 1000) + 'с'));
    }, ms);
    restGet(path).then(function(data) {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(data);
    }).catch(function(e) {
      if (done) return;
      done = true;
      clearTimeout(t);
      reject(e);
    });
  });
}

/** SDK once, при неудаче — REST */
function loadPath(path, ms) {
  // Чтение сразу через REST — без 12с ожидания WebSocket SDK
  ms = ms || 60000;
  return restGetWithTimeout(path, ms);
}





// updatedAt сервера, на который были синхронизированы данные каждого уровня —
// позволяет не перекачивать уровень повторно, если он уже актуален
let categoryFreshness = { first: null, highest: null };

function toArray(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.filter(function(x) { return x != null; });
  if (typeof val === 'object') {
    return Object.keys(val)
      .filter(function(k) { return k !== 'length' && val[k] != null; })
      .sort(function(a, b) {
        const na = parseInt(a, 10);
        const nb = parseInt(b, 10);
        if (!isNaN(na) && !isNaN(nb)) return na - nb;
        return String(a).localeCompare(String(b));
      })
      .map(function(k) { return val[k]; });
  }
  return [];
}

function normalizeTaskItem(t) {
  if (!t || typeof t !== 'object') return t;
  const task = Object.assign({}, t);
  if (task.content) task.content = toArray(task.content);
  if (task.files) task.files = toArray(task.files);
  if (task.explanationBlocks) task.explanationBlocks = toArray(task.explanationBlocks);
  if (task.answerTable) {
    task.answerTable = toArray(task.answerTable).map(function(row) {
      return toArray(row);
    });
  }
  if (task.options) task.options = toArray(task.options);
  if (task.correct != null && !Array.isArray(task.correct)) {
    if (typeof task.correct === 'object') task.correct = toArray(task.correct);
  }
  return task;
}

function normalizeStore(data) {
  const store = emptyStore();
  if (!data || typeof data !== 'object') return store;
  function fixSide(side) {
    side = side || {};
    let sectors = toArray(side.sectors);
    const legacyTasks = toArray(side.tasks);
    if (!sectors.length && legacyTasks.length) {
      sectors = [{
        id: newSectorId(),
        name: 'Основной сектор',
        count: Math.min(30, legacyTasks.length),
        tasks: legacyTasks.filter(function(t) { return t && t.kind === 'task'; })
      }];
    }
    return {
      general: toArray(side.general).map(normalizeQuestion),
      sectors: sectors.map(function(s) {
        s = s || {};
        return {
          id: s.id || newSectorId(),
          name: s.name || 'Сектор',
          count: Math.max(0, parseInt(s.count, 10) || 0),
          tasks: toArray(s.tasks).map(normalizeTaskItem)
        };
      })
    };
  }
  store.first = fixSide(data.first);
  store.highest = fixSide(data.highest);
  if (data.siteTitle) store.siteTitle = sanitizeText(data.siteTitle, 200);
  store.informaticsHintFirst = data.informaticsHintFirst != null
    ? sanitizeText(data.informaticsHintFirst, 300)
    : DEFAULT_INFORMATICS_HINT;
  store.informaticsHintHighest = data.informaticsHintHighest != null
    ? sanitizeText(data.informaticsHintHighest, 300)
    : DEFAULT_INFORMATICS_HINT;
  store.extraBlocks = toArray(data.extraBlocks).map(function(b) {
    if (!b || typeof b !== 'object') return null;
    if (b.type === 'link') {
      return {
        type: 'link',
        text: sanitizeText(b.text, 500),
        url: sanitizeUrl(b.url)
      };
    }
    return { type: 'text', value: sanitizeText(b.value, 5000) };
  }).filter(Boolean);
  store.shareTasksFirst = !!data.shareTasksFirst;
  store.shareTasksHighest = !!data.shareTasksHighest;
  store.tasksSectorFilterFirst = (data.tasksSectorFilterFirst && typeof data.tasksSectorFilterFirst === 'object')
    ? data.tasksSectorFilterFirst : null;
  store.tasksSectorFilterHighest = (data.tasksSectorFilterHighest && typeof data.tasksSectorFilterHighest === 'object')
    ? data.tasksSectorFilterHighest : null;
  store.buttonLabels = sanitizeButtonLabels(data.buttonLabels);
  store.buttonHidden = sanitizeButtonHidden(data.buttonHidden);
  return store;
}

let cloudSynced = false;
let cloudWriteInFlight = false;
let lastCloudUpdatedAt = null;

function setSyncStatus(state, title) {
  const el = document.getElementById('sync-status');
  if (!el) return;
  el.classList.remove('syncing', 'ok', 'err');
  if (state === 'syncing') {
    el.classList.add('syncing');
    el.textContent = '⟳';
  } else if (state === 'ok') {
    el.classList.add('ok');
    el.textContent = '✓';
  } else if (state === 'err') {
    el.classList.add('err');
    el.textContent = '!';
  } else {
    el.textContent = '⟳';
  }
  el.title = title || 'Синхронизация';
}


function readLocalStore() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return normalizeStore(JSON.parse(raw));
  } catch (e) {}
  return emptyStore();
}



function countContent(data) {
  data = data || emptyStore();
  function sideCount(side) {
    side = side || {};
    const g = (side.general || []).length;
    const t = (side.sectors || []).reduce(function(s, sec) {
      return s + ((sec.tasks || []).length);
    }, 0);
    return g + t;
  }
  return sideCount(data.first) + sideCount(data.highest);
}

function cacheLocally(data) {
  try {
    const c = {
      firstG: (data.first && data.first.general || []).length,
      firstT: (data.first && data.first.sectors || []).reduce(function(s, sec) { return s + (sec.tasks || []).length; }, 0),
      highestG: (data.highest && data.highest.general || []).length,
      highestT: (data.highest && data.highest.sectors || []).reduce(function(s, sec) { return s + (sec.tasks || []).length; }, 0),
      siteTitle: data.siteTitle || '',
      updatedAt: data.updatedAt || null
    };
    localStorage.setItem(COUNTS_KEY, JSON.stringify(c));
  } catch (e) {}
  if (window._cacheLocalTimer) clearTimeout(window._cacheLocalTimer);
  window._cacheLocalTimer = setTimeout(function() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      console.warn('localStorage full/error', e);
      // попытка сохранить без картинок слишком сложна — хотя бы счётчики уже есть
    }
  }, 50);
}

function readCountsFast() {
  try {
    const raw = localStorage.getItem(COUNTS_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return null;
}










/** Всегда из памяти после синка; до синка — из local только как временный кэш */
function loadCustom() {
  if (cloudCache) return JSON.parse(JSON.stringify(cloudCache));
  const local = readLocalStore();
  if (countContent(local) > 0) {
    cloudCache = local;
    return JSON.parse(JSON.stringify(local));
  }
  return emptyStore();
}



/**
 * Сохранение: сначала в Firebase (источник правды), потом локальный кэш.
 * Без успешной записи в облако другие устройства данные не увидят.
 */
function saveCustom(data) {
  const normalized = normalizeStore(data);
  // Если галочки «Общие» на обеих категориях — задания синхронизируются
  if (normalized.shareTasksFirst && normalized.shareTasksHighest) {
    if (manageMode === 'informatics') {
      const src = manageLevel === 'highest' ? 'highest' : 'first';
      const dst = src === 'first' ? 'highest' : 'first';
      normalized[dst].sectors = JSON.parse(JSON.stringify(normalized[src].sectors || []));
    } else {
      normalized.highest.sectors = JSON.parse(JSON.stringify(normalized.first.sectors || []));
    }
  }
  cloudCache = normalized;
  cloudSynced = true;
  cacheLocally(normalized);
  updateCustomCounts();
  setSyncStatus('syncing', 'Сохранение…');
  scheduleCloudSave(normalized);
}



function scheduleCloudSave(data) {
  if (!firebaseReady || !window.firebase || !firebase.database) return;
  const user = firebase.auth().currentUser;
  if (!user || user.uid !== ADMIN_UID) return;
  if (cloudSaveTimer) clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(function() {
    pushToCloud(data);
  }, 250);
}






function pushToCloud(data) {
  return new Promise(function(resolve, reject) {
    try {
      if (!firebaseReady || !window.firebase || !firebase.database) {
        setSyncStatus('err', 'Нет Realtime Database');
        resolve(false);
        return;
      }
      const user = firebase.auth().currentUser;
      if (!user || user.uid !== ADMIN_UID) {
        setSyncStatus('err', 'Нет прав записи');
        resolve(false);
        return;
      }
      const payload = normalizeStore(data || cloudCache || emptyStore());
      const updatedAt = new Date().toISOString();
      lastCloudUpdatedAt = updatedAt;
      cloudWriteInFlight = true;
      setSyncStatus('syncing', 'Отправка…');

      const base = firebase.database().ref(RTDB_PATH);
      // точечная запись по веткам — быстрее, чем один огромный set всего объекта
      const updates = {};
      updates[RTDB_PATH + '/first'] = payload.first;
      updates[RTDB_PATH + '/highest'] = payload.highest;
      updates[RTDB_PATH + '/siteTitle'] = payload.siteTitle || '';
      updates[RTDB_PATH + '/informaticsHintFirst'] = payload.informaticsHintFirst || '';
      updates[RTDB_PATH + '/informaticsHintHighest'] = payload.informaticsHintHighest || '';
      updates[RTDB_PATH + '/extraBlocks'] = payload.extraBlocks || [];
      updates[RTDB_PATH + '/shareTasksFirst'] = !!payload.shareTasksFirst;
      updates[RTDB_PATH + '/shareTasksHighest'] = !!payload.shareTasksHighest;
      updates[RTDB_PATH + '/tasksSectorFilterFirst'] = payload.tasksSectorFilterFirst || null;
      updates[RTDB_PATH + '/tasksSectorFilterHighest'] = payload.tasksSectorFilterHighest || null;
      updates[RTDB_PATH + '/buttonLabels'] = sanitizeButtonLabels(payload.buttonLabels);
      updates[RTDB_PATH + '/buttonHidden'] = sanitizeButtonHidden(payload.buttonHidden);
      updates[RTDB_PATH + '/updatedAt'] = updatedAt;
      updates[RTDB_PATH + '/updatedBy'] = user.uid;

      firebase.database().ref().update(updates)
        .then(function() {
          cloudWriteInFlight = false;
          cloudCache = payload;
          cloudSynced = true;
          cacheLocally(payload);
          setSyncStatus('ok', 'Синхронизировано: ' + countContent(payload) + ' элементов');
          updateCustomCounts();
          resolve(true);
        })
        .catch(function(e) {
          cloudWriteInFlight = false;
          setSyncStatus('err', 'Ошибка записи');
          console.error(e);
          appAlert('Не удалось сохранить в Firebase.\n' + (e.message || e));
          reject(e);
        });
    } catch (e) {
      cloudWriteInFlight = false;
      setSyncStatus('err', 'Ошибка');
      reject(e);
    }
  });
}
function pushToRealtime(data) { return pushToCloud(data); }


function applyCloudData(val, fromListen) {
  if (!val) return;
  const form = document.getElementById('question-form');
  const formOpen = form && !form.classList.contains('hidden');
  if (fromListen && formOpen && isAdmin()) return;
  if (fromListen && cloudWriteInFlight) return;

  if (val.updatedAt && lastCloudUpdatedAt && val.updatedAt < lastCloudUpdatedAt) return;
  if (val.updatedAt) lastCloudUpdatedAt = val.updatedAt;

  const data = normalizeStore(val);
  // пропуск лишней перерисовки, если объём тот же и это listener
  if (fromListen && cloudCache && countContent(data) === countContent(cloudCache) &&
      data.updatedAt === cloudCache.updatedAt) {
    return;
  }
  cloudCache = data;
  cloudSynced = true;
  cacheLocally(data);
  setSyncStatus('ok', 'Обновлено: ' + countContent(data) + ' элементов');
  updateCustomCounts();
  applyHomeSettings();
  const manage = document.getElementById('manage-page');
  if (manage && manage.classList.contains('active') && !formOpen) {
    renderQuestionsList();
  }
}



function pullFromCloud() {
  if (cloudLoading && window._pullInFlight) return window._pullInFlight;
  cloudLoading = true;
  setSyncStatus('syncing', 'Загрузка…');

  window._pullInFlight = Promise.all([
    loadPath(RTDB_PATH + '/first', 90000),
    loadPath(RTDB_PATH + '/highest', 90000),
    loadPath(RTDB_PATH + '/siteTitle', 20000),
    loadPath(RTDB_PATH + '/extraBlocks', 20000),
    loadPath(RTDB_PATH + '/updatedAt', 20000),
    loadPath(RTDB_PATH + '/informaticsHintFirst', 20000),
    loadPath(RTDB_PATH + '/informaticsHintHighest', 20000),
    loadPath(RTDB_PATH + '/shareTasksFirst', 20000),
    loadPath(RTDB_PATH + '/shareTasksHighest', 20000),
    loadPath(RTDB_PATH + '/tasksSectorFilterFirst', 20000),
    loadPath(RTDB_PATH + '/tasksSectorFilterHighest', 20000),
    loadPath(RTDB_PATH + '/buttonLabels', 20000),
    loadPath(RTDB_PATH + '/buttonHidden', 20000)
  ]).then(function(results) {
    cloudLoading = false;
    window._pullInFlight = null;
    function mapSide(val) {
      if (!val) return { general: [], sectors: [] };
      return {
        general: toArray(val.general).map(normalizeQuestion),
        sectors: toArray(val.sectors).map(function(s) {
          s = s || {};
          return {
            id: s.id || newSectorId(),
            name: s.name || 'Сектор',
            count: Math.max(0, parseInt(s.count, 10) || 0),
            tasks: toArray(s.tasks).map(normalizeTaskItem)
          };
        })
      };
    }
    var store = emptyStore();
    store.first = mapSide(results[0]);
    store.highest = mapSide(results[1]);
    if (results[2]) store.siteTitle = sanitizeText(String(results[2]), 200);
    if (results[3]) {
      store.extraBlocks = toArray(results[3]).map(function(b) {
        if (!b || typeof b !== 'object') return null;
        if (b.type === 'link') {
          return { type: 'link', text: sanitizeText(b.text, 500), url: sanitizeUrl(b.url) };
        }
        return { type: 'text', value: sanitizeText(b.value, 5000) };
      }).filter(Boolean);
    }
    if (results[4]) lastCloudUpdatedAt = results[4];
    store.updatedAt = results[4] || null;
    if (results[5] != null) store.informaticsHintFirst = sanitizeText(String(results[5]), 300);
    if (results[6] != null) store.informaticsHintHighest = sanitizeText(String(results[6]), 300);
    store.shareTasksFirst = !!results[7];
    store.shareTasksHighest = !!results[8];
    store.tasksSectorFilterFirst = (results[9] && typeof results[9] === 'object') ? results[9] : null;
    store.tasksSectorFilterHighest = (results[10] && typeof results[10] === 'object') ? results[10] : null;
    store.buttonLabels = sanitizeButtonLabels(results[11]);
    store.buttonHidden = sanitizeButtonHidden(results[12]);
    categoryFreshness.first = results[4] || null;
    categoryFreshness.highest = results[4] || null;
    cloudCache = store;
    cloudSynced = true;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch (e) {
      console.warn(e);
    }
    cacheLocally(store);
    updateCustomCounts();
    applyHomeSettings();
    setSyncStatus('ok', 'Загружено: ' + countContent(store));
    return true;
  }).catch(function(e) {
    cloudLoading = false;
    window._pullInFlight = null;
    console.error('pullFromCloud', e);
    if (!cloudCache) cloudCache = readLocalStore();
    cloudSynced = true;
    setSyncStatus(countContent(cloudCache) ? 'ok' : 'err', (e && e.message) || 'Ошибка');
    return false;
  });
  return window._pullInFlight;
}
function pullFromRealtime() { return pullFromCloud(); }
function migrateFromRtdbIfNeeded() { return Promise.resolve(false); }

function pullFromRealtime() { return pullFromCloud(); }
function migrateFromRtdbIfNeeded() { return Promise.resolve(false); }

function pullFromRealtime() { return pullFromCloud(); }
function migrateFromRtdbIfNeeded() { return Promise.resolve(false); }

function pullFromRealtime() { return pullFromCloud(); }
function migrateFromRtdbIfNeeded() { return Promise.resolve(false); }

/**
 * Лёгкая загрузка: только заголовок сайта, доп.блоки и метка updatedAt —
 * без самих вопросов/заданий/картинок. Этого достаточно для главной страницы;
 * конкретный уровень (first/highest) подгружается лениво через pullCategory,
 * когда пользователь реально открывает тест или раздел управления.
 */
function pullMetaFromCloud() {
  setSyncStatus('syncing', 'Связь…');
  // REST-first: не зависит от WebSocket
  return Promise.all([
    loadPath(RTDB_PATH + '/siteTitle', 25000),
    loadPath(RTDB_PATH + '/extraBlocks', 25000),
    loadPath(RTDB_PATH + '/updatedAt', 25000),
    loadPath(RTDB_PATH + '/informaticsHintFirst', 25000),
    loadPath(RTDB_PATH + '/informaticsHintHighest', 25000),
    loadPath(RTDB_PATH + '/buttonLabels', 25000),
    loadPath(RTDB_PATH + '/buttonHidden', 25000)
  ]).then(function(results) {
    if (!cloudCache) cloudCache = readLocalStore() || emptyStore();
    var titleVal = results[0];
    var blocksVal = results[1];
    var updatedVal = results[2];
    var hintFirst = results[3];
    var hintHighest = results[4];
    cloudCache.buttonLabels = sanitizeButtonLabels(results[5]);
    cloudCache.buttonHidden = sanitizeButtonHidden(results[6]);
    if (titleVal) cloudCache.siteTitle = sanitizeText(String(titleVal), 200);
    if (hintFirst != null) cloudCache.informaticsHintFirst = sanitizeText(String(hintFirst), 300);
    if (hintHighest != null) cloudCache.informaticsHintHighest = sanitizeText(String(hintHighest), 300);
    if (blocksVal) {
      cloudCache.extraBlocks = toArray(blocksVal).map(function(b) {
        if (!b || typeof b !== 'object') return null;
        if (b.type === 'link') {
          return { type: 'link', text: sanitizeText(b.text, 500), url: sanitizeUrl(b.url) };
        }
        return { type: 'text', value: sanitizeText(b.value, 5000) };
      }).filter(Boolean);
    }
    if (updatedVal) lastCloudUpdatedAt = updatedVal;
    cloudCache.updatedAt = updatedVal || null;
    cloudSynced = true;
    cacheLocally(cloudCache);
    setSyncStatus('ok', 'Онлайн');
    return true;
  }).catch(function(e) {
    console.error('pullMeta', e);
    if (!cloudCache) cloudCache = readLocalStore();
    cloudSynced = true;
    setSyncStatus(countContent(cloudCache) ? 'ok' : 'err', (e && e.message) || 'Нет связи');
    return false;
  });
}




/** Точечно обновляет только те категории (first/highest), которые уже были
 * загружены в текущей сессии — вместо перекачки всего документа целиком. */
function refreshLoadedCategories() {
  const jobs = [];
  ['first', 'highest'].forEach(function(lk) {
    const side = cloudCache && cloudCache[lk];
    const hasContent = side && (
      (side.general && side.general.length) ||
      (side.sectors && side.sectors.length)
    );
    if (hasContent) jobs.push(pullCategory(lk));
  });
  return Promise.all(jobs).then(function() {
    updateCustomCounts();
    applyHomeSettings();
    const manage = document.getElementById('manage-page');
    if (manage && manage.classList.contains('active')) renderQuestionsList();
  });
}



/** Загрузка из облака — для всех устройств (ПК и телефон) */

/** Быстрая загрузка одной категории (first|highest) без всего документа */
function pullCategory(levelKey, parts) {
  levelKey = levelKey === 'highest' ? 'highest' : 'first';
  parts = parts || ['general', 'sectors'];
  if (!cloudCache) cloudCache = readLocalStore() || emptyStore();
  if (!cloudCache[levelKey]) cloudCache[levelKey] = { general: [], sectors: [] };

  setSyncStatus('syncing', 'Загрузка…');
  var base = RTDB_PATH + '/' + levelKey;
  var jobs = [];

  if (parts.indexOf('general') >= 0) {
    jobs.push(loadPath(base + '/general', 90000).then(function(val) {
      var arr = toArray(val).map(normalizeQuestion);
      cloudCache[levelKey].general = arr;
      console.log('loaded general', levelKey, arr.length);
    }));
  }
  if (parts.indexOf('sectors') >= 0) {
    jobs.push(loadPath(base + '/sectors', 90000).then(function(val) {
      cloudCache[levelKey].sectors = toArray(val).map(function(s) {
        s = s || {};
        return {
          id: s.id || newSectorId(),
          name: s.name || 'Сектор',
          count: Math.max(0, parseInt(s.count, 10) || 0),
          tasks: toArray(s.tasks).map(normalizeTaskItem)
        };
      });
      var tc = cloudCache[levelKey].sectors.reduce(function(n, s) {
        return n + (s.tasks || []).length;
      }, 0);
      console.log('loaded sectors', levelKey, 'tasks', tc);
    }));
  }
  jobs.push(loadPath(RTDB_PATH + '/updatedAt', 20000).then(function(u) {
    if (u) lastCloudUpdatedAt = u;
    categoryFreshness[levelKey] = u || null;
    cloudCache.updatedAt = u || null;
  }).catch(function() {}));

  return Promise.all(jobs).then(function() {
    cloudSynced = true;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cloudCache));
    } catch (e) {
      console.warn('localStorage', e);
    }
    cacheLocally(cloudCache);
    updateCustomCounts();
    setSyncStatus('ok', 'Готово');
    return cloudCache[levelKey];
  }).catch(function(e) {
    console.error('pullCategory', e);
    setSyncStatus('err', (e && e.message) || 'Ошибка загрузки');
    return cloudCache[levelKey];
  });
}






/** Загружает уровень, только если он ещё не подтягивался в этой сессии
 * или устарел (сервер сообщил новый updatedAt после последней синхронизации
 * этого уровня) — иначе просто отдаёт то, что уже в памяти. */
function ensureCategoryLoaded(level, parts, force) {
  var lk = level === 'highest' ? 'highest' : 'first';
  parts = parts || ['general', 'sectors'];
  if (!cloudCache) cloudCache = readLocalStore() || emptyStore();
  var side = cloudCache[lk] || { general: [], sectors: [] };

  var needG = parts.indexOf('general') >= 0;
  var needS = parts.indexOf('sectors') >= 0;
  var hasG = !needG || (side.general && side.general.length > 0);
  var hasS = !needS || (side.sectors && side.sectors.length > 0);

  // force или пусто — грузим из Firebase
  if (!force && hasG && hasS) {
    return Promise.resolve(side);
  }

  function attempt(left) {
    return pullCategory(lk, parts).then(function(s) {
      var side2 = s || cloudCache[lk] || { general: [], sectors: [] };
      var okG = !needG || (side2.general && side2.general.length);
      var okS = !needS || (side2.sectors && side2.sectors.length);
      if ((okG || !needG) && (okS || !needS)) return side2;
      if (left <= 1) return side2;
      return new Promise(function(resolve) {
        setTimeout(function() { resolve(attempt(left - 1)); }, 1200);
      });
    });
  }
  return attempt(3);
}





function ensureDataLoaded(force) {
  if (!cloudCache) {
    const local = readLocalStore();
    cloudCache = countContent(local) > 0 ? local : emptyStore();
  }
  if (!firebaseReady || !window.firebase || !firebase.database) {
    cloudSynced = true;
    return Promise.resolve(JSON.parse(JSON.stringify(cloudCache)));
  }
  if (!force && countContent(cloudCache) > 0) {
    if (!cloudSynced) {
      pullFromCloud(); // фон, без await
    }
    return Promise.resolve(JSON.parse(JSON.stringify(cloudCache)));
  }
  if (!force) {
    pullFromCloud();
    return Promise.resolve(JSON.parse(JSON.stringify(cloudCache)));
  }
  return pullFromCloud().then(function() {
    return JSON.parse(JSON.stringify(cloudCache || emptyStore()));
  });
}







function mergeStores(a, b) {
  a = normalizeStore(a || emptyStore());
  b = normalizeStore(b || emptyStore());
  const out = emptyStore();
  out.siteTitle = a.siteTitle || b.siteTitle;
  out.informaticsHintFirst = a.informaticsHintFirst != null ? a.informaticsHintFirst : b.informaticsHintFirst;
  out.informaticsHintHighest = a.informaticsHintHighest != null ? a.informaticsHintHighest : b.informaticsHintHighest;
  out.extraBlocks = (a.extraBlocks && a.extraBlocks.length >= (b.extraBlocks || []).length)
    ? a.extraBlocks : (b.extraBlocks || []);
  ['first', 'highest'].forEach(function(side) {
    const ag = (a[side].general || []).length;
    const bg = (b[side].general || []).length;
    const as = (a[side].sectors || []).reduce(function(s, sec) { return s + (sec.tasks || []).length; }, 0);
    const bs = (b[side].sectors || []).reduce(function(s, sec) { return s + (sec.tasks || []).length; }, 0);
    out[side] = {
      general: ag >= bg ? a[side].general : b[side].general,
      sectors: as >= bs ? a[side].sectors : b[side].sectors
    };
  });
  return out;
}

/** Один раз: залить с ПК более полные данные в облако после входа админа */
function syncLocalToCloudIfNeeded(snapshotBeforePull) {
  // локальное хранение отключено — синхронизация только через Realtime Database
  return Promise.resolve(false);
}



function listenCloud() {
  // Live-listener только если SDK реально на связи; иначе REST при открытии/синхронизации
  if (!firebaseReady || !window.firebase || !firebase.database) return;
  try {
    var ref = firebase.database().ref(RTDB_PATH + '/updatedAt');
    ref.off();
    ref.on('value', function(snap) {
      if (cloudWriteInFlight) return;
      var ts = snap.val();
      if (!ts) return;
      if (lastCloudUpdatedAt && ts === lastCloudUpdatedAt) return;
      if (window._syncDebounce) clearTimeout(window._syncDebounce);
      window._syncDebounce = setTimeout(function() {
        lastCloudUpdatedAt = ts;
        // лёгкое обновление через REST
        Promise.all([
          pullMetaFromCloud(),
          pullCategory('first', ['general', 'sectors']),
          pullCategory('highest', ['general', 'sectors'])
        ]).then(function() {
          updateCustomCounts();
          applyHomeSettings();
        });
      }, 500);
    }, function(err) {
      console.warn('listenCloud off', err && err.message);
    });
  } catch (e) {
    console.warn('listenCloud', e);
  }
}
function listenRealtime() { listenCloud(); }

function listenRealtime() { listenCloud(); }

function forceFullSync() {
  setSyncStatus('syncing', 'Синхронизация…');
  cloudLoading = false;
  window._pullInFlight = null;
  // сброс «свежести», чтобы точно перекачать
  categoryFreshness = { first: null, highest: null };
  return waitForFirebase(20000).then(function() {
    return Promise.all([
      pullCategory('first', ['general', 'sectors']),
      pullCategory('highest', ['general', 'sectors']),
      pullMetaFromCloud()
    ]);
  }).then(function() {
    updateCustomCounts();
    applyHomeSettings();
    var manage = document.getElementById('manage-page');
    if (manage && manage.classList.contains('active')) renderQuestionsList();
    var n = countContent(cloudCache || emptyStore());
    if (n) setSyncStatus('ok', 'Синхронизировано: ' + n);
    else setSyncStatus('err', 'Пусто — проверьте Firebase');
    console.log('force sync', n);
  }).catch(function(e) {
    setSyncStatus('err', (e && e.message) || 'Сбой');
  });
}






function autoResizeTitle(el) {
  if (!el) el = document.getElementById('site-title');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.max(el.scrollHeight, 40) + 'px';
}

function autoResizeHint(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.max(el.scrollHeight, 28) + 'px';
}

function applyHomeSettings() {
  const data = loadCustom();
  const titleEl = document.getElementById('site-title');
  if (titleEl) {
    titleEl.value = data.siteTitle || 'Тренажёр для подготовки к аттестации учителей';
    document.title = titleEl.value;
    autoResizeTitle(titleEl);
  }
  applyInformaticsHints(data);
  applyButtonSettings(data);
  renderExtraBlocks();
  updateShareTasksUI();
  renderTasksSectorFilters();
}

function applyInformaticsHints(data) {
  data = data || loadCustom();
  var firstEl = document.getElementById('info-hint-first');
  var highestEl = document.getElementById('info-hint-highest');
  var firstVal = data.informaticsHintFirst != null ? data.informaticsHintFirst : DEFAULT_INFORMATICS_HINT;
  var highestVal = data.informaticsHintHighest != null ? data.informaticsHintHighest : DEFAULT_INFORMATICS_HINT;
  if (firstEl && firstEl.value !== firstVal) firstEl.value = firstVal;
  if (highestEl && highestEl.value !== highestVal) highestEl.value = highestVal;
  if (firstEl) autoResizeHint(firstEl);
  if (highestEl) autoResizeHint(highestEl);
}

function saveInformaticsHint(level, value) {
  if (!isAdmin()) return;
  const data = loadCustom();
  const key = level === 'highest' ? 'informaticsHintHighest' : 'informaticsHintFirst';
  data[key] = sanitizeText(value, 300);
  saveCustom(data);
  const el = document.getElementById(level === 'highest' ? 'info-hint-highest' : 'info-hint-first');
  if (el) autoResizeHint(el);
}

function saveSiteTitle(value) {
  if (!isAdmin()) return;
  const data = loadCustom();
  data.siteTitle = (value || '').trim() || 'Тренажёр для подготовки к аттестации учителей';
  saveCustom(data);
  document.title = data.siteTitle;
  const titleEl = document.getElementById('site-title');
  if (titleEl) {
    if (titleEl.value !== data.siteTitle) titleEl.value = data.siteTitle;
    autoResizeTitle(titleEl);
  }
}

function addExtraBlock(type) {
  if (!requireAdmin()) return;
  const data = loadCustom();
  if (!Array.isArray(data.extraBlocks)) data.extraBlocks = [];
  if (type === 'link') {
    data.extraBlocks.push({ type: 'link', text: 'Текст ссылки', url: 'https://' });
  } else {
    data.extraBlocks.push({ type: 'text', value: '' });
  }
  saveCustom(data);
  renderExtraBlocks();
}

function updateExtraBlock(index, field, value) {
  if (!isAdmin()) return;
  const data = loadCustom();
  if (!data.extraBlocks || !data.extraBlocks[index]) return;
  if (field === 'url') {
    value = sanitizeUrl(value);
    if (!value && String(arguments[2] || '').trim()) {
      appAlert('Разрешены только ссылки http:// и https://');
    }
  } else {
    value = sanitizeText(value, 5000);
  }
  data.extraBlocks[index][field] = value;
  saveCustom(data);
  if (field === 'url') renderExtraBlocks();
}

function removeExtraBlock(index) {
  if (!requireAdmin()) return;
  const data = loadCustom();
  if (!data.extraBlocks) return;
  data.extraBlocks.splice(index, 1);
  saveCustom(data);
  renderExtraBlocks();
}

function moveExtraBlock(index, dir) {
  if (!isAdmin()) return;
  const data = loadCustom();
  const blocks = data.extraBlocks || [];
  const j = index + dir;
  if (j < 0 || j >= blocks.length) return;
  const tmp = blocks[index];
  blocks[index] = blocks[j];
  blocks[j] = tmp;
  saveCustom(data);
  renderExtraBlocks();
}

function extraMoveBtns(i, total) {
  return '<div class="extra-move">' +
    '<button type="button" class="btn-sm" onclick="moveExtraBlock(' + i + ', -1)" title="Выше" ' + (i === 0 ? 'disabled' : '') + '>↑</button>' +
    '<button type="button" class="btn-sm" onclick="moveExtraBlock(' + i + ', 1)" title="Ниже" ' + (i >= total - 1 ? 'disabled' : '') + '>↓</button>' +
    '</div>';
}

function renderExtraBlocks() {
  const box = document.getElementById('extra-blocks');
  if (!box) return;
  const data = loadCustom();
  const blocks = data.extraBlocks || [];
  if (!blocks.length) {
    box.innerHTML = isAdmin() ? '<p class="form-hint" style="margin:0">Можно добавить текст или ссылку под карточками категорий.</p>' : '';
    return;
  }
  const n = blocks.length;
  const admin = isAdmin();
  if (!admin) {
    box.innerHTML = blocks.map(function(b) {
      if (b.type === 'link') {
        const href = sanitizeUrl(b.url);
        const label = b.text || b.url || 'Ссылка';
        if (!href) {
          return '<div class="extra-item" style="border:none;box-shadow:none;background:transparent;padding:4px 0">' +
            '<span>' + escapeHtml(label) + '</span></div>';
        }
        return '<div class="extra-item" style="border:none;box-shadow:none;background:transparent;padding:4px 0">' +
          '<a class="extra-link-preview" href="' + escapeAttr(href) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(label) + '</a></div>';
      }
      return '<div class="extra-item" style="border:none;box-shadow:none;background:transparent;padding:4px 0"><div class="content-text">' +
        escapeHtml(b.value || '') + '</div></div>';
    }).join('');
    return;
  }
  box.innerHTML = blocks.map(function(b, i) {
    const moves = extraMoveBtns(i, n);
    if (b.type === 'link') {
      return '<div class="extra-item">' + moves +
        '<div class="link-fields">' +
        '<input type="text" value="' + escapeAttr(b.text || '') + '" placeholder="Текст ссылки" onchange="updateExtraBlock(' + i + ', \'text\', this.value)">' +
        '<input type="url" value="' + escapeAttr(b.url || '') + '" placeholder="https://..." onchange="updateExtraBlock(' + i + ', \'url\', this.value)">' +
        (sanitizeUrl(b.url) ? '<a class="extra-link-preview" href="' + escapeAttr(sanitizeUrl(b.url)) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(b.text || b.url) + '</a>' : '') +
        '</div>' +
        '<button type="button" class="btn-remove" onclick="removeExtraBlock(' + i + ')" title="Удалить">×</button>' +
        '</div>';
    }
    return '<div class="extra-item">' + moves +
      '<textarea rows="2" placeholder="Текст..." onchange="updateExtraBlock(' + i + ', \'value\', this.value)">' + escapeHtml(b.value || '') + '</textarea>' +
      '<button type="button" class="btn-remove" onclick="removeExtraBlock(' + i + ')" title="Удалить">×</button>' +
      '</div>';
  }).join('');
}

function updateCustomCounts() {
  const set = function(id, n, label) {
    const el = document.getElementById(id);
    if (el) el.textContent = n > 0 ? (label + ': ' + n) : '';
  };
  function setCat(id, q, t) {
    const el = document.getElementById(id);
    if (!el) return;
    // (вопросы, задания) — показываем всегда, даже если 0
    el.textContent = '(' + q + ', ' + t + ')';
  }
  // если полный кэш ещё не разобран — берём лёгкие счётчики
  if (!cloudCache || !countContent(cloudCache)) {
    const c = readCountsFast();
    if (c) {
      set('count-general-first', c.firstG || 0, 'Ваших');
      set('count-tasks-first', c.firstT || 0, 'Ваших');
      set('count-general-highest', c.highestG || 0, 'Ваших');
      set('count-tasks-highest', c.highestT || 0, 'Ваших');
      setCat('cat-counts-first', c.firstG || 0, c.firstT || 0);
      setCat('cat-counts-highest', c.highestG || 0, c.highestT || 0);
      return;
    }
  }
  const data = loadCustom();
  function taskCount(side) {
    return (side.sectors || []).reduce(function(s, sec) { return s + (sec.tasks || []).length; }, 0);
  }
  const fg = (data.first.general || []).length;
  let ft = taskCount(data.first);
  const hg = (data.highest.general || []).length;
  let ht = taskCount(data.highest);
  if (data.shareTasksFirst && data.shareTasksHighest) {
    const shared = Math.max(ft, ht);
    ft = shared;
    ht = shared;
  }
  set('count-general-first', fg, 'Ваших');
  set('count-tasks-first', ft, 'Ваших');
  set('count-general-highest', hg, 'Ваших');
  set('count-tasks-highest', ht, 'Ваших');
  setCat('cat-counts-first', fg, ft);
  setCat('cat-counts-highest', hg, ht);
  if (typeof renderTasksSectorFilters === 'function') renderTasksSectorFilters();
}


// —— Кнопки главной: текст и видимость ——
function getButtonLabel(key, data) {
  data = data || loadCustom();
  const labels = data.buttonLabels || {};
  return labels[key] || DEFAULT_BUTTON_LABELS[key] || '';
}

function applyButtonSettings(data) {
  data = data || loadCustom();
  const hidden = data.buttonHidden || {};
  document.querySelectorAll('[data-btn-key]').forEach(function(btn) {
    const label = getButtonLabel(btn.getAttribute('data-btn-key'), data);
    if (btn.textContent !== label) btn.textContent = label;
  });
  document.querySelectorAll('[data-btn-vis]').forEach(function(cb) {
    cb.checked = !!hidden[cb.getAttribute('data-btn-vis')];
  });
  document.querySelectorAll('[data-btn-row]').forEach(function(row) {
    row.classList.toggle('btn-row-hidden', !!hidden[row.getAttribute('data-btn-row')]);
  });
}

function setButtonHidden(key, checked) {
  if (BUTTON_KEYS.indexOf(key) < 0) return;
  if (!requireAdmin()) { applyButtonSettings(); return; }
  const data = loadCustom();
  const hidden = Object.assign({}, data.buttonHidden || {});
  if (checked) hidden[key] = true; else delete hidden[key];
  data.buttonHidden = hidden;
  saveCustom(data);
  applyButtonSettings(data);
}

let editingButtonKey = null;

function editButtonLabel(key) {
  if (BUTTON_KEYS.indexOf(key) < 0) return;
  if (!requireAdmin()) return;
  const modal = document.getElementById('btn-edit-modal');
  const input = document.getElementById('btn-edit-input');
  if (!modal || !input) return;
  editingButtonKey = key;
  input.value = getButtonLabel(key);
  modal.classList.remove('hidden');
  setTimeout(function() { input.focus(); input.select(); }, 50);
}

function closeButtonEdit() {
  const modal = document.getElementById('btn-edit-modal');
  if (modal) modal.classList.add('hidden');
  editingButtonKey = null;
}

function saveButtonEdit(useDefault) {
  if (!editingButtonKey || !requireAdmin()) return;
  const input = document.getElementById('btn-edit-input');
  const text = useDefault ? '' : sanitizeText(input ? input.value : '', 100).trim();
  const data = loadCustom();
  const labels = Object.assign({}, data.buttonLabels || {});
  if (!text || text === DEFAULT_BUTTON_LABELS[editingButtonKey]) delete labels[editingButtonKey];
  else labels[editingButtonKey] = text;
  data.buttonLabels = labels;
  saveCustom(data);
  applyButtonSettings(data);
  closeButtonEdit();
}

function resetButtonEdit() { saveButtonEdit(true); }

// —— Все вопросы с правильными ответами ——
function allBlocksHtml(blocks, alt) {
  return (blocks || []).map(function(b) {
    if (!b) return '';
    if (b.type === 'image') {
      const src = sanitizeImageSrc(b.value);
      return src ? '<img class="all-img" loading="lazy" src="' + escapeAttr(src) + '" alt="' + escapeAttr(alt) + '">' : '';
    }
    return '<div class="all-text">' + escapeHtml(b.value) + '</div>';
  }).join('');
}

function allGeneralHtml(q, n) {
  q = normalizeQuestion(q);
  const correct = q.correct || [];
  const opts = (q.options || []).map(function(o, i) {
    const ok = correct.indexOf(i) >= 0;
    return '<li class="' + (ok ? 'all-opt-correct' : '') + '"><span class="all-mark">' + (ok ? '✓' : '') + '</span><span>' + escapeHtml(o) + '</span></li>';
  }).join('');
  const expl = q.explanation ? '<div class="all-expl"><b>Пояснение:</b> ' + escapeHtml(q.explanation) + '</div>' : '';
  return '<article class="all-item"><div class="all-num">' + n + '</div><div class="all-body">' +
    '<div class="all-q">' + escapeHtml(q.text) + '</div><ul class="all-options">' + opts + '</ul>' + expl +
    '</div></article>';
}

function allTaskHtml(q, n) {
  let content = q.content;
  if (!content || !content.length) {
    content = [];
    if (q.taskImage) content.push({ type: 'image', value: q.taskImage });
    if (q.text) content.push({ type: 'text', value: q.text });
  }
  let answer;
  if (q.answerType === 'table') {
    answer = '<div class="table-scroll"><table class="all-table"><tbody>' +
      (q.answerTable || []).map(function(row) {
        return '<tr>' + toArray(row).map(function(c) { return '<td>' + escapeHtml(c) + '</td>'; }).join('') + '</tr>';
      }).join('') + '</tbody></table></div>';
  } else {
    answer = '<div class="all-text">' + escapeHtml(q.answerText) + '</div>';
  }
  let expl = q.explanationBlocks;
  if (!expl || !expl.length) {
    expl = [];
    if (q.explanationType === 'image' && q.explanationImage) expl.push({ type: 'image', value: q.explanationImage });
    else if (q.explanation) expl.push({ type: 'text', value: q.explanation });
  }
  const files = (q.files && q.files.length)
    ? '<div class="all-files">Файлы: ' + q.files.map(function(f) { return escapeHtml(f && f.name); }).join(', ') + '</div>' : '';
  return '<article class="all-item"><div class="all-num">' + n + '</div><div class="all-body">' +
    (q.title ? '<div class="all-q">' + escapeHtml(q.title) + '</div>' : '') +
    allBlocksHtml(content, 'Задание') + files +
    '<div class="all-answer"><div class="all-label">Правильный ответ:</div>' + answer + '</div>' +
    (expl.length ? '<div class="all-expl"><div class="all-label">Пояснение:</div>' + allBlocksHtml(expl, 'Пояснение') + '</div>' : '') +
    '</div></article>';
}

function renderAllQuestions(level) {
  const lk = level === 'highest' ? 'highest' : 'first';
  const data = loadCustom();
  const general = (GENERAL_QUESTIONS || []).map(normalizeQuestion).concat((data[lk] && data[lk].general) || []);
  const sectors = getSectorsForLevel(level, data).filter(function(s) { return (s.tasks || []).length; });
  const taskTotal = sectors.reduce(function(n, s) { return n + s.tasks.length; }, 0);
  const box = document.getElementById('all-content');
  if (!box) return;
  if (!general.length && !taskTotal) {
    box.innerHTML = '<p class="form-hint">Вопросы пока не добавлены.</p>';
    return;
  }
  let html = '';
  if (general.length) {
    html += '<section class="all-group"><h2 class="all-heading">Общие вопросы (' + general.length + ')</h2>' +
      general.map(function(q, i) { return allGeneralHtml(q, i + 1); }).join('') + '</section>';
  }
  sectors.forEach(function(sec, si) {
    html += '<section class="all-group"><h2 class="all-heading">' + escapeHtml(sec.name || ('Сектор ' + (si + 1))) +
      ' (' + sec.tasks.length + ')</h2>' +
      sec.tasks.map(function(t, i) { return allTaskHtml(t, i + 1); }).join('') + '</section>';
  });
  box.innerHTML = html;
  const search = document.getElementById('all-search-input');
  if (search && search.value) filterAllQuestions(search.value);
}

function showAllQuestions(level) {
  const lk = level === 'highest' ? 'highest' : 'first';
  showPage('all-page');
  window.scrollTo(0, 0);
  const title = document.getElementById('all-title');
  if (title) {
    title.textContent = 'Все вопросы с правильными ответами — ' +
      (lk === 'highest' ? 'высшая категория' : 'первая категория');
  }
  const search = document.getElementById('all-search-input');
  if (search) search.value = '';
  const msg = document.getElementById('all-search-msg');
  if (msg) msg.textContent = '';
  const box = document.getElementById('all-content');
  if (box) box.innerHTML = '<p class="form-hint">Загрузка…</p>';
  ensureCategoryLoaded(lk, ['general', 'sectors'], false).then(function() {
    renderAllQuestions(lk);
  }).catch(function(e) {
    console.error(e);
    if (box) box.innerHTML = '<p class="form-hint">Не удалось загрузить вопросы. Проверьте интернет и обновите страницу.</p>';
  });
}

function filterAllQuestions(value) {
  const q = String(value || '').trim().toLowerCase();
  let shown = 0;
  document.querySelectorAll('#all-content .all-item').forEach(function(el) {
    const match = !q || el.textContent.toLowerCase().indexOf(q) >= 0;
    el.classList.toggle('hidden', !match);
    if (match) shown++;
  });
  document.querySelectorAll('#all-content .all-group').forEach(function(g) {
    g.classList.toggle('hidden', !g.querySelector('.all-item:not(.hidden)'));
  });
  const msg = document.getElementById('all-search-msg');
  if (msg) msg.textContent = q ? ('Найдено: ' + shown) : '';
}

// —— Навигация ——
function showPage(pageId) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.getElementById(pageId).classList.add('active');
  const onHome = pageId === 'home-page';
  const profile = document.getElementById('profile-btn');
  if (profile) profile.classList.toggle('hidden', !onHome);
  const sync = document.getElementById('sync-status');
  if (sync) sync.classList.toggle('hidden', !onHome);
  if (!onHome) closeAuthPanel();
}

function goHome() {
  stopQuizTimer();
  clearQuizProgress();
  showPage('home-page');
  currentQuiz = { questions: [], index: 0, score: 0, type: null, level: null, answered: false, selected: [], states: [] };
  editingId = null;
  updateCustomCounts();
}

function shuffle(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  const sa = [...a].sort((x, y) => x - y);
  const sb = [...b].sort((x, y) => x - y);
  return sa.every((v, i) => v === sb[i]);
}

// —— Квизы ——

function stopQuizTimer() {
  if (quizTimerInterval) {
    clearInterval(quizTimerInterval);
    quizTimerInterval = null;
  }
}

function startQuizTimer(continueFromSaved) {
  stopQuizTimer();
  if (!continueFromSaved) quizTimerSeconds = 0;
  const el = document.getElementById('question-timer');
  if (el) {
    const m = Math.floor(quizTimerSeconds / 60);
    const s = quizTimerSeconds % 60;
    el.textContent = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }
  quizTimerInterval = setInterval(() => {
    quizTimerSeconds++;
    const m = Math.floor(quizTimerSeconds / 60);
    const s = quizTimerSeconds % 60;
    const el = document.getElementById('question-timer');
    if (el) el.textContent = String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    if (quizTimerSeconds % 5 === 0) saveQuizProgress();
  }, 1000);
}

function categoryTitle(level) {
  if (level === 'highest') {
    return 'Тренажёр для подготовки к аттестации учителей ЧР на высшую квалификационную категорию';
  }
  return 'Тренажёр для подготовки к аттестации учителей ЧР на первую квалификационную категорию';
}


function initQuizStates(questions) {
  return questions.map(q => {
    if (q.kind === 'task') {
      return {
        answered: false,
        selected: [],
        wasCorrect: false,
        order: [],
        userText: '',
        userTable: null
      };
    }
    const n = (q.options || []).length;
    const order = shuffle([...Array(n).keys()]);
    return {
      answered: false,
      selected: [],
      wasCorrect: false,
      order
    };
  });
}

function normalizeStr(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function tablesEqual(a, b) {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!a[i] || !b[i] || a[i].length !== b[i].length) return false;
    for (let j = 0; j < a[i].length; j++) {
      if (normalizeStr(a[i][j]) !== normalizeStr(b[i][j])) return false;
    }
  }
  return true;
}


/** Задания общие, если галочки стоят и на первой, и на высшей */
function isTasksShared(data) {
  data = data || loadCustom();
  return !!(data.shareTasksFirst && data.shareTasksHighest);
}

/** Секторы для уровня: при общем режиме — одни и те же (из first) */
function getSectorsForLevel(level, data) {
  data = data || loadCustom();
  if (isTasksShared(data)) {
    return sortSectors(data.first && data.first.sectors ? data.first.sectors : []);
  }
  const lk = level === 'highest' ? 'highest' : 'first';
  return sortSectors(data[lk] && data[lk].sectors ? data[lk].sectors : []);
}

function setShareTasks(level, checked) {
  if (!requireAdmin()) {
    updateShareTasksUI();
    return;
  }
  const data = loadCustom();
  if (level === 'highest') data.shareTasksHighest = !!checked;
  else data.shareTasksFirst = !!checked;

  if (data.shareTasksFirst && data.shareTasksHighest) {
    function taskCount(side) {
      return (side.sectors || []).reduce(function(n, s) {
        return n + ((s.tasks || []).length);
      }, 0);
    }
    const ft = taskCount(data.first || {});
    const ht = taskCount(data.highest || {});
    if (ft > ht || (ft === ht && level === 'first')) {
      data.highest.sectors = JSON.parse(JSON.stringify(data.first.sectors || []));
    } else if (ht > ft || (ft === ht && level === 'highest')) {
      data.first.sectors = JSON.parse(JSON.stringify(data.highest.sectors || []));
    } else {
      data.highest.sectors = JSON.parse(JSON.stringify(data.first.sectors || []));
    }
  }
  saveCustom(data);
  updateShareTasksUI();
  updateCustomCounts();
}

function updateShareTasksUI() {
  const data = loadCustom();
  const f = document.getElementById('share-tasks-first');
  const h = document.getElementById('share-tasks-highest');
  if (f) f.checked = !!data.shareTasksFirst;
  if (h) h.checked = !!data.shareTasksHighest;
}


function sectorDisplayNum(sec, index) {
  const m = String(sec && sec.name || '').trim().match(/(\d+)/);
  if (m) return m[1];
  return String(index + 1);
}

function isSectorEnabledForTasks(level, sectorId, data) {
  data = data || loadCustom();
  const key = level === 'highest' ? 'tasksSectorFilterHighest' : 'tasksSectorFilterFirst';
  const filter = data[key];
  if (!filter || typeof filter !== 'object') return true; // по умолчанию все включены
  if (Object.prototype.hasOwnProperty.call(filter, sectorId)) return !!filter[sectorId];
  return true;
}

function setTasksSectorFilter(level, sectorId, checked) {
  if (!requireAdmin()) {
    renderTasksSectorFilters();
    return;
  }
  const data = loadCustom();
  const key = level === 'highest' ? 'tasksSectorFilterHighest' : 'tasksSectorFilterFirst';
  const sectors = getSectorsForLevel(level, data);
  let filter = data[key];
  if (!filter || typeof filter !== 'object') {
    filter = {};
    sectors.forEach(function(s) { filter[s.id] = true; });
  }
  filter[sectorId] = !!checked;
  data[key] = filter;
  saveCustom(data);
  renderTasksSectorFilters();
}

function renderTasksSectorFilters() {
  ['first', 'highest'].forEach(function(level) {
    const el = document.getElementById('tasks-sector-filter-' + level);
    if (!el) return;
    const data = loadCustom();
    const sectors = getSectorsForLevel(level, data);
    if (!sectors.length) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = sectors.map(function(s, i) {
      const num = sectorDisplayNum(s, i);
      const on = isSectorEnabledForTasks(level, s.id, data);
      const title = escapeAttr(s.name || ('Сектор ' + num));
      return '<label class="sector-filter-item" title="' + title + '">' +
        '<input type="checkbox"' + (on ? ' checked' : '') +
        ' onchange="setTasksSectorFilter(\'' + level + '\', \'' + escapeAttr(s.id) + '\', this.checked)">' +
        '<span class="sector-filter-num">' + escapeHtml(num) + '</span></label>';
    }).join('');
  });
}

function startGeneralQuiz(level) {
  const levelKey = level === 'highest' ? 'highest' : 'first';
  ensureCategoryLoaded(level, ['general'], true).then(function() {
    const inputId = level === 'first' ? 'count-first' : 'count-highest';
    const maxAllowed = level === 'first' ? 300 : 600;
    let count = parseInt(document.getElementById(inputId).value, 10);
    if (isNaN(count) || count < 1) count = 1;
    if (count > maxAllowed) count = maxAllowed;
    document.getElementById(inputId).value = count;

    let custom = loadCustom();
    let pool = (GENERAL_QUESTIONS || []).map(normalizeQuestion).concat(custom[levelKey].general || []);
    // запасной вариант — локальный кэш (если облако ещё пустое)
    if (!pool.length) {
      const local = readLocalStore();
      if (countContent(local) > countContent(custom)) {
        custom = local;
        cloudCache = local;
        pool = (GENERAL_QUESTIONS || []).map(normalizeQuestion).concat(custom[levelKey].general || []);
      }
    }
    if (!pool.length) {
      appAlert('Вопросы не добавлены');
      return;
    }
    let selected = [];
    if (count <= pool.length) {
      selected = shuffle(pool).slice(0, count);
    } else {
      while (selected.length < count) selected = selected.concat(shuffle(pool));
      selected = selected.slice(0, count);
    }

    const questions = selected.map(q => ({ ...q, qType: 'general' }));
    currentQuiz = {
      questions,
      index: 0, score: 0, type: `general-${level}`, level: level,
      answered: false, selected: [], states: initQuizStates(questions)
    };
    showPage('quiz-page');
    startQuizTimer();
    renderQuestion();
    saveQuizProgress();
  }).catch(function(e) {
    console.error(e);
    appAlert('Не удалось загрузить вопросы. Проверьте интернет и обновите страницу.');
  });
}

function startInformaticsQuiz(level) {
  ensureCategoryLoaded(level, ['general', 'sectors'], true).then(function() {
    _startInformaticsQuizBody(level);
  }).catch(function(e) {
    console.error(e);
    appAlert('Не удалось загрузить задания. Проверьте интернет и обновите страницу.');
  });
}

function startTasksQuiz(level) {
  ensureCategoryLoaded(level, ['sectors'], true).then(function() {
    _startTasksQuizBody(level);
  }).catch(function(e) {
    console.error(e);
    appAlert('Не удалось загрузить задания. Проверьте интернет и обновите страницу.');
  });
}

/** Набор заданий из секторов (та же логика, что в тренажёре по информатике) */
function pickTasksFromSectors(sectors) {
  let t = [];

  function parseZadanieNum(name) {
    const m = String(name || '').trim().match(/^Задание\s*(\d+)$/i);
    return m ? parseInt(m[1], 10) : null;
  }

  function pickPlain(sec) {
    const pool = sec.tasks || [];
    if (!pool.length) return;
    let need = Math.max(0, parseInt(sec.count, 10) || 0);
    if (!need) return;
    let picked = shuffle(pool).slice(0, Math.min(need, pool.length));
    while (picked.length < need && pool.length) {
      picked = picked.concat(shuffle(pool));
    }
    t = t.concat(picked.slice(0, need));
  }

  function pickLinkedGroup(group) {
    const minLen = Math.min.apply(null, group.map(function(s) { return (s.tasks || []).length; }));
    if (minLen <= 0) return;
    let rounds = 0;
    group.forEach(function(s) {
      const c = Math.max(0, parseInt(s.count, 10) || 0);
      if (c > rounds) rounds = c;
    });
    if (!rounds) return;
    const base = [];
    for (let i = 0; i < minLen; i++) base.push(i);
    let indices = [];
    while (indices.length < rounds) {
      indices = indices.concat(shuffle(base.slice()));
    }
    indices = indices.slice(0, rounds);
    indices.forEach(function(taskIdx) {
      group.forEach(function(sec) {
        const task = (sec.tasks || [])[taskIdx];
        if (task) t.push(task);
      });
    });
  }

  const LINKED_NUMS = { 19: 1, 20: 1, 21: 1 };
  const plain = [];
  const linkedByNum = {};

  sectors.forEach(function(sec) {
    const num = parseZadanieNum(sec.name);
    if (num != null && LINKED_NUMS[num]) {
      linkedByNum[num] = sec;
    } else {
      plain.push({ sec: sec, num: num });
    }
  });

  plain.sort(function(a, b) {
    if (a.num == null && b.num == null) return String(a.sec.name || '').localeCompare(String(b.sec.name || ''), 'ru');
    if (a.num == null) return 1;
    if (b.num == null) return -1;
    return a.num - b.num;
  });
  plain.forEach(function(x) { pickPlain(x.sec); });

  const linkedGroup = [19, 20, 21].map(function(n) { return linkedByNum[n]; }).filter(Boolean);
  if (linkedGroup.length >= 2) {
    pickLinkedGroup(linkedGroup);
  } else {
    linkedGroup.forEach(pickPlain);
  }

  return t;
}

function _startTasksQuizBody(level) {
  let custom = loadCustom();
  let sectors = getSectorsForLevel(level, custom);
  let allTasks = sectors.reduce(function(acc, s) { return acc.concat(s.tasks || []); }, []);
  if (!allTasks.length) {
    const local = readLocalStore();
    if (countContent(local) > countContent(custom)) {
      custom = local;
      cloudCache = local;
      sectors = getSectorsForLevel(level, custom);
      allTasks = sectors.reduce(function(acc, s) { return acc.concat(s.tasks || []); }, []);
    }
  }
  if (!allTasks.length) {
    appAlert('Задания не добавлены');
    return;
  }

  // Количество разных заданий из каждого сектора (по умолчанию 3).
  // Идут по порядку: сначала задания 1-го сектора, затем 2-го и т.д.
  // Учитываются только секторы с включённой галочкой (настройка админа).
  const countInputId = level === 'highest' ? 'tasks-repeat-highest' : 'tasks-repeat-first';
  const countEl = document.getElementById(countInputId);
  let perSector = countEl ? parseInt(countEl.value, 10) : 3;
  if (isNaN(perSector) || perSector < 1) perSector = 1;
  if (perSector > 50) perSector = 50;
  if (countEl) countEl.value = perSector;

  const enabledSectors = sectors.filter(function(s) {
    return isSectorEnabledForTasks(level, s.id, custom);
  });
  if (!enabledSectors.length) {
    appAlert('Не выбран ни один сектор заданий');
    return;
  }

  const sectorsForPick = enabledSectors.map(function(s) {
    return Object.assign({}, s, { count: perSector });
  });
  const t = pickTasksFromSectors(sectorsForPick);
  if (!t.length) {
    appAlert('Задания не добавлены');
    return;
  }

  const questions = t.map(function(q) {
    return Object.assign({}, q, { qType: 'practice' });
  });
  currentQuiz = {
    questions: questions,
    index: 0, score: 0, type: 'tasks-' + level, level: level,
    answered: false, selected: [], states: initQuizStates(questions)
  };
  showPage('quiz-page');
  startQuizTimer();
  renderQuestion();
  saveQuizProgress();
}

function _startInformaticsQuizBody(level) {
  let custom = loadCustom();
  const levelKey = level === 'highest' ? 'highest' : 'first';
  let generalPool = (GENERAL_QUESTIONS || []).map(normalizeQuestion).concat(custom[levelKey].general || []);
  let sectors = getSectorsForLevel(level, custom);
  let allTasks = sectors.reduce(function(acc, s) { return acc.concat(s.tasks || []); }, []);
  if (!generalPool.length || !allTasks.length) {
    const local = readLocalStore();
    if (countContent(local) > countContent(custom)) {
      custom = local;
      cloudCache = local;
      generalPool = (GENERAL_QUESTIONS || []).map(normalizeQuestion).concat(custom[levelKey].general || []);
      sectors = getSectorsForLevel(level, custom);
      allTasks = sectors.reduce(function(acc, s) { return acc.concat(s.tasks || []); }, []);
    }
  }
  if (!generalPool.length) {
    appAlert('Вопросы не добавлены');
    return;
  }
  if (!allTasks.length) {
    appAlert('Задания не добавлены');
    return;
  }

  let g = shuffle(generalPool).slice(0, Math.min(10, generalPool.length));
  while (g.length < 10 && generalPool.length) {
    g = g.concat(shuffle(generalPool));
  }
  g = g.slice(0, 10);

  const t = pickTasksFromSectors(sectors);
  if (!t.length) {
    appAlert('Задания не добавлены');
    return;
  }

  const questions = [
    ...g.map(q => ({ ...q, qType: 'general' })),
    ...t.map(q => ({ ...q, qType: 'practice' }))
  ];
  currentQuiz = {
    questions,
    index: 0, score: 0, type: `informatics-${level}`, level: level,
    answered: false, selected: [], states: initQuizStates(questions)
  };
  showPage('quiz-page');
  startQuizTimer();
  renderQuestion();
  saveQuizProgress();
}

function updateQuestionSelect() {
  const sel = document.getElementById('question-select');
  if (!sel) return;
  if (currentQuiz && currentQuiz.questions && currentQuiz.questions.length) {
    saveQuizProgress();
  }
  const total = currentQuiz.questions.length;
  let html = '';
  for (let i = 0; i < total; i++) {
    const st = currentQuiz.states[i];
    const mark = st && st.answered ? ' ✓' : '';
    const q = currentQuiz.questions[i];
    const short = q.title || q.text || ('Вопрос ' + (i + 1));
    const label = short.length > 50 ? short.slice(0, 50) + '…' : short;
    html += `<option value="${i}">${i + 1}. ${escapeHtml(label)}${mark}</option>`;
  }
  sel.innerHTML = html;
  sel.value = String(currentQuiz.index);
}

function jumpToQuestion(value) {
  const idx = parseInt(value, 10);
  if (isNaN(idx) || idx < 0 || idx >= currentQuiz.questions.length) return;
  if (idx === currentQuiz.index) return;
  const st = currentQuiz.states[currentQuiz.index];
  const q = currentQuiz.questions[currentQuiz.index];
  if (st && !st.answered) {
    if (q.kind === 'task') {
      if (q.answerType === 'table') {
        try { st.userTable = readEditTable('user-answer-table'); } catch (e) {}
      } else {
        const el = document.getElementById('user-answer-text');
        if (el) st.userText = el.value;
      }
    } else {
      st.selected = [...currentQuiz.selected];
    }
  }
  currentQuiz.index = idx;
  renderQuestion();
}

function renderQuestion() {
  const idx = currentQuiz.index;
  let q = currentQuiz.questions[idx];
  if (q.kind !== 'task') {
    q = normalizeQuestion(q);
    currentQuiz.questions[idx] = q;
  }
  let st = currentQuiz.states[idx];
  if (!st) {
    st = initQuizStates([q])[0];
    currentQuiz.states[idx] = st;
  }

  const total = currentQuiz.questions.length;
  const num = idx + 1;

  document.getElementById('progress-text').textContent = `Вопрос ${num} из ${total}`;
  document.getElementById('progress-fill').style.width = `${(num / total) * 100}%`;
  document.getElementById('score-display').textContent = currentQuiz.score;

  document.getElementById('question-type').textContent = categoryTitle(currentQuiz.level);

  const isTask = q.kind === 'task';
  updateQuestionSelect();

  const container = document.getElementById('options-container');
  const taskArea = document.getElementById('task-answer-area');
  const hint = document.getElementById('multi-hint');
  const contentView = document.getElementById('task-content-view');
  container.innerHTML = '';

  document.getElementById('feedback').className = 'feedback hidden';
  document.getElementById('answer-details').className = 'answer-details hidden';
  document.getElementById('answer-details').innerHTML = '';
  const divider = document.getElementById('result-divider');
  if (divider) divider.classList.add('hidden');

  currentQuiz.answered = st.answered;

  if (isTask) {
    document.getElementById('question-text').textContent = '';
    document.getElementById('question-text').style.display = 'none';
    // content blocks
    let content = q.content;
    if (!content || !content.length) {
      content = [];
      if (q.taskImage) content.push({ type: 'image', value: q.taskImage });
      if (q.text) content.push({ type: 'text', value: q.text });
    }
    contentView.innerHTML = content.map(b => {
      if (b.type === 'image') {
        const src = sanitizeImageSrc(b.value);
        return src ? `<img src="${src}" alt="Задание">` : '';
      }
      return `<div class="content-text">${escapeHtml(b.value)}</div>`;
    }).join('');
    contentView.classList.remove('hidden');

    const filesView = document.getElementById('task-files-view');
    if (filesView) {
      if (q.files && q.files.length) {
        filesView.innerHTML = '<div class="form-hint" style="margin-bottom:4px">Файлы к заданию:</div>' + formatFilesView(q.files);
        filesView.classList.remove('hidden');
      } else {
        filesView.innerHTML = '';
        filesView.classList.add('hidden');
      }
    }

    hint.textContent = q.answerType === 'table' ? 'Заполните таблицу' : 'Введите текстовый ответ';
    hint.classList.remove('hidden');
    taskArea.classList.remove('hidden');
    const textArea = document.getElementById('user-answer-text');
    const tableWrap = document.getElementById('user-answer-table-wrap');
    if (q.answerType === 'table') {
      textArea.classList.add('hidden');
      textArea.style.display = 'none';
      tableWrap.classList.remove('hidden');
      tableWrap.style.display = '';
      const rows = (q.answerTable && q.answerTable.length) || 2;
      const cols = (q.answerTable && q.answerTable[0] && q.answerTable[0].length) || 2;
      const data = st.userTable || Array.from({ length: rows }, () => Array(cols).fill(''));
      buildEditTable('user-answer-table', rows, cols, data);
    } else {
      textArea.classList.remove('hidden');
      textArea.style.display = '';
      tableWrap.classList.add('hidden');
      tableWrap.style.display = 'none';
      textArea.value = st.userText || '';
      textArea.disabled = !!st.answered;
    }
    if (st.answered) {
      if (q.answerType === 'table') {
        document.querySelectorAll('#user-answer-table input').forEach(i => i.disabled = true);
      }
      showTaskAnswerState(q, st);
      document.querySelector('.quiz-actions').classList.add('hidden');
      document.getElementById('btn-next').classList.remove('hidden');
    } else {
      document.getElementById('btn-next').classList.add('hidden');
      document.querySelector('.quiz-actions').classList.remove('hidden');
      document.getElementById('btn-check').classList.remove('hidden');
      document.getElementById('btn-finish').classList.remove('hidden');
    }
    return;
  }

  document.getElementById('question-text').style.display = '';
  contentView.innerHTML = '';
  contentView.classList.add('hidden');
  const filesViewHide = document.getElementById('task-files-view');
  if (filesViewHide) {
    filesViewHide.innerHTML = '';
    filesViewHide.classList.add('hidden');
  }
  document.getElementById('question-text').textContent = q.text;


  // choice question
  taskArea.classList.add('hidden');
  const multi = isMulti(q);
  hint.textContent = multi ? 'Выберите все правильные ответы' : 'Выберите правильный ответ';
  hint.classList.remove('hidden');

  currentQuiz.selected = st.answered ? [...st.selected] : [...(st.selected || [])];
  const order = st.order && st.order.length ? st.order : shuffle([...(q.options || []).keys()]);
  st.order = order;
  order.forEach((origIdx) => {
    const btn = document.createElement('button');
    btn.className = 'option checkbox-option';
    btn.type = 'button';
    btn.dataset.orig = String(origIdx);
    btn.innerHTML = `<span class="option-check">✓</span><span>${escapeHtml(q.options[origIdx])}</span>`;
    if (currentQuiz.selected.includes(origIdx)) btn.classList.add('checked');
    btn.onclick = () => toggleOption(origIdx, btn);
    container.appendChild(btn);
  });

  if (st.answered) {
    showAnswerState(q, st.selected, st.wasCorrect);
    document.querySelector('.quiz-actions').classList.add('hidden');
    document.getElementById('btn-next').classList.remove('hidden');
  } else {
    document.getElementById('btn-next').classList.add('hidden');
    document.querySelector('.quiz-actions').classList.remove('hidden');
    document.getElementById('btn-check').classList.remove('hidden');
    document.getElementById('btn-finish').classList.remove('hidden');
  }
}

function toggleOption(origIdx, btn) {
  if (currentQuiz.answered) return;
  const q = currentQuiz.questions[currentQuiz.index];
  if (q.kind === 'task') return;
  const multi = isMulti(q);
  if (multi) {
    const pos = currentQuiz.selected.indexOf(origIdx);
    if (pos >= 0) {
      currentQuiz.selected.splice(pos, 1);
      btn.classList.remove('checked');
    } else {
      currentQuiz.selected.push(origIdx);
      btn.classList.add('checked');
    }
  } else {
    currentQuiz.selected = [origIdx];
    document.querySelectorAll('.option').forEach(o => o.classList.remove('checked'));
    btn.classList.add('checked');
  }
  currentQuiz.states[currentQuiz.index].selected = [...currentQuiz.selected];
}

function checkAnswer() {
  if (currentQuiz.answered) return;
  const q = currentQuiz.questions[currentQuiz.index];
  if (q.kind === 'task') {
    checkTaskAnswer();
    return;
  }
  if (currentQuiz.selected.length === 0) {
    appAlert('Выберите хотя бы один вариант');
    return;
  }
  finishAnswer();
}

function checkTaskAnswer() {
  const idx = currentQuiz.index;
  const q = currentQuiz.questions[idx];
  const st = currentQuiz.states[idx];
  let isRight = false;
  let userText = '';
  let userTable = null;

  if (q.answerType === 'table') {
    userTable = readEditTable('user-answer-table');
    const hasAny = userTable.some(r => r.some(c => c !== ''));
    if (!hasAny) { appAlert('Заполните таблицу'); return; }
    isRight = tablesEqual(userTable, q.answerTable);
    st.userTable = userTable;
  } else {
    userText = document.getElementById('user-answer-text').value;
    if (!userText.trim()) { appAlert('Введите ответ'); return; }
    isRight = normalizeStr(userText) === normalizeStr(q.answerText);
    st.userText = userText;
  }

  const already = st.answered;
  st.answered = true;
  st.wasCorrect = isRight;
  currentQuiz.answered = true;
  if (isRight && !already) {
    currentQuiz.score++;
    document.getElementById('score-display').textContent = currentQuiz.score;
  }

  if (q.answerType === 'table') {
    document.querySelectorAll('#user-answer-table input').forEach(i => i.disabled = true);
  } else {
    document.getElementById('user-answer-text').disabled = true;
  }

  showTaskAnswerState(q, st);
  document.querySelector('.quiz-actions').classList.add('hidden');
  document.getElementById('btn-next').classList.remove('hidden');
  updateQuestionSelect();
}

function showTaskAnswerState(q, st) {
  const divider = document.getElementById('result-divider');
  if (divider) divider.classList.remove('hidden');
  const feedback = document.getElementById('feedback');
  const details = document.getElementById('answer-details');

  let explBlocks = q.explanationBlocks;
  if (!explBlocks || !explBlocks.length) {
    explBlocks = [];
    if (q.explanationType === 'image' && q.explanationImage) explBlocks.push({ type: 'image', value: q.explanationImage });
    else if (q.explanation) explBlocks.push({ type: 'text', value: q.explanation });
  }

  let explHtml = '';
  if (explBlocks.length) {
    explHtml = explBlocks.map(b => {
      if (b.type === 'image') return `<div class="image-preview"><img src="${b.value}" alt="Пояснение"></div>`;
      return `<div>${escapeHtml(b.value)}</div>`;
    }).join('');
  } else {
    explHtml = '<em>Пояснение не добавлено</em>';
  }

  if (st.wasCorrect) {
    feedback.className = 'feedback correct';
    feedback.innerHTML = `<strong>Верно!</strong>`;
  } else {
    feedback.className = 'feedback incorrect';
    feedback.innerHTML = `<strong>Неверно.</strong>`;
  }

  let html = '';
  if (!st.wasCorrect) {
    if (q.answerType === 'table') {
      html += `<div class="detail-block detail-missed"><div class="detail-title">Правильная таблица:</div>`;
      html += '<div class="table-scroll"><table class="edit-table"><tbody>';
      (q.answerTable || []).forEach(row => {
        html += '<tr>' + row.map(c => `<td><input disabled value="${escapeAttr(c)}"></td>`).join('') + '</tr>';
      });
      html += '</tbody></table></div></div>';
    } else {
      html += `<div class="detail-block detail-missed"><div class="detail-title">Правильный ответ:</div><ul><li>${escapeHtml(q.answerText)}</li></ul></div>`;
    }
  }
  html += `<div class="detail-block detail-ok"><div class="detail-title">Пояснение:</div>${explHtml}</div>`;
  details.innerHTML = html;
  details.className = 'answer-details';
}

function showAnswerState(q, selected, isRight) {
  if (q.kind === 'task') return;
  const correctSet = q.correct;
  const options = document.querySelectorAll('.option');
  options.forEach((opt) => {
    const origIdx = parseInt(opt.dataset.orig, 10);
    opt.classList.add('disabled');
    const shouldBeCorrect = correctSet.includes(origIdx);
    const wasSelected = selected.includes(origIdx);
    if (shouldBeCorrect && wasSelected) opt.classList.add('correct');
    else if (wasSelected && !shouldBeCorrect) opt.classList.add('incorrect');
    else if (shouldBeCorrect && !wasSelected) {
      opt.classList.add('missed');
      opt.classList.add('correct');
    }
  });

  const divider = document.getElementById('result-divider');
  if (divider) divider.classList.remove('hidden');

  const feedback = document.getElementById('feedback');
  const details = document.getElementById('answer-details');

  if (isRight) {
    feedback.className = 'feedback correct';
    feedback.innerHTML = `<strong>Верно!</strong> ${q.explanation || ''}`;
    details.className = 'answer-details hidden';
    details.innerHTML = '';
  } else {
    feedback.className = 'feedback incorrect';
    feedback.innerHTML = `<strong>Неверно.</strong> ${q.explanation || ''}`;

    const extra = selected.filter(i => !correctSet.includes(i));
    const missed = correctSet.filter(i => !selected.includes(i));
    const chosenOk = selected.filter(i => correctSet.includes(i));

    let html = '';
    if (extra.length) {
      html += `<div class="detail-block detail-extra"><div class="detail-title">Выбрано лишнее:</div><ul>`;
      extra.forEach(i => { html += `<li>${escapeHtml(q.options[i])}</li>`; });
      html += `</ul></div>`;
    }
    if (chosenOk.length) {
      html += `<div class="detail-block detail-ok"><div class="detail-title">Выбрано верно:</div><ul>`;
      chosenOk.forEach(i => { html += `<li>${escapeHtml(q.options[i])}</li>`; });
      html += `</ul></div>`;
    }
    if (missed.length) {
      html += `<div class="detail-block detail-missed"><div class="detail-title">Не выбрано (нужно было выбрать):</div><ul>`;
      missed.forEach(i => { html += `<li>${escapeHtml(q.options[i])}</li>`; });
      html += `</ul></div>`;
    }
    details.innerHTML = html;
    details.className = 'answer-details';
  }
}

function finishAnswer() {
  const idx = currentQuiz.index;
  const q = currentQuiz.questions[idx];
  if (q.kind === 'task') { checkTaskAnswer(); return; }
  const correctSet = q.correct;
  const selected = currentQuiz.selected;
  const isRight = arraysEqual(selected, correctSet);

  const st = currentQuiz.states[idx];
  const already = st.answered;
  st.answered = true;
  st.selected = [...selected];
  st.wasCorrect = isRight;
  currentQuiz.answered = true;

  if (isRight && !already) {
    currentQuiz.score++;
    document.getElementById('score-display').textContent = currentQuiz.score;
  }

  showAnswerState(q, selected, isRight);
  document.querySelector('.quiz-actions').classList.add('hidden');
  document.getElementById('btn-next').classList.remove('hidden');
  updateQuestionSelect();
}

function appConfirm(message, options) {
  options = options || {};
  const alertOnly = !!options.alertOnly;
  return new Promise(function(resolve) {
    const modal = document.getElementById('app-confirm-modal');
    const msg = document.getElementById('app-confirm-message');
    const ok = document.getElementById('app-confirm-ok');
    const cancel = document.getElementById('app-confirm-cancel');
    if (!modal || !msg || !ok || !cancel) {
      if (alertOnly) {
        window.alert(message);
        resolve(true);
      } else {
        resolve(window.confirm(message));
      }
      return;
    }
    msg.textContent = message;
    ok.textContent = options.okText || (alertOnly ? 'ОК' : 'Да');
    if (alertOnly) {
      cancel.classList.add('hidden');
      cancel.style.display = 'none';
    } else {
      cancel.classList.remove('hidden');
      cancel.style.display = '';
      cancel.textContent = options.cancelText || 'Отмена';
    }
    modal.classList.remove('hidden');
    function cleanup(result) {
      modal.classList.add('hidden');
      ok.onclick = null;
      cancel.onclick = null;
      modal.onclick = null;
      resolve(result);
    }
    ok.onclick = function() { cleanup(true); };
    cancel.onclick = function() { cleanup(false); };
    modal.onclick = function(e) {
      if (e.target === modal) cleanup(alertOnly ? true : false);
    };
  });
}

function appAlert(message) {
  return appConfirm(message, { alertOnly: true });
}

function confirmGoBack() {
  appConfirm('Вы уверены, что хотите вернуться назад? Прогресс текущей тренировки будет потерян.').then(function(ok) {
    if (ok) goHome();
  });
}

function confirmFinish() {
  appConfirm('Вы действительно хотите завершить тренировку?').then(function(ok) {
    if (ok) showResults();
  });
}

function nextQuestion() {
  const total = currentQuiz.questions.length;
  const states = currentQuiz.states || [];
  let next = -1;
  for (let step = 1; step <= total; step++) {
    const i = (currentQuiz.index + step) % total;
    if (!states[i] || !states[i].answered) {
      next = i;
      break;
    }
  }
  if (next === -1) {
    showResults();
    return;
  }
  currentQuiz.index = next;
  renderQuestion();
  saveQuizProgress();
}

function showResults() {
  stopQuizTimer();
  clearQuizProgress();
  const total = currentQuiz.questions.length;
  const correct = currentQuiz.score;
  const percent = total ? Math.round((correct / total) * 100) : 0;

  document.getElementById('stat-correct').textContent = correct;
  document.getElementById('stat-total').textContent = total;
  document.getElementById('stat-percent').textContent = percent + '%';

  let icon = '🎉', title = 'Тренировка завершена!', message = '';
  if (percent >= 90) {
    icon = '🏆'; title = 'Отличный результат!';
    message = 'Вы отлично подготовились. Продолжайте в том же духе!';
  } else if (percent >= 70) {
    icon = '👍'; title = 'Хороший результат!';
    message = 'Есть уверенные знания. Имеет смысл повторить сложные темы.';
  } else if (percent >= 50) {
    icon = '📚'; title = 'Есть над чем поработать';
    message = 'Рекомендуем ещё раз пройти тренажёр и обратить внимание на объяснения.';
  } else {
    icon = '💪'; title = 'Начните подготовку активнее';
    message = 'Не расстраивайтесь — регулярная практика даст результат. Попробуйте ещё раз!';
  }
  document.getElementById('results-icon').textContent = icon;
  document.getElementById('results-title').textContent = title;
  document.getElementById('results-message').textContent = message;
  showPage('results-page');
}

function retryQuiz() {
  if (!currentQuiz.type) { goHome(); return; }
  if (currentQuiz.type.startsWith('general-')) {
    startGeneralQuiz(currentQuiz.type.split('-')[1]);
  } else if (currentQuiz.type.startsWith('informatics-')) {
    startInformaticsQuiz(currentQuiz.type.split('-')[1]);
  } else if (currentQuiz.type.startsWith('tasks-')) {
    startTasksQuiz(currentQuiz.type.split('-')[1]);
  }
}

// —— Страница управления ——
let tableRows = 2;
let tableCols = 2;
let taskBlockId = 0;
let explBlockId = 0;
let taskFiles = []; // { name, type, size, dataUrl }

function scrollToForm() {
  const form = document.getElementById('question-form');
  if (form) {
    setTimeout(function() {
      form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  }
}

function scrollToElement(el) {
  if (!el) return;
  setTimeout(function() {
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, 50);
}

function openManagePage(mode, level) {
  if (!requireAdmin()) return;
  manageMode = mode;
  manageLevel = level === 'highest' ? 'highest' : 'first';
  editingId = null;
  activeSectorId = null;
  const cat = manageLevel === 'highest' ? 'высшую категорию' : 'первую категорию';
  document.getElementById('manage-title').textContent =
    mode === 'general'
      ? 'Общие вопросы (на ' + cat + ')'
      : 'Задания по информатике (на ' + cat + ')';
  document.getElementById('question-form').classList.add('hidden');
  const si = document.getElementById('manage-search-input');
  if (si) si.value = '';
  const sm = document.getElementById('manage-search-msg');
  if (sm) sm.textContent = '';
  const sl = document.getElementById('manage-search-label');
  if (sl) sl.textContent = mode === 'general' ? 'Перейти к вопросу №' : 'Перейти к заданию №';
  const tg = document.getElementById('toolbar-general');
  const tt = document.getElementById('toolbar-tasks');
  const sectorsList = document.getElementById('sectors-list');
  const qList = document.getElementById('questions-list');
  if (mode === 'general') {
    if (tg) tg.classList.remove('hidden');
    if (tt) tt.classList.add('hidden');
    if (sectorsList) sectorsList.classList.add('hidden');
    if (qList) {
      qList.classList.remove('hidden');
      qList.innerHTML = '<div class="list-empty">Загрузка из Firebase…</div>';
    }
  } else {
    if (tg) tg.classList.add('hidden');
    if (tt) tt.classList.remove('hidden');
    if (qList) qList.classList.add('hidden');
    if (sectorsList) {
      sectorsList.classList.remove('hidden');
      sectorsList.innerHTML = '<div class="list-empty">Загрузка из Firebase…</div>';
    }
  }
  showPage('manage-page');
  renderQuestionsList();
  pullCategory(manageLevel).then(function() {
    renderQuestionsList();
    updateCustomCounts();
  }).catch(function() {
    renderQuestionsList();
  });
}

function startNewQuestion() {
  editingId = null;
  const form = document.getElementById('question-form');
  const formGeneral = document.getElementById('form-general');
  const formTask = document.getElementById('form-task');

  if (manageMode === 'general') {
    document.getElementById('form-heading').textContent = 'Новый вопрос';
    formGeneral.classList.remove('hidden');
    formTask.classList.add('hidden');
    document.getElementById('q-text').value = '';
    document.getElementById('q-explanation').value = '';
    try {
      resetOptionFields();
    } catch (e) {
      console.error('resetOptionFields', e);
      appAlert('Ошибка формы вопроса: ' + e.message);
    }
  } else {
    if (!activeSectorId) {
      appAlert('Сначала добавьте сектор, затем нажмите «+ Новое задание» в секторе.');
      return;
    }
    document.getElementById('form-heading').textContent = 'Новое задание';
    formGeneral.classList.add('hidden');
    formTask.classList.remove('hidden');
    try {
      resetTaskForm();
    } catch (e) {
      console.error('resetTaskForm error', e);
      appAlert('Ошибка формы задания: ' + e.message);
    }
  }
  form.classList.remove('hidden');
  scrollToForm();
}

function resetTaskForm() {
  document.querySelector('input[name="answer-type"][value="text"]').checked = true;
  const titleEl = document.getElementById('task-title');
  if (titleEl) titleEl.value = '';
  document.getElementById('answer-text').value = '';
  document.getElementById('task-blocks').innerHTML = '';
  document.getElementById('expl-blocks').innerHTML = '';
  taskBlockId = 0;
  explBlockId = 0;
  taskFiles = [];
  renderTaskFilesList();
  tableRows = 2;
  tableCols = 2;
  buildEditTable('answer-table', tableRows, tableCols, null);
  onAnswerTypeChange();
  addTaskBlock('text');
}

function addTaskBlock(type, value) {
  const list = document.getElementById('task-blocks');
  const id = taskBlockId++;
  const div = document.createElement('div');
  div.className = 'block-item';
  div.dataset.id = id;
  div.dataset.type = type;
  if (type === 'text') {
    div.innerHTML = `
      <div class="block-item-header"><span>Текст</span>
        <button type="button" class="btn-remove" onclick="this.closest('.block-item').remove()" title="Удалить">×</button>
      </div>
      <textarea class="form-textarea block-text" rows="3" placeholder="Текст задания...">${value ? escapeHtml(value) : ''}</textarea>`;
  } else {
    const src = value || '';
    div.innerHTML = `
      <div class="block-item-header"><span>Картинка</span>
        <button type="button" class="btn-remove" onclick="this.closest('.block-item').remove()" title="Удалить">×</button>
      </div>
      <input type="file" accept="image/*" class="form-file" onchange="onBlockImage(this)">
      <div class="image-preview">${src ? `<img src="${src}" alt="">` : ''}</div>`;
    if (src) div.dataset.src = src;
  }
  list.appendChild(div);
}

function addExplBlock(type, value) {
  const list = document.getElementById('expl-blocks');
  const id = explBlockId++;
  const div = document.createElement('div');
  div.className = 'block-item';
  div.dataset.id = id;
  div.dataset.type = type;
  if (type === 'text') {
    div.innerHTML = `
      <div class="block-item-header"><span>Текст</span>
        <button type="button" class="btn-remove" onclick="this.closest('.block-item').remove()" title="Удалить">×</button>
      </div>
      <textarea class="form-textarea block-text" rows="2" placeholder="Пояснение...">${value ? escapeHtml(value) : ''}</textarea>`;
  } else {
    const src = value || '';
    div.innerHTML = `
      <div class="block-item-header"><span>Картинка</span>
        <button type="button" class="btn-remove" onclick="this.closest('.block-item').remove()" title="Удалить">×</button>
      </div>
      <input type="file" accept="image/*" class="form-file" onchange="onBlockImage(this)">
      <div class="image-preview">${src ? `<img src="${src}" alt="">` : ''}</div>`;
    if (src) div.dataset.src = src;
  }
  list.appendChild(div);
}

function onBlockImage(input) {
  const file = input.files && input.files[0];
  if (!file) return;
  if (!file.type || file.type.indexOf('image/') !== 0) {
    appAlert('Можно загружать только изображения');
    input.value = '';
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    appAlert('Картинка слишком большая (макс. 2 МБ)');
    input.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    const raw = sanitizeImageSrc(reader.result);
    if (!raw) {
      appAlert('Некорректный файл изображения');
      return;
    }
    compressImageDataUrl(raw).then(function(src) {
      const item = input.closest('.block-item');
      item.dataset.src = src;
      item.querySelector('.image-preview').innerHTML = `<img src="${src}" alt="">`;
    });
  };
  reader.readAsDataURL(file);
}

function setBlockImageFromDataUrl(item, dataUrl) {
  if (!item) return;
  const src = sanitizeImageSrc(dataUrl);
  if (!src) {
    appAlert('Можно вставлять только изображения (png, jpg, gif, webp)');
    return;
  }
  item.dataset.src = src;
  const prev = item.querySelector('.image-preview');
  if (prev) prev.innerHTML = '<img src="' + src + '" alt="">';
}

function readClipboardImage(clipboardData) {
  if (!clipboardData) return null;
  const items = clipboardData.items || [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.type && it.type.indexOf('image') === 0) {
      return it.getAsFile();
    }
  }
  const files = clipboardData.files || [];
  for (let i = 0; i < files.length; i++) {
    if (files[i].type && files[i].type.indexOf('image') === 0) {
      return files[i];
    }
  }
  return null;
}

function fileToDataUrl(file) {
  return new Promise(function(resolve, reject) {
    if (file.size > 2 * 1024 * 1024) {
      reject(new Error('Картинка слишком большая (макс. 2 МБ)'));
      return;
    }
    const reader = new FileReader();
    reader.onload = function() {
      compressImageDataUrl(reader.result).then(resolve).catch(function() { resolve(reader.result); });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function handleClipboardPaste(e) {
  const form = document.getElementById('question-form');
  if (!form || form.classList.contains('hidden')) return;
  const formTask = document.getElementById('form-task');
  if (!formTask || formTask.classList.contains('hidden')) return;

  const file = readClipboardImage(e.clipboardData);
  if (!file) return;

  e.preventDefault();
  try {
    const dataUrl = await fileToDataUrl(file);
    const active = document.activeElement;
    const inExpl = active && active.closest && active.closest('#expl-blocks');
    const inTask = active && active.closest && active.closest('#task-blocks');
    const targetList = inExpl ? 'expl' : 'task';

    // если фокус на существующем image-блоке — заменить картинку
    const blockItem = active && active.closest && active.closest('.block-item');
    if (blockItem && blockItem.dataset.type === 'image') {
      setBlockImageFromDataUrl(blockItem, dataUrl);
      return;
    }

    if (targetList === 'expl') {
      addExplBlock('image', dataUrl);
    } else {
      addTaskBlock('image', dataUrl);
    }
  } catch (err) {
    appAlert(err.message || 'Не удалось вставить картинку');
  }
}

function readBlocks(containerId) {
  const items = [...document.querySelectorAll(`#${containerId} .block-item`)];
  const blocks = [];
  for (const item of items) {
    const type = item.dataset.type;
    if (type === 'text') {
      const t = item.querySelector('.block-text').value.trim();
      if (t) blocks.push({ type: 'text', value: t });
    } else {
      const src = item.dataset.src || '';
      if (src) blocks.push({ type: 'image', value: src });
    }
  }
  return blocks;
}

function onAnswerTypeChange() {
  const radio = document.querySelector('input[name="answer-type"]:checked');
  if (!radio) return;
  const v = radio.value;
  const textEl = document.getElementById('answer-text');
  const tableWrap = document.getElementById('answer-table-wrap');
  if (!textEl || !tableWrap) return;
  if (v === 'table') {
    textEl.classList.add('hidden');
    textEl.style.display = 'none';
    tableWrap.classList.remove('hidden');
    tableWrap.style.display = '';
  } else {
    textEl.classList.remove('hidden');
    textEl.style.display = '';
    tableWrap.classList.add('hidden');
    tableWrap.style.display = 'none';
  }
}

function buildEditTable(tableId, rows, cols, data) {
  const table = document.querySelector('#' + tableId);
  if (!table) return;
  let tbody = table.querySelector('tbody');
  if (!tbody) {
    tbody = document.createElement('tbody');
    table.appendChild(tbody);
  }
  tbody.innerHTML = '';
  for (let r = 0; r < rows; r++) {
    const tr = document.createElement('tr');
    for (let c = 0; c < cols; c++) {
      const td = document.createElement('td');
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = (data && data[r] && data[r][c] != null) ? data[r][c] : '';
      td.appendChild(inp);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
}

function readEditTable(tableId) {
  const rows = [...document.querySelectorAll('#' + tableId + ' tbody tr')];
  return rows.map(tr => [...tr.querySelectorAll('input')].map(i => i.value.trim()));
}

function addTableRow() {
  const data = readEditTable('answer-table');
  tableCols = data[0] ? data[0].length : (tableCols || 2);
  tableRows = data.length + 1;
  data.push(Array(tableCols).fill(''));
  buildEditTable('answer-table', tableRows, tableCols, data);
}

function addTableCol() {
  const data = readEditTable('answer-table');
  if (!data.length) {
    tableRows = 1;
    tableCols = (tableCols || 1) + 1;
    data.push(Array(tableCols).fill(''));
  } else {
    tableCols = data[0].length + 1;
    tableRows = data.length;
    data.forEach(row => row.push(''));
  }
  buildEditTable('answer-table', tableRows, tableCols, data);
}

function removeTableRow() {
  const data = readEditTable('answer-table');
  if (data.length <= 1) { appAlert('Нужна хотя бы 1 строка'); return; }
  data.pop();
  tableRows = data.length;
  tableCols = data[0].length;
  buildEditTable('answer-table', tableRows, tableCols, data);
}

function removeTableCol() {
  const data = readEditTable('answer-table');
  if (!data[0] || data[0].length <= 1) { appAlert('Нужен хотя бы 1 столбец'); return; }
  data.forEach(row => row.pop());
  tableRows = data.length;
  tableCols = data[0].length;
  buildEditTable('answer-table', tableRows, tableCols, data);
}


function cancelForm() {
  document.getElementById('question-form').classList.add('hidden');
  editingId = null;
}

function resetOptionFields(options, correct) {
  optionFieldCount = 0;
  const container = document.getElementById('options-fields');
  if (!container) return;
  container.innerHTML = '';
  if (options && options.length) {
    options.forEach((text, i) => {
      addOptionField(text, correct && correct.includes(i));
    });
  } else {
    addOptionField();
    addOptionField();
  }
}

function addOptionField(text, checked) {
  const container = document.getElementById('options-fields');
  if (!container) return;
  const id = optionFieldCount++;
  const row = document.createElement('div');
  row.className = 'option-field';
  row.dataset.id = String(id);
  const safe = text ? String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') : '';
  row.innerHTML =
    '<input type="checkbox" class="opt-correct" ' + (checked ? 'checked' : '') + ' title="Правильный ответ">' +
    '<input type="text" class="form-input option-text" placeholder="Вариант ответа" value="' + safe + '">' +
    '<button type="button" class="btn-remove" onclick="removeOptionField(this)" title="Удалить">×</button>';
  container.appendChild(row);
  const input = row.querySelector('.option-text');
  if (input) input.addEventListener('paste', onOptionPaste);
}

/** Вставка нескольких строк → каждый вариант в своё поле */
function onOptionPaste(e) {
  const text = (e.clipboardData || window.clipboardData).getData('text');
  if (!text) return;
  const lines = text.split(/\r\n|\n|\r/).map(function(s) { return s.trim(); }).filter(function(s) { return s.length > 0; });
  if (lines.length < 2) return;

  e.preventDefault();
  const input = e.target;
  const row = input.closest('.option-field');
  const container = document.getElementById('options-fields');
  if (!container || !row) return;

  input.value = lines[0];

  let insertAfter = row;
  for (let i = 1; i < lines.length; i++) {
    addOptionField(lines[i], false);
    const newRow = container.lastElementChild;
    if (newRow && insertAfter && insertAfter.nextSibling) {
      container.insertBefore(newRow, insertAfter.nextSibling);
    }
    insertAfter = newRow;
  }
}


function removeOptionField(btn) {
  const container = document.getElementById('options-fields');
  if (!container) return;
  if (container.children.length <= 2) {
    appAlert('Нужно минимум 2 варианта ответа');
    return;
  }
  const row = btn.closest('.option-field');
  if (row) row.remove();
}

function clearFieldErrors(root) {
  root = root || document;
  root.querySelectorAll('.field-error').forEach(function(el) { el.classList.remove('field-error'); });
  root.querySelectorAll('.field-error-msg').forEach(function(el) { el.remove(); });
}

function markFieldError(el, message) {
  if (!el) return;
  el.classList.add('field-error');
  const msg = document.createElement('div');
  msg.className = 'field-error-msg';
  msg.textContent = message;
  const parent = el.closest('.form-group') || el.parentElement;
  if (parent) {
    const old = parent.querySelector('.field-error-msg');
    if (old) old.remove();
    parent.appendChild(msg);
  }
  try { el.focus(); } catch (e) {}
}

function saveQuestion() {
  if (manageMode === 'informatics') {
    saveTask();
    return;
  }
  const form = document.getElementById('form-general') || document.getElementById('question-form');
  clearFieldErrors(form);

  const textEl = document.getElementById('q-text');
  const text = (textEl && textEl.value || '').trim();
  if (!text) {
    markFieldError(textEl, 'Обязательное поле: текст вопроса');
    appAlert('Заполните обязательные поля');
    return;
  }

  const fields = [...document.querySelectorAll('#options-fields .option-field')];
  const options = [];
  const correct = [];
  let emptyOption = null;
  fields.forEach(row => {
    const input = row.querySelector('.option-text');
    const val = (input && input.value || '').trim();
    if (!val) {
      if (!emptyOption) emptyOption = input;
      return;
    }
    if (row.querySelector('.opt-correct').checked) correct.push(options.length);
    options.push(val);
  });

  if (options.length < 2) {
    if (emptyOption) markFieldError(emptyOption, 'Заполните вариант ответа');
    const box = document.getElementById('options-fields');
    if (box) markFieldError(box, 'Нужно минимум 2 заполненных варианта');
    appAlert('Добавьте минимум 2 варианта ответа');
    return;
  }
  if (correct.length === 0) {
    const firstCb = document.querySelector('#options-fields .opt-correct');
    markFieldError(firstCb || document.getElementById('options-fields'), 'Отметьте хотя бы один правильный ответ');
    appAlert('Отметьте хотя бы один правильный ответ');
    return;
  }

  const explanation = (document.getElementById('q-explanation').value || '').trim();
  const question = { kind: 'choice', text, options, correct, explanation };
  const data = loadCustom();
  const lk = levelKey();
  if (editingId && editingId.index != null) {
    data[lk].general[editingId.index] = question;
  } else {
    data[lk].general.unshift(question);
  }
  saveCustom(data);
  clearFieldErrors(form);
  document.getElementById('question-form').classList.add('hidden');
  editingId = null;
  renderQuestionsList();
  const qList = document.getElementById('questions-list');
  if (qList) qList.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function onTaskFilesSelected(input) {
  const files = input.files ? [...input.files] : [];
  input.value = '';
  files.forEach(file => {
    if (file.size > 5 * 1024 * 1024) {
      appAlert('Файл «' + file.name + '» больше 5 МБ');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      taskFiles.push({
        name: file.name,
        type: file.type || 'application/octet-stream',
        size: file.size,
        dataUrl: reader.result
      });
      renderTaskFilesList();
    };
    reader.readAsDataURL(file);
  });
}

function renderTaskFilesList() {
  const list = document.getElementById('task-files-list');
  if (!list) return;
  if (!taskFiles.length) {
    list.innerHTML = '<li class="empty" style="border:none;background:transparent;color:var(--text-muted)">Файлы не добавлены</li>';
    return;
  }
  list.innerHTML = taskFiles.map((f, i) => {
    const kb = (f.size / 1024).toFixed(1);
    return `<li>
      <span title="${escapeAttr(f.name)}">📎 ${escapeHtml(f.name)} <small>(${kb} КБ)</small></span>
      <button type="button" class="btn-remove" onclick="removeTaskFile(${i})" title="Удалить">×</button>
    </li>`;
  }).join('');
}

function removeTaskFile(index) {
  taskFiles.splice(index, 1);
  renderTaskFilesList();
}

function formatFilesView(files) {
  if (!files || !files.length) return '';
  return files.map(f => {
    const name = escapeHtml(f.name || 'файл');
    const href = sanitizeImageSrc(f.dataUrl) || (isSafeDataImageUrl(f.dataUrl) ? f.dataUrl : '');
    // файлы как data:application/... — разрешаем data: с ограничением
    let safe = '';
    if (f.dataUrl && /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,/i.test(String(f.dataUrl).slice(0, 80))) {
      safe = f.dataUrl;
    } else {
      safe = sanitizeUrl(f.dataUrl);
    }
    if (!safe) return `<span>📎 ${name}</span>`;
    return `<a href="${safe}" download="${escapeAttr(f.name || 'file')}" target="_blank" rel="noopener noreferrer">📎 ${name}</a>`;
  }).join('');
}

function sectorSortKey(sec) {
  const m = String(sec.name || '').trim().match(/(\d+)/);
  if (m) return { hasNum: 1, num: parseInt(m[1], 10), name: sec.name || '' };
  return { hasNum: 0, num: 0, name: sec.name || '' };
}

function sortSectors(sectors) {
  return (sectors || []).slice().sort(function(a, b) {
    const ka = sectorSortKey(a);
    const kb = sectorSortKey(b);
    // с номером — по возрастанию (2, 4, 14, 16, 19…); без номера — внизу
    if (ka.hasNum !== kb.hasNum) return kb.hasNum - ka.hasNum;
    if (ka.hasNum && kb.hasNum && ka.num !== kb.num) return ka.num - kb.num;
    return ka.name.localeCompare(kb.name, 'ru');
  });
}

function addSector() {
  const data = loadCustom();
  const lk = levelKey();
  const n = (data[lk].sectors || []).length + 1;
  const id = newSectorId();
  data[lk].sectors.push({
    id: id,
    name: 'Сектор ' + n,
    count: 5,
    tasks: []
  });
  // хранить отсортированно по номеру в названии
  data[lk].sectors = sortSectors(data[lk].sectors);
  saveCustom(data);
  renderQuestionsList();
  const el = document.querySelector('.sector-card[data-id="' + id + '"]');
  scrollToElement(el);
}

function updateSectorName(sectorId, name) {
  const data = loadCustom();
  const sec = (data[levelKey()].sectors || []).find(function(s) { return s.id === sectorId; });
  if (!sec) return;
  sec.name = (name || '').trim() || 'Сектор';
  data[levelKey()].sectors = sortSectors(data[levelKey()].sectors);
  saveCustom(data);
  renderQuestionsList();
}

function updateSectorCount(sectorId, value) {
  const data = loadCustom();
  const sec = (data[levelKey()].sectors || []).find(function(s) { return s.id === sectorId; });
  if (!sec) return;
  var n = parseInt(value, 10);
  if (isNaN(n) || n < 0) n = 0;
  sec.count = n;
  saveCustom(data);
}

function deleteSector(sectorId) {
  appConfirm('Удалить сектор и все задания в нём?').then(function(ok) {
    if (!ok) return;
    const data = loadCustom();
    data[levelKey()].sectors = (data[levelKey()].sectors || []).filter(function(s) { return s.id !== sectorId; });
    saveCustom(data);
    if (activeSectorId === sectorId) {
      activeSectorId = null;
      cancelForm();
    }
    renderQuestionsList();
  });
}

function startNewTaskInSector(sectorId) {
  activeSectorId = sectorId;
  startNewQuestion();
}

function saveTask() {
  const form = document.getElementById('form-task') || document.getElementById('question-form');
  clearFieldErrors(form);

  const answerTypeEl = document.querySelector('input[name="answer-type"]:checked');
  const answerType = answerTypeEl ? answerTypeEl.value : 'text';
  const content = readBlocks('task-blocks');
  const titleEl = document.getElementById('task-title');
  const title = (titleEl && titleEl.value.trim()) || '';

  let answerText = '';
  let answerTable = null;
  let hasError = false;

  if (!title) {
    markFieldError(titleEl, 'Обязательное поле: название задания');
    hasError = true;
  }
  if (!content.length) {
    const box = document.getElementById('task-blocks');
    markFieldError(box, 'Добавьте текст или картинку задания');
    hasError = true;
  }
  if (answerType === 'text') {
    const ansEl = document.getElementById('answer-text');
    answerText = (ansEl && ansEl.value || '').trim();
    if (!answerText) {
      markFieldError(ansEl, 'Обязательное поле: правильный ответ');
      hasError = true;
    }
  } else {
    answerTable = readEditTable('answer-table');
    const hasAny = answerTable.some(function(r) { return r.some(function(c) { return c !== ''; }); });
    if (!hasAny) {
      markFieldError(document.getElementById('answer-table'), 'Заполните хотя бы одну ячейку таблицы');
      hasError = true;
    }
  }
  if (hasError) {
    appAlert('Заполните обязательные поля формы');
    return;
  }

  const explanationBlocks = readBlocks('expl-blocks');
  const task = {
    kind: 'task',
    title,
    content,
    text: title,
    files: taskFiles.slice(),
    answerType,
    answerText,
    answerTable,
    explanationBlocks
  };

  const data = loadCustom();
  const lk = levelKey();
  if (editingId && editingId.sectorId != null && editingId.index != null) {
    const sec = (data[lk].sectors || []).find(function(s) { return s.id === editingId.sectorId; });
    if (sec) sec.tasks[editingId.index] = task;
  } else {
    const sec = (data[lk].sectors || []).find(function(s) { return s.id === activeSectorId; });
    if (!sec) {
      appAlert('Сектор не найден');
      return;
    }
    sec.tasks.push(task);
  }
  saveCustom(data);
  document.getElementById('question-form').classList.add('hidden');
  editingId = null;
  renderQuestionsList();
}

function renderQuestionsList() {
  const data = loadCustom();
  const lk = levelKey();
  const list = document.getElementById('questions-list');
  const sectorsList = document.getElementById('sectors-list');

  if (manageMode === 'general') {
    if (sectorsList) sectorsList.classList.add('hidden');
    if (list) list.classList.remove('hidden');
    const items = data[lk].general || [];
    if (!items.length) {
      list.innerHTML = '<div class="list-empty">Пока нет вопросов. Нажмите «+ Новый вопрос».</div>';
      return;
    }
    list.innerHTML = items.map(function(q, index) {
      const nq = normalizeQuestion(q);
      const opts = (nq.options || []).map(function(o, i) {
        const ok = nq.correct.includes(i);
        return '<li class="' + (ok ? 'correct-opt' : '') + '"><span class="check-icon">' + (ok ? '✓' : '') + '</span><span>' + escapeHtml(o) + '</span></li>';
      }).join('');
      const num = items.length - index; // номер стабильный: новые вопросы получают следующий номер
      return '<div class="q-card" id="q-card-' + num + '"><div class="q-card-header"><div class="q-card-text"><span class="q-card-num">№' + num + '</span> ' + escapeHtml(nq.text) +
        '</div><div class="q-card-actions"><button class="btn-edit" onclick="editQuestion(' + index +
        ')">Изменить</button><button class="btn-del" onclick="deleteQuestion(' + index +
        ')">Удалить</button></div></div><span class="q-card-meta">' +
        (nq.correct.length > 1 ? 'Несколько ответов' : 'Один ответ') +
        '</span><ul class="q-card-options">' + opts + '</ul></div>';
    }).join('');
    return;
  }

  if (list) list.classList.add('hidden');
  if (sectorsList) sectorsList.classList.remove('hidden');
  const sectors = sortSectors(data[lk].sectors || []);
  if (!sectors.length) {
    sectorsList.innerHTML = '<div class="list-empty">Пока нет секторов. Нажмите «+ Добавить сектор».</div>';
    return;
  }

  sectorsList.innerHTML = sectors.map(function(sec) {
    var tasksHtml;
    if (!(sec.tasks && sec.tasks.length)) {
      tasksHtml = '<div class="sector-empty">В секторе пока нет заданий</div>';
    } else {
      tasksHtml = sec.tasks.map(function(q, index) {
        var ans = q.answerType === 'table' ? 'таблица' : 'текст';
        var nFiles = (q.files && q.files.length) || 0;
        var title = q.title || q.text || 'Задание';
        return '<div class="q-card"><div class="q-card-header"><div class="q-card-text">' + escapeHtml(title) +
          '</div><div class="q-card-actions"><button class="btn-edit" onclick="editTaskInSector(\'' + sec.id +
          '\', ' + index + ')">Изменить</button><button class="btn-del" onclick="deleteTaskInSector(\'' + sec.id +
          '\', ' + index + ')">Удалить</button></div></div><span class="q-card-meta">Ответ: ' + ans +
          (nFiles ? ' · файлов: ' + nFiles : '') + '</span></div>';
      }).join('');
    }
    return '<div class="sector-card" id="sector-card-' + sec.id + '" data-id="' + sec.id + '"><div class="sector-header">' +
      '<input class="sector-name-input" value="' + escapeAttr(sec.name) + '" onchange="updateSectorName(\'' + sec.id +
      '\', this.value)" placeholder="Название сектора">' +
      '<div class="sector-count-wrap"><span>В тренажёр:</span>' +
      '<input type="number" min="0" value="' + sec.count + '" onchange="updateSectorCount(\'' + sec.id +
      '\', this.value)" title="Сколько заданий из сектора в тренажёре"></div>' +
      '<button class="btn btn-primary" onclick="startNewTaskInSector(\'' + sec.id +
      '\')">+ Новое задание</button>' +
      '<button class="btn btn-outline btn-danger-outline" onclick="deleteSector(\'' + sec.id +
      '\')">Удалить сектор</button></div><div class="sector-tasks">' + tasksHtml + '</div></div>';
  }).join('');
}

// —— Поиск по номеру ——
function goToNumber() {
  const input = document.getElementById('manage-search-input');
  const msg = document.getElementById('manage-search-msg');
  const n = parseInt(input && input.value, 10);
  if (msg) msg.textContent = '';
  if (isNaN(n) || n < 1) {
    if (msg) msg.textContent = 'Введите номер';
    return;
  }
  const data = loadCustom();
  const lk = levelKey();
  let el = null;
  if (manageMode === 'general') {
    const total = (data[lk].general || []).length;
    if (n > total) {
      if (msg) msg.textContent = 'Вопроса №' + n + ' нет (всего ' + total + ')';
      return;
    }
    el = document.getElementById('q-card-' + n);
  } else {
    const sec = (data[lk].sectors || []).find(function(s) {
      const m = String(s.name || '').match(/\d+/);
      return m && parseInt(m[0], 10) === n;
    });
    if (!sec) {
      if (msg) msg.textContent = 'Задания №' + n + ' нет';
      return;
    }
    el = document.getElementById('sector-card-' + sec.id);
  }
  if (!el) {
    if (msg) msg.textContent = 'Не найдено';
    return;
  }
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.remove('search-highlight');
  void el.offsetWidth;
  el.classList.add('search-highlight');
  setTimeout(function() { el.classList.remove('search-highlight'); }, 2500);
}

function editTaskInSector(sectorId, index) {
  activeSectorId = sectorId;
  editQuestion(index, sectorId);
}

function deleteTaskInSector(sectorId, index) {
  appConfirm('Удалить задание?').then(function(ok) {
    if (!ok) return;
    const data = loadCustom();
    const sec = (data[levelKey()].sectors || []).find(function(s) { return s.id === sectorId; });
    if (!sec) return;
    sec.tasks.splice(index, 1);
    saveCustom(data);
    cancelForm();
    renderQuestionsList();
  });
}

function editQuestion(index, sectorId) {
  const data = loadCustom();
  const lk = levelKey();
  var q;
  if (manageMode === 'general') {
    q = data[lk].general[index];
    editingId = { index: index };
  } else {
    var sid = sectorId || activeSectorId;
    var sec = (data[lk].sectors || []).find(function(s) { return s.id === sid; });
    q = sec && sec.tasks[index];
    activeSectorId = sid;
    editingId = { index: index, sectorId: sid };
  }
  if (!q) return;

  if (q.kind === 'task' || manageMode === 'informatics') {
    document.getElementById('form-heading').textContent = 'Редактирование задания';
    document.getElementById('form-general').classList.add('hidden');
    document.getElementById('form-task').classList.remove('hidden');

    const titleEl = document.getElementById('task-title');
    if (titleEl) titleEl.value = q.title || q.text || '';
    document.querySelector(`input[name="answer-type"][value="${q.answerType || 'text'}"]`).checked = true;
    document.getElementById('answer-text').value = q.answerText || '';
    document.getElementById('task-blocks').innerHTML = '';
    document.getElementById('expl-blocks').innerHTML = '';
    taskBlockId = 0;
    explBlockId = 0;
    taskFiles = Array.isArray(q.files) ? q.files.map(f => ({ ...f })) : [];
    renderTaskFilesList();

    // migrate old format
    let content = q.content;
    if (!content || !content.length) {
      content = [];
      if (q.taskContentType === 'image' && q.taskImage) content.push({ type: 'image', value: q.taskImage });
      if (q.text) content.push({ type: 'text', value: q.text });
      if (!content.length && q.text) content.push({ type: 'text', value: q.text });
    }
    content.forEach(b => addTaskBlock(b.type, b.value));
    if (!content.length) addTaskBlock('text');

    let expl = q.explanationBlocks;
    if (!expl || !expl.length) {
      expl = [];
      if (q.explanationType === 'image' && q.explanationImage) expl.push({ type: 'image', value: q.explanationImage });
      else if (q.explanation) expl.push({ type: 'text', value: q.explanation });
    }
    expl.forEach(b => addExplBlock(b.type, b.value));

    if (q.answerTable && q.answerTable.length) {
      tableRows = q.answerTable.length;
      tableCols = q.answerTable[0].length;
      buildEditTable('answer-table', tableRows, tableCols, q.answerTable);
    } else {
      tableRows = 2; tableCols = 2;
      buildEditTable('answer-table', 2, 2, null);
    }
    onAnswerTypeChange();
  } else {
    document.getElementById('form-heading').textContent = 'Редактирование вопроса';
    document.getElementById('form-general').classList.remove('hidden');
    document.getElementById('form-task').classList.add('hidden');
    document.getElementById('q-text').value = q.text;
    document.getElementById('q-explanation').value = q.explanation || '';
    const nq = normalizeQuestion(q);
    resetOptionFields(nq.options, nq.correct);
  }
  document.getElementById('question-form').classList.remove('hidden');
  scrollToForm();
}

function deleteQuestion(index) {
  appConfirm('Удалить?').then(function(ok) {
    if (!ok) return;
    const data = loadCustom();
    const lk = levelKey();
    if (manageMode !== 'general') return;
    data[lk].general.splice(index, 1);
    saveCustom(data);
    if (editingId && editingId.index === index) cancelForm();
    renderQuestionsList();
  });
}

function clearAllInSection() {
  appConfirm('Удалить все в этом разделе?').then(function(ok) {
    if (!ok) return;
    const data = loadCustom();
    const lk = levelKey();
    if (manageMode === 'general') data[lk].general = [];
    else data[lk].sectors = [];
    saveCustom(data);
    activeSectorId = null;
    cancelForm();
    renderQuestionsList();
  });
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/`/g, '&#96;');
}

// —— init ——


function loadFirebaseSdk() {
  // Скрипты уже в index.html — не вставляем теги (CSP часто блокирует динамическую загрузку)
  return new Promise(function(resolve, reject) {
    if (window.firebase && window.firebase.app) {
      resolve();
      return;
    }
    var n = 0;
    (function wait() {
      if (window.firebase && window.firebase.app) {
        resolve();
        return;
      }
      if (n++ > 100) {
        reject(new Error('Firebase SDK не найден на странице'));
        return;
      }
      setTimeout(wait, 50);
    })();
  });
}




function bootFirebase() {
  if (window._bootStarted && firebaseReady && cloudSynced && countContent(cloudCache) > 50) return;
  window._bootStarted = true;

  function afterInit() {
    // REST умеет работать даже без SDK; SDK нужен для записи админом
    pullMetaFromCloud().then(function() {
      try { listenCloud(); } catch (e) {}
      return Promise.all([
        pullCategory('first', ['general', 'sectors']),
        pullCategory('highest', ['general', 'sectors'])
      ]);
    }).then(function() {
      updateCustomCounts();
      applyHomeSettings();
      var n = countContent(cloudCache);
      setSyncStatus(n ? 'ok' : 'err', n ? ('Загружено: ' + n) : 'Нет данных');
      console.log('boot done', n);
    }).catch(function(e) {
      console.error('boot sync', e);
      setSyncStatus(countContent(cloudCache) ? 'ok' : 'err', 'Офлайн / ошибка');
      updateCustomCounts();
    });
  }

  function start() {
    try { initFirebase(); } catch (e) { console.error(e); }
    afterInit();
  }

  if (window.firebase && window.firebase.app) {
    start();
    return;
  }
  loadFirebaseSdk().then(start).catch(function() {
    // SDK нет — всё равно читаем через REST
    afterInit();
  });
}





// —— Админ (Firebase Auth) ——
const ADMIN_UID = (typeof window !== 'undefined' && window.ADMIN_UID) || 'tJqSbhZjNzL5Bm0vi7Umy8Kn3Vc2';
let firebaseReady = false;
let adminUser = null;

function initFirebase() {
  try {
    const cfg = window.FIREBASE_CONFIG || {};
    if (!cfg.apiKey || !cfg.authDomain || !cfg.projectId) {
      console.warn('Firebase: заполните FIREBASE_CONFIG');
      firebaseReady = false;
      return false;
    }
    if (!window.firebase) {
      console.warn('Firebase SDK не загружен');
      firebaseReady = false;
      return false;
    }
    if (!firebase.apps.length) {
      firebase.initializeApp(cfg);
    }
    firebaseReady = true;
    try { firebase.database().goOnline(); } catch (e) {}
    

    const auth = firebase.auth();
    auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL)
      .catch(function() {
        return auth.setPersistence(firebase.auth.Auth.Persistence.SESSION);
      })
      .finally(function() {
        auth.onAuthStateChanged(function(user) {
          if (user && user.uid === ADMIN_UID) {
            adminUser = user;
            applyAdminUI();
            // сохранить локальные данные ДО pull (иначе 52 затрутся 20 из облака)
            pullMetaFromCloud().then(function() {
              updateCustomCounts();
              applyHomeSettings();
            });
          } else if (user && user.uid !== ADMIN_UID) {
            adminUser = null;
            auth.signOut();
            applyAdminUI();
          } else {
            adminUser = null;
            applyAdminUI();
          }
        });
      });

    if (!cloudCache || !countContent(cloudCache)) {
      cloudCache = readLocalStore();
    }
    updateCustomCounts();
    applyHomeSettings();
    // загрузка данных — из bootFirebase (единая точка для всех браузеров)
    return true;
  } catch (e) {
    console.error('Firebase init error', e);
    firebaseReady = false;
    return false;
  }
}

function isAdmin() {
  return !!(adminUser && adminUser.uid === ADMIN_UID);
}

function applyAdminUI() {
  const on = isAdmin();
  document.body.classList.toggle('is-admin', on);
  const btn = document.getElementById('profile-btn');
  if (btn) btn.classList.toggle('is-admin', on);
  const loginView = document.getElementById('auth-login-view');
  const adminView = document.getElementById('auth-admin-view');
  if (loginView && adminView) {
    if (on) {
      loginView.classList.add('hidden');
      loginView.style.display = 'none';
      adminView.classList.remove('hidden');
      adminView.style.display = '';
    } else {
      loginView.classList.remove('hidden');
      loginView.style.display = '';
      adminView.classList.add('hidden');
      adminView.style.display = 'none';
    }
  }
  renderExtraBlocks();
  renderTasksSectorFilters();
}

function openAuthPanel() {
  const modal = document.getElementById('auth-modal');
  if (!modal) return;
  applyAdminUI();
  modal.classList.remove('hidden');
  if (!isAdmin()) {
    const login = document.getElementById('auth-login');
    const pass = document.getElementById('auth-password');
    const err = document.getElementById('auth-error');
    if (login) login.value = '';
    if (pass) pass.value = '';
    if (err) { err.textContent = ''; err.classList.add('hidden'); }
    // гость: только форма входа, кнопка «Выйти» скрыта
    const adminView = document.getElementById('auth-admin-view');
    if (adminView) {
      adminView.classList.add('hidden');
      adminView.style.display = 'none';
    }
    setTimeout(function() { if (login) login.focus(); }, 50);
  }
}

function closeAuthPanel() {
  const modal = document.getElementById('auth-modal');
  if (modal) modal.classList.add('hidden');
}

function setAuthError(msg) {
  const err = document.getElementById('auth-error');
  if (!err) return;
  if (!msg) {
    err.textContent = '';
    err.classList.add('hidden');
  } else {
    err.textContent = msg;
    err.classList.remove('hidden');
  }
}

function tryAdminLogin() {
  const email = (document.getElementById('auth-login').value || '').trim();
  const password = document.getElementById('auth-password').value || '';
  const btn = document.querySelector('#auth-login-view .btn-primary');
  clearFieldErrors(document.getElementById('auth-login-view'));
  if (!email) {
    markFieldError(document.getElementById('auth-login'), 'Введите логин');
    setAuthError('Заполните обязательные поля');
    return;
  }
  if (!password) {
    markFieldError(document.getElementById('auth-password'), 'Введите пароль');
    setAuthError('Заполните обязательные поля');
    return;
  }
  if (!window.firebase || !firebase.auth) {
    setAuthError('Загрузка Firebase… Повторите через секунду.');
    bootFirebase();
    return;
  }
  if (!firebaseReady) {
    try { initFirebase(); } catch (e) {}
  }
  if (!firebaseReady) {
    setAuthError('Нет связи с Firebase. Проверьте интернет.');
    return;
  }
  setAuthError('');
  if (btn) { btn.disabled = true; btn.textContent = 'Вход…'; }
  

  firebase.auth().setPersistence(firebase.auth.Auth.Persistence.LOCAL)
    .catch(function() { return null; })
    .then(function() {
      return firebase.auth().signInWithEmailAndPassword(email, password);
    })
    .then(function(cred) {
      if (!cred.user || cred.user.uid !== ADMIN_UID) {
        return firebase.auth().signOut().then(function() {
          setAuthError('Нет прав администратора');
        });
      }
      adminUser = cred.user;
      applyAdminUI();
      return ensureDataLoaded(true).then(function() {
        updateCustomCounts();
        applyHomeSettings();
        closeAuthPanel();
      });
    })
    .catch(function(e) {
      var msg = 'Ошибка входа';
      if (e && e.code === 'auth/invalid-credential') msg = 'Неверный логин или пароль';
      else if (e && e.code === 'auth/user-not-found') msg = 'Пользователь не найден';
      else if (e && e.code === 'auth/wrong-password') msg = 'Неверный пароль';
      else if (e && e.code === 'auth/invalid-email') msg = 'Нужен email аккаунта Firebase';
      else if (e && e.code === 'auth/too-many-requests') msg = 'Слишком много попыток. Позже.';
      else if (e && e.code === 'auth/network-request-failed') msg = 'Нет сети. Проверьте интернет.';
      else if (e && e.message) msg = e.message;
      setAuthError(msg);
    })
    .finally(function() {
      if (btn) { btn.disabled = false; btn.textContent = 'Войти'; }
    });
}

function adminLogout() {
  if (firebaseReady && firebase.auth) {
    firebase.auth().signOut().finally(function() {
      adminUser = null;
      applyAdminUI();
      closeAuthPanel();
      const manage = document.getElementById('manage-page');
      if (manage && manage.classList.contains('active')) goHome();
    });
  } else {
    adminUser = null;
    applyAdminUI();
    closeAuthPanel();
  }
}

function requireAdmin() {
  if (isAdmin()) return true;
  appAlert('Редактирование доступно только администратору. Войдите через иконку профиля.');
  openAuthPanel();
  return false;
}


document.addEventListener('DOMContentLoaded', function() {
  // 1) Мгновенный UI из localStorage — Chrome / Firefox / Safari / Edge / Яндекс
  try {
    cloudCache = readLocalStore();
  } catch (e) {
    cloudCache = emptyStore();
  }
  if (cloudCache && cloudCache.updatedAt) lastCloudUpdatedAt = cloudCache.updatedAt;
  if (cloudCache && cloudCache.updatedAt) {
    categoryFreshness.first = cloudCache.updatedAt;
    categoryFreshness.highest = cloudCache.updatedAt;
  }
  applyAdminUI();
  updateCustomCounts();
  applyHomeSettings();
  setSyncStatus(
    countContent(cloudCache) ? 'ok' : 'syncing',
    countContent(cloudCache) ? 'Из кэша' : 'Загрузка…'
  );
  if (!restoreQuizProgress()) {
    showPage('home-page');
  }
  // 2) Firebase + синхронизация (единый boot для всех браузеров)
  setTimeout(bootFirebase, 0);
  document.addEventListener('paste', handleClipboardPaste);
  const syncEl = document.getElementById('sync-status');
  if (syncEl) syncEl.addEventListener('click', function() { forceFullSync(); });
  document.addEventListener('visibilitychange', function() {
    if (document.visibilityState === 'visible' && firebaseReady) {
      const prevUpdatedAt = lastCloudUpdatedAt;
      pullMetaFromCloud().then(function() {
        if (lastCloudUpdatedAt !== prevUpdatedAt) {
          refreshLoadedCategories();
        }
        applyHomeSettings();
      });
    }
  });

  function authEnter(e) {
    if (e.key === 'Enter') { e.preventDefault(); tryAdminLogin(); }
  }
  const _ap = document.getElementById('auth-password');
  const _al = document.getElementById('auth-login');
  if (_ap) _ap.addEventListener('keydown', authEnter);
  if (_al) _al.addEventListener('keydown', authEnter);
  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') { closeAuthPanel(); closeButtonEdit(); }
  });
  const btnEditModal = document.getElementById('btn-edit-modal');
  if (btnEditModal) btnEditModal.addEventListener('click', function(e) {
    if (e.target === btnEditModal) closeButtonEdit();
  });
  const authModal = document.getElementById('auth-modal');
  if (authModal) authModal.addEventListener('click', function(e) {
    if (e.target === authModal) closeAuthPanel();
  });

  const firstInput = document.getElementById('count-first');
  const highestInput = document.getElementById('count-highest');
  if (firstInput) {
    firstInput.addEventListener('change', () => {
      let v = parseInt(firstInput.value, 10);
      if (isNaN(v) || v < 1) v = 1;
      if (v > 300) v = 300;
      firstInput.value = v;
    });
  }
  if (highestInput) {
    highestInput.addEventListener('change', () => {
      let v = parseInt(highestInput.value, 10);
      if (isNaN(v) || v < 1) v = 1;
      if (v > 600) v = 600;
      highestInput.value = v;
    });
  }
  ['tasks-repeat-first', 'tasks-repeat-highest'].forEach(function(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('change', function() {
      let v = parseInt(el.value, 10);
      if (isNaN(v) || v < 1) v = 1;
      if (v > 50) v = 50;
      el.value = v;
    });
  });
});
