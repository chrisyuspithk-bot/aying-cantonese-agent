'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const STORE_KEY = 'aying.settings.v2';

const DEFAULT_SETTINGS = {
  llmBaseUrl: 'https://integrate.api.nvidia.com/v1',
  llmModel: 'nvidia/nemotron-3-ultra-550b-a55b',
  llmKey: '',
  ttsProvider: 'google-cloud',
  ttsVoice: 'yue-HK-Standard-A',
  rate: 1,
  sttProvider: 'google',
  autoSpeak: true,
  handsFree: true,
  googleKey: '',
};

const settings = { ...DEFAULT_SETTINGS };

const state = {
  sessionId: newId(),
  busy: false,
  listening: false,
  speaking: false,
  approval: null,
  micWanted: false,
  emptyCycles: 0,
  rec: null,
  recSupported: false,
};

const el = {
  stage: $('#stage'),
  avatar: $('#avatar'),
  status: $('#status'),
  statusText: $('#statusText'),
  caption: $('#caption'),
  log: $('#log'),
  input: $('#input'),
  sendBtn: $('#sendBtn'),
  micBtn: $('#micBtn'),
  mouthPath: $('#mouthPath'),
  mouthLine: $('#mouthLine'),
  voiceBadge: $('#voiceBadge'),
  quick: $('#quick'),
};

const STATUS_TEXT = { idle: '待機中', listening: '聽緊你講', thinking: '諗緊…', speaking: '講緊嘢' };

/* ------------------------------------------------------------ 小工具 */

function newId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function loadSettings() {
  try {
    Object.assign(settings, JSON.parse(localStorage.getItem(STORE_KEY) || '{}'));
  } catch { /* 壞資料就用預設 */ }
}

function saveSettings() {
  localStorage.setItem(STORE_KEY, JSON.stringify(settings));
}

function llmPayload() {
  return {
    base_url: settings.llmBaseUrl || undefined,
    model: settings.llmModel || undefined,
    api_key: settings.llmKey || undefined,
  };
}

function setState(name) {
  el.stage.dataset.state = name;
  el.status.dataset.state = name;
  el.statusText.textContent = STATUS_TEXT[name] || name;
}

function setMouth(open) {
  const cx = 170, cy = 224;
  const w = 18 + 3.5 * open;
  const h = 1.4 + 14 * open;
  el.mouthPath.setAttribute('d',
    `M ${cx - w} ${cy} Q ${cx} ${cy - h} ${cx + w} ${cy} Q ${cx} ${cy + h * 1.15} ${cx - w} ${cy} Z`);
  el.mouthLine.setAttribute('d', `M ${cx - w} ${cy} Q ${cx} ${cy - h} ${cx + w} ${cy}`);
}

function splitSentences(text) {
  const parts = text.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [text];
  return parts.map(s => s.trim()).filter(Boolean);
}

/* ------------------------------------------------------------ 語音合成 */

const voice = {
  audio: null,
  ctx: null,
  analyser: null,
  buf: null,
  token: 0,
  usingBrowser: false,
  url: null,

  unlock() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return;
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    this.ctx = new Ctx();
    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'auto';
    const src = this.ctx.createMediaElementSource(this.audio);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.75;
    src.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
    this.buf = new Uint8Array(this.analyser.fftSize);
  },

  stop() {
    this.token++;
    this.usingBrowser = false;
    state.speaking = false;
    if (this.audio) {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
    if (window.speechSynthesis) speechSynthesis.cancel();
  },

  async speak(text) {
    const clean = (text || '').trim();
    if (!clean) return;
    this.stop();
    const myToken = this.token;
    state.speaking = true;
    setState('speaking');
    el.caption.textContent = clean;
    el.caption.classList.remove('interim');

    // 保險：就算音頻 / 語音引擎唔回調，都唔好卡死介面
    const budget = Math.min(90000, 6000 + clean.length * 320);
    let timer = 0;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => { this.stop(); resolve(); }, budget);
    });

    try {
      const task = settings.ttsProvider === 'browser'
        ? this.speakBrowser(clean)
        : this.speakGoogle(clean, myToken);
      await Promise.race([task, guard]);
    } catch (err) {
      console.warn('[tts] 失敗，改用瀏覽器語音', err);
      if (myToken === this.token) {
        await Promise.race([this.speakBrowser(clean).catch(() => {}), guard]);
      }
    } finally {
      clearTimeout(timer);
      if (myToken === this.token) {
        state.speaking = false;
        setState(state.listening ? 'listening' : 'idle');
      }
    }
  },

  async speakGoogle(text, myToken) {
    const chunks = splitSentences(text);
    for (const chunk of chunks) {
      if (myToken !== this.token) return;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch('/api/tts', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: chunk,
          provider: settings.ttsProvider,
          voice: settings.ttsVoice,
          rate: settings.rate,
          api_key: settings.googleKey || undefined,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`tts ${res.status}`);
      const actual = res.headers.get('X-TTS-Provider');
      if (actual === 'google-cloud') el.voiceBadge.textContent = 'Google 粵語語音 · yue-HK';
      else if (actual === 'google-translate') el.voiceBadge.textContent = 'Google 語音（translate 後備）';
      const blob = await res.blob();
      if (myToken !== this.token) return;
      await this.playBlob(blob);
    }
  },

  playBlob(blob) {
    this.unlock();
    return new Promise((resolve, reject) => {
      const audio = this.audio;
      if (!audio) { resolve(); return; }
      this.url = URL.createObjectURL(blob);
      const finish = () => {
        audio.onended = null;
        audio.onerror = null;
        if (this.url) { URL.revokeObjectURL(this.url); this.url = null; }
        resolve();
      };
      audio.onended = finish;
      audio.onerror = () => { finish(); reject(new Error('audio playback failed')); };
      audio.src = this.url;
      audio.play().catch(err => { finish(); reject(err); });
    });
  },

  speakBrowser(text) {
    return new Promise((resolve) => {
      if (!window.speechSynthesis) { resolve(); return; }
      const synth = window.speechSynthesis;
      const utter = new SpeechSynthesisUtterance(text);
      const voices = synth.getVoices() || [];
      const pick = voices.find(v => /^zh[-_]HK/i.test(v.lang))
        || voices.find(v => /yue/i.test(v.lang))
        || voices.find(v => /^zh[-_]TW/i.test(v.lang))
        || voices.find(v => /^zh/i.test(v.lang));
      if (pick) utter.voice = pick;
      utter.lang = pick ? pick.lang : 'zh-HK';
      utter.rate = Math.max(0.6, Math.min(1.5, settings.rate));
      utter.pitch = 1.05;
      this.usingBrowser = true;
      el.voiceBadge.textContent = '瀏覽器語音 · zh-HK';
      let done = false;
      let watchdog = 0;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(watchdog);
        this.usingBrowser = false;
        resolve();
      };
      watchdog = setTimeout(finish, Math.min(60000, 4000 + text.length * 260));
      utter.onend = finish;
      utter.onerror = finish;
      synth.cancel();
      synth.speak(utter);
    });
  },
};

/* 嘴部動畫：有音頻就用真實音量，瀏覽器語音就用合成包絡 */
let mouthOpen = 0;
let silentSince = 0;

function mouthLoop() {
  requestAnimationFrame(mouthLoop);
  let target = 0;
  if (state.speaking) {
    const playing = voice.analyser && voice.audio && !voice.audio.paused && !voice.audio.ended;
    let rms = 0;
    if (playing) {
      voice.analyser.getByteTimeDomainData(voice.buf);
      let sum = 0;
      for (let i = 0; i < voice.buf.length; i++) {
        const v = (voice.buf[i] - 128) / 128;
        sum += v * v;
      }
      rms = Math.sqrt(sum / voice.buf.length);
    }
    if (playing && rms > 0.004) {
      silentSince = 0;
      target = Math.min(1, Math.pow(rms * 7.5, 0.85));
    } else {
      if (!silentSince) silentSince = performance.now();
      // 冇聲（靜音裝置 / 未解鎖）都要有嘴型，唔係就似壞咗
      if (!playing || performance.now() - silentSince > 500) {
        const t = performance.now() / 1000;
        target = 0.18 + 0.5 * Math.abs(Math.sin(t * 9.4)) * (0.6 + 0.4 * Math.sin(t * 2.7));
      }
    }
  } else {
    silentSince = 0;
  }
  mouthOpen += (target - mouthOpen) * 0.42;
  if (mouthOpen < 0.01) mouthOpen = 0;
  setMouth(mouthOpen);
}

function blinkLoop() {
  const wait = 2600 + Math.random() * 3600;
  setTimeout(() => {
    el.avatar.classList.remove('blink');
    void el.avatar.getBoundingClientRect();
    el.avatar.classList.add('blink');
    setTimeout(() => el.avatar.classList.remove('blink'), 200);
    blinkLoop();
  }, wait);
}

/* ------------------------------------------------------------ 語音辨識 */

const APPROVE_WORDS = ['批准', '確認', '確定', '係', '是', '好', '啱', 'ok', 'okay', 'yes', '訂啦', '可以'];
const REJECT_WORDS = ['唔好', '唔係', '拒絕', '取消', '唔訂', '唔使', 'no', 'nope', '唔要'];

function matchWord(text, words) {
  const t = text.toLowerCase();
  return words.some(w => t.includes(w));
}

function initRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    state.recSupported = false;
    el.micBtn.disabled = true;
    el.micBtn.title = '呢個瀏覽器唔支援語音辨識（建議用 Chrome），你可以打字';
    el.voiceBadge.textContent = '語音輸入唔支援';
    return;
  }
  state.recSupported = true;
  const rec = new SR();
  rec.lang = 'zh-HK';
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    state.listening = true;
    el.micBtn.classList.add('listening');
    if (!state.speaking) setState('listening');
  };

  rec.onresult = (ev) => {
    let interim = '';
    let final = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      if (r.isFinal) final += r[0].transcript;
      else interim += r[0].transcript;
    }
    if (interim) {
      el.caption.textContent = interim;
      el.caption.classList.add('interim');
    }
    if (final.trim()) {
      state.emptyCycles = 0;
      el.caption.classList.remove('interim');
      handleUtterance(final.trim());
    }
  };

  rec.onerror = (ev) => {
    if (ev.error === 'no-speech' || ev.error === 'aborted') return;
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
      state.micWanted = false;
      el.caption.textContent = '麥克風未獲准用。請喺瀏覽器網址列左邊撳鎖頭，允許麥克風。';
    }
  };

  rec.onend = () => {
    state.listening = false;
    el.micBtn.classList.remove('listening');
    if (state.micWanted && settings.handsFree && !state.busy && !state.speaking && state.emptyCycles < 6) {
      state.emptyCycles++;
      setTimeout(() => { if (state.micWanted && !state.speaking && !state.busy) startListening(true); }, 320);
    } else {
      if (state.emptyCycles >= 6 && state.micWanted) {
        state.micWanted = false;
        el.caption.textContent = '冇聽到你講嘢，我收咪先。想講嘢再撳個咪。';
      }
      if (!state.speaking) setState('idle');
    }
  };

  state.rec = rec;
}

function startListening(auto = false) {
  if (!state.rec || state.busy) return;
  if (!auto) state.micWanted = true;
  if (state.speaking) return;
  try {
    state.rec.start();
  } catch { /* 已經喺度聽 */ }
}

function stopListening(keepIntent = false) {
  if (!keepIntent) state.micWanted = false;
  if (state.rec && state.listening) state.rec.stop();
  el.micBtn.classList.remove('listening');
  if (!state.speaking) setState('idle');
}

function handleUtterance(text) {
  if (state.busy) return;

  if (state.approval) {
    if (matchWord(text, APPROVE_WORDS)) {
      decide(state.approval.id, true);
      return;
    }
    if (matchWord(text, REJECT_WORDS)) {
      decide(state.approval.id, false);
      return;
    }
    el.caption.textContent = '而家等你批准呢張訂票：講「批准」或者「唔好」。';
    return;
  }

  sendToAgent(text);
}

/* ------------------------------------------------------------ 對話流程 */

function addUserMsg(text) {
  const node = document.createElement('div');
  node.className = 'msg user';
  node.innerHTML = '<div class="who">你</div><div class="body"><div class="bubble"></div></div>';
  node.querySelector('.bubble').textContent = text;
  el.log.appendChild(node);
  el.log.scrollTop = el.log.scrollHeight;
}

function addBotMsg(text, { tools = [], isError = false } = {}) {
  const node = document.createElement('div');
  node.className = 'msg bot';
  node.innerHTML = '<div class="who">影</div><div class="body"></div>';
  const body = node.querySelector('.body');

  if (tools.length) {
    const wrap = document.createElement('div');
    wrap.className = 'tools';
    tools.forEach(t => {
      const chip = document.createElement('span');
      chip.className = 'tool-chip' + (t.status === 'done' ? ' done' : t.status === 'rejected' ? ' rejected' : '');
      chip.textContent = (t.status === 'done' ? '✓ ' : t.status === 'rejected' ? '✕ ' : '… ') + (t.label || t.tool);
      wrap.appendChild(chip);
    });
    body.appendChild(wrap);
  }

  if (text) {
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    if (isError) bubble.style.color = '#ffc0c9';
    body.appendChild(bubble);
  }

  el.log.appendChild(node);
  el.log.scrollTop = el.log.scrollHeight;
  return node;
}

function addThinking() {
  const node = document.createElement('div');
  node.className = 'msg bot';
  node.innerHTML = '<div class="who">影</div><div class="body"><div class="typing"><i></i><i></i><i></i></div></div>';
  el.log.appendChild(node);
  el.log.scrollTop = el.log.scrollHeight;
  return node;
}

function addApprovalCard(approval) {
  const d = approval.detail || {};
  const node = document.createElement('div');
  node.className = 'approval';
  node.innerHTML = `
    <h3>等你批准：訂 ${d.seats ?? '?'} 張飛</h3>
    <dl>
      <dt>電影</dt><dd>${escapeHtml(d.movie || '—')}</dd>
      <dt>戲院</dt><dd>${escapeHtml(d.cinema || '—')}</dd>
      <dt>時間</dt><dd>${escapeHtml(d.time || '—')}</dd>
      <dt>張數</dt><dd>${d.seats ?? '?'} 張</dd>
      <dt>總價</dt><dd>$${d.total ?? '—'}</dd>
    </dl>
    <div class="actions">
      <button class="ok">批准訂票</button>
      <button class="no">唔訂喇</button>
    </div>`;
  node.querySelector('.ok').onclick = () => decide(approval.id, true, node);
  node.querySelector('.no').onclick = () => decide(approval.id, false, node);
  el.log.appendChild(node);
  el.log.scrollTop = el.log.scrollHeight;
  return node;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function sendToAgent(text) {
  if (state.busy) return;
  state.busy = true;
  if (state.speaking) voice.stop();
  stopListening(true);
  addUserMsg(text);
  const thinking = addThinking();
  setState('thinking');

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_id: state.sessionId, text, llm: llmPayload() }),
    });
    const data = await res.json().catch(() => ({}));
    thinking.remove();
    if (!res.ok) {
      addBotMsg(data.detail || '伺服器有啲問題，再試多次。', { isError: true });
      setState('idle');
      return;
    }
    state.busy = false;
    await handleResult(data);
  } catch (err) {
    thinking.remove();
    addBotMsg('網絡斷咗，檢查下連線再試。', { isError: true });
    setState('idle');
  } finally {
    state.busy = false;
  }
}

async function decide(approvalId, approved, card) {
  if (state.busy || !state.approval) return;
  state.busy = true;
  state.approval = null;
  const target = card || $$('.approval').pop();
  $$('.approval button').forEach(b => { b.disabled = true; });
  if (target) {
    const actions = target.querySelector('.actions');
    if (actions) {
      actions.innerHTML = `<div class="decision ${approved ? 'ok' : 'no'}">${approved ? '✓ 已批准' : '✕ 已拒絕'}</div>`;
    }
  }
  const thinking = addThinking();
  setState('thinking');

  try {
    const res = await fetch('/api/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session_id: state.sessionId,
        approval_id: approvalId,
        approved,
        llm: llmPayload(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    thinking.remove();
    if (!res.ok) {
      addBotMsg(data.detail || '處理唔到呢張訂單。', { isError: true });
      setState('idle');
      return;
    }
    state.busy = false;
    await handleResult(data);
  } catch {
    thinking.remove();
    addBotMsg('網絡斷咗，再試多次。', { isError: true });
    setState('idle');
  } finally {
    state.busy = false;
    if (dbOpen) renderDb();
  }
}

async function handleResult(data) {
  const tools = data.events || [];

  if (data.error) {
    addBotMsg(data.error, { tools, isError: true });
    setState('idle');
    return;
  }

  if (data.approval) {
    if (tools.length) addBotMsg('', { tools });
    state.approval = data.approval;
    addApprovalCard(data.approval);
    const line = '呢張訂票要你批准先，撳「批准訂票」，或者直接講「批准」。';
    el.caption.textContent = line;
    if (settings.autoSpeak) await voice.speak(line);
    setState('idle');
    if (settings.handsFree && state.micWanted) startListening(true);
    return;
  }

  if (data.reply) {
    addBotMsg(data.reply, { tools });
    el.caption.textContent = data.reply;
    if (settings.autoSpeak) {
      await voice.speak(data.reply);
    }
  } else if (tools.length) {
    addBotMsg('', { tools });
  }

  setState('idle');
  if (settings.handsFree && state.micWanted) startListening(true);
}

/* ------------------------------------------------------------ 資料庫 */

let dbOpen = false;

async function renderDb() {
  const body = $('#dbBody');
  try {
    const res = await fetch('/api/db');
    const db = await res.json();

    const slotRows = db.timeslots.map(t => `
      <tr><td>${t.id}</td><td>${escapeHtml(t.movie)}</td><td>${escapeHtml(t.cinema)}</td>
      <td class="num">${t.time}</td><td class="num">$${t.price}</td><td class="num">${t.seats_left}</td></tr>`).join('');

    const bookingRows = db.bookings.length
      ? db.bookings.map(b => `
        <tr><td>${b.id}</td><td>${escapeHtml(b.slot ? b.slot.movie : '—')}</td>
        <td>${escapeHtml(b.slot ? b.slot.cinema : '—')}</td>
        <td class="num">${b.slot ? b.slot.time : '—'}</td><td class="num">${b.seats}</td>
        <td class="num">${b.slot ? '$' + b.slot.price * b.seats : '—'}</td></tr>`).join('')
      : '<tr><td colspan="6" style="color:#6f7a94">（仲未有訂票）</td></tr>';

    body.innerHTML = `
      <div class="db-section">
        <h3>movies</h3>
        <table><thead><tr><th>id</th><th>title</th><th>genre</th></tr></thead><tbody>
          ${db.movies.map(m => `<tr><td>${m.id}</td><td>${escapeHtml(m.title)}</td><td>${escapeHtml(m.genre)}</td></tr>`).join('')}
        </tbody></table>
      </div>
      <div class="db-section">
        <h3>cinemas</h3>
        <table><thead><tr><th>id</th><th>name</th><th>address</th><th>parking</th></tr></thead><tbody>
          ${db.cinemas.map(c => `<tr><td>${c.id}</td><td>${escapeHtml(c.name)}</td><td>${escapeHtml(c.address)}</td>
            <td><span class="pill ${c.parking ? '' : 'off'}">${c.parking ? '有' : '無'}</span></td></tr>`).join('')}
        </tbody></table>
      </div>
      <div class="db-section">
        <h3>timeslots</h3>
        <table><thead><tr><th>id</th><th>電影</th><th>戲院</th><th>時間</th><th>票價</th><th>剩餘</th></tr></thead>
        <tbody>${slotRows}</tbody></table>
      </div>
      <div class="db-section">
        <h3>bookings</h3>
        <table><thead><tr><th>id</th><th>電影</th><th>戲院</th><th>時間</th><th>張數</th><th>總價</th></tr></thead>
        <tbody>${bookingRows}</tbody></table>
      </div>`;
  } catch {
    body.innerHTML = '<p class="note warn">讀唔到資料庫。</p>';
  }
}

/* ------------------------------------------------------------ 設定面板 */

let serverConfig = null;

function openSettings() {
  $('#setBaseUrl').value = settings.llmBaseUrl;
  $('#setModel').value = settings.llmModel;
  $('#setKey').value = settings.llmKey;
  $('#setTts').value = settings.ttsProvider;
  $('#setVoice').value = settings.ttsVoice;
  $('#setRate').value = settings.rate;
  $('#rateVal').textContent = Number(settings.rate).toFixed(2);
  $('#setAutoSpeak').checked = settings.autoSpeak;
  $('#setHandsFree').checked = settings.handsFree;
  $('#setStt').value = settings.sttProvider;
  $('#setGoogleKey').value = settings.googleKey;
  updateNotes();
  $('#settingsModal').classList.remove('hidden');
}

function updateNotes() {
  const hasServerKey = !!(serverConfig && serverConfig.llm && serverConfig.llm.has_key);
  $('#llmNote').textContent = hasServerKey
    ? '伺服器環境已經有 API Key，呢度可以留空。'
    : '未設定。去 build.nvidia.com 攞一條 nvapi- 開頭嘅 key，貼落嚟（只會存喺你部機嘅 localStorage）。';

  const hasGoogle = !!(serverConfig && serverConfig.google && serverConfig.google.has_key) || !!settings.googleKey;
  $('#googleNote').textContent = hasGoogle
    ? '已經有 Google key，可以用 yue-HK 嘅 Cloud TTS / STT。'
    : '冇 key 都可以用：TTS 會自動改用 Google 翻譯語音（免 key），STT 用瀏覽器內建嘅 Google 語音辨識。';
  $('#googleNote').classList.toggle('warn', !hasGoogle);
}

function saveSettingsFromForm() {
  settings.llmBaseUrl = $('#setBaseUrl').value.trim();
  settings.llmModel = $('#setModel').value.trim();
  settings.llmKey = $('#setKey').value.trim();
  settings.ttsProvider = $('#setTts').value;
  settings.ttsVoice = $('#setVoice').value.trim() || 'yue-HK-Standard-A';
  settings.rate = parseFloat($('#setRate').value) || 1;
  settings.autoSpeak = $('#setAutoSpeak').checked;
  settings.handsFree = $('#setHandsFree').checked;
  settings.sttProvider = $('#setStt').value;
  settings.googleKey = $('#setGoogleKey').value.trim();
  saveSettings();
  updateBadge();
  voice.unlock();
}

function updateBadge() {
  const map = {
    'google-cloud': 'Google 粵語語音 · yue-HK',
    'google-translate': 'Google 翻譯語音',
    browser: '瀏覽器語音 · zh-HK',
  };
  el.voiceBadge.textContent = map[settings.ttsProvider] || '語音';
}

/* ------------------------------------------------------------ 事件綁定 */

function bind() {
  el.sendBtn.onclick = () => {
    const text = el.input.value.trim();
    if (!text) return;
    el.input.value = '';
    voice.unlock();
    sendToAgent(text);
  };

  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      el.sendBtn.click();
    }
  });

  el.input.addEventListener('focus', () => { state.micWanted = false; });

  el.micBtn.onclick = () => {
    voice.unlock();
    if (state.listening || state.micWanted) {
      stopListening();
      el.caption.textContent = '唔聽住，想講嘢再撳我。';
    } else {
      startListening();
      el.caption.textContent = '聽緊你講…';
    }
  };

  el.quick.onclick = (e) => {
    const btn = e.target.closest('button[data-say]');
    if (!btn) return;
    voice.unlock();
    sendToAgent(btn.dataset.say);
  };

  $$('[data-close]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.close;
      if (id === 'settingsModal') saveSettingsFromForm();
      $('#' + id).classList.add('hidden');
    };
  });

  $('#btnSettings').onclick = openSettings;

  $('#btnDb').onclick = () => {
    dbOpen = true;
    $('#dbModal').classList.remove('hidden');
    renderDb();
  };

  $('#btnReset').onclick = async () => {
    voice.stop();
    try {
      const res = await fetch('/api/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: state.sessionId }),
      });
      const data = await res.json();
      state.sessionId = data.session_id || newId();
    } catch { /* 離線都照重設介面 */ }
    state.approval = null;
    el.log.innerHTML = '';
    greet();
    setState('idle');
  };

  $('#setRate').oninput = (e) => {
    $('#rateVal').textContent = Number(e.target.value).toFixed(2);
  };

  $('#btnTestVoice').onclick = () => {
    saveSettingsFromForm();
    voice.unlock();
    voice.speak('你好，我係阿影，今晚想睇邊套戲呀？');
  };

  $('#dbModal').addEventListener('click', (e) => {
    if (e.target.id === 'dbModal') { dbOpen = false; $('#dbModal').classList.add('hidden'); }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) voice.stop();
  });

  window.addEventListener('beforeunload', () => voice.stop());
}

/* ------------------------------------------------------------ 啟動 */

function greet() {
  addBotMsg('你好，我係阿影。想睇邊套戲、去邊間戲院、幾點、幾多位呀？');
}

async function boot() {
  loadSettings();
  updateBadge();
  initRecognition();
  bind();
  setMouth(0);
  mouthLoop();
  blinkLoop();
  greet();
  setState('idle');

  try {
    const res = await fetch('/api/config');
    serverConfig = await res.json();
    if (!localStorage.getItem(STORE_KEY)) {
      settings.llmBaseUrl = serverConfig.llm.base_url || settings.llmBaseUrl;
      settings.llmModel = serverConfig.llm.model || settings.llmModel;
      saveSettings();
    }
    if (!serverConfig.llm.has_key && !settings.llmKey) {
      el.caption.textContent = '第一次用：請撳右上角「設定」，貼上 NVIDIA NIM 嘅 API Key。';
    }
  } catch { /* 伺服器未起 */ }

  // 有啲瀏覽器要等 voices 載入
  if (window.speechSynthesis) speechSynthesis.getVoices();
}

boot();
