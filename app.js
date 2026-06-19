'use strict';

/*
 * 逆再生ゲーム — クライアント側のみで動作する録音・逆再生ツール。
 * 音声は端末（ブラウザのメモリ）内でのみ処理し、送信・保存はしない。
 */

// ---- 共有の AudioContext（初回のユーザー操作時に生成） ----
let audioCtx = null;
function getAudioContext() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
  }
  // モバイル等で suspended の場合に備えて毎回 resume を試みる
  if (audioCtx.state === 'suspended') {
    audioCtx.resume();
  }
  return audioCtx;
}

// ---- アプリの状態 ----
const state = {
  originalBuffer: null, // ステップ1: 録音した元フレーズ
  reversedBuffer: null, // ステップ1: 元フレーズを逆再生したもの（出題用）
  mimicBuffer: null,    // ステップ2: 逆再生を真似して録音したもの
  currentSource: null,  // 再生中の AudioBufferSourceNode
};

// ---- 録音クラス（ステップ1/2で再利用） ----
class AudioRecorder {
  constructor() {
    this.mediaRecorder = null;
    this.chunks = [];
    this.stream = null;
  }

  get isRecording() {
    return this.mediaRecorder && this.mediaRecorder.state === 'recording';
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.chunks = [];
    this.mediaRecorder = new MediaRecorder(this.stream);
    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    this.mediaRecorder.start();
  }

  // 録音を停止し、録音内容の Blob を返す
  stop() {
    return new Promise((resolve, reject) => {
      if (!this.mediaRecorder) {
        reject(new Error('録音が開始されていません'));
        return;
      }
      this.mediaRecorder.onstop = () => {
        const type = this.mediaRecorder.mimeType || 'audio/webm';
        const blob = new Blob(this.chunks, { type });
        this._releaseStream();
        resolve(blob);
      };
      this.mediaRecorder.stop();
    });
  }

  _releaseStream() {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }
}

// ---- 音声処理ユーティリティ ----

// Blob を AudioBuffer にデコードする
async function decodeToBuffer(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const ctx = getAudioContext();
  // decodeAudioData は ArrayBuffer を内部で転送するためコピーは不要だが、
  // Safari 互換のため Promise 形式を使用する。
  return await ctx.decodeAudioData(arrayBuffer);
}

// AudioBuffer の全チャンネルを反転した新しい AudioBuffer を返す（中核機能）
function reverseAudioBuffer(buffer) {
  const ctx = getAudioContext();
  const reversed = ctx.createBuffer(
    buffer.numberOfChannels,
    buffer.length,
    buffer.sampleRate
  );
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const src = buffer.getChannelData(ch);
    const dst = reversed.getChannelData(ch);
    const n = src.length;
    for (let i = 0; i < n; i++) {
      dst[i] = src[n - 1 - i];
    }
  }
  return reversed;
}

// 再生中の音声を止める
function stopPlayback() {
  if (state.currentSource) {
    try {
      state.currentSource.onended = null;
      state.currentSource.stop();
    } catch (_) { /* 既に停止済み */ }
    state.currentSource = null;
  }
}

// AudioBuffer を再生する。loop=true でループ再生。
function playBuffer(buffer, { loop = false, onended = null } = {}) {
  stopPlayback();
  const ctx = getAudioContext();
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = loop;
  source.connect(ctx.destination);
  source.onended = () => {
    if (state.currentSource === source) state.currentSource = null;
    if (onended) onended();
  };
  source.start();
  state.currentSource = source;
  return source;
}

// ---- UI 配線 ----
const els = {
  status: document.getElementById('status'),
  recOriginalBtn: document.getElementById('recOriginalBtn'),
  playOriginalBtn: document.getElementById('playOriginalBtn'),
  reverseBtn: document.getElementById('reverseBtn'),
  playReversedBtn: document.getElementById('playReversedBtn'),
  loopReversed: document.getElementById('loopReversed'),
  stopReversedBtn: document.getElementById('stopReversedBtn'),
  recMimicBtn: document.getElementById('recMimicBtn'),
  playMimicBtn: document.getElementById('playMimicBtn'),
  revealBtn: document.getElementById('revealBtn'),
};

function setStatus(message, kind = '') {
  els.status.textContent = message;
  els.status.className = 'status' + (kind ? ' ' + kind : '');
}

const originalRecorder = new AudioRecorder();
const mimicRecorder = new AudioRecorder();

// 録音ボタンの共通ハンドラを作る
function wireRecordButton(button, recorder, label, onComplete) {
  button.addEventListener('click', async () => {
    if (recorder.isRecording) {
      // 停止
      button.classList.remove('is-recording');
      button.textContent = `● ${label}を録音`;
      setStatus('録音を処理しています…');
      try {
        const blob = await recorder.stop();
        const buffer = await decodeToBuffer(blob);
        await onComplete(buffer);
      } catch (err) {
        console.error(err);
        setStatus('録音の処理に失敗しました: ' + err.message, 'error');
      }
      return;
    }
    // 開始
    stopPlayback();
    try {
      await recorder.start();
      button.classList.add('is-recording');
      button.textContent = '■ 録音を停止';
      setStatus(`録音中… ${label}を話してください`, 'recording');
    } catch (err) {
      console.error(err);
      setStatus('マイクを利用できませんでした。ブラウザのマイク権限を確認してください。', 'error');
    }
  });
}

// ステップ1: 元フレーズの録音
wireRecordButton(els.recOriginalBtn, originalRecorder, '元フレーズ', (buffer) => {
  state.originalBuffer = buffer;
  // 逆再生・真似録音は作り直しになるのでリセット
  state.reversedBuffer = null;
  els.playOriginalBtn.disabled = false;
  els.reverseBtn.disabled = false;
  els.playReversedBtn.disabled = true;
  els.stopReversedBtn.disabled = true;
  els.recMimicBtn.disabled = true;
  setStatus('元フレーズを録音しました。「逆再生を生成」を押してください。', 'ok');
});

els.playOriginalBtn.addEventListener('click', () => {
  if (!state.originalBuffer) return;
  setStatus('元フレーズを再生中…');
  playBuffer(state.originalBuffer, {
    onended: () => setStatus('再生が終わりました。'),
  });
});

els.reverseBtn.addEventListener('click', () => {
  if (!state.originalBuffer) return;
  state.reversedBuffer = reverseAudioBuffer(state.originalBuffer);
  els.playReversedBtn.disabled = false;
  els.recMimicBtn.disabled = false;
  setStatus('逆再生を生成しました。出題者は「逆再生を聞く」で練習しましょう。', 'ok');
});

els.playReversedBtn.addEventListener('click', () => {
  if (!state.reversedBuffer) return;
  const loop = els.loopReversed.checked;
  setStatus(loop ? '逆再生をループ再生中…（停止で止まります）' : '逆再生を再生中…');
  els.stopReversedBtn.disabled = false;
  playBuffer(state.reversedBuffer, {
    loop,
    onended: () => {
      els.stopReversedBtn.disabled = true;
      setStatus('再生が終わりました。');
    },
  });
});

els.stopReversedBtn.addEventListener('click', () => {
  stopPlayback();
  els.stopReversedBtn.disabled = true;
  setStatus('停止しました。');
});

// ステップ2: 真似録音
wireRecordButton(els.recMimicBtn, mimicRecorder, '真似', (buffer) => {
  state.mimicBuffer = buffer;
  els.playMimicBtn.disabled = false;
  els.revealBtn.disabled = false;
  setStatus('真似録音を保存しました。「逆再生して答え合わせ」を押してください。', 'ok');
});

els.playMimicBtn.addEventListener('click', () => {
  if (!state.mimicBuffer) return;
  setStatus('真似録音をそのまま再生中…');
  playBuffer(state.mimicBuffer, {
    onended: () => setStatus('再生が終わりました。'),
  });
});

els.revealBtn.addEventListener('click', () => {
  if (!state.mimicBuffer) return;
  const revealed = reverseAudioBuffer(state.mimicBuffer);
  setStatus('🎉 真似録音を逆再生中… 元のフレーズに聞こえる？');
  playBuffer(revealed, {
    onended: () => setStatus('答え合わせの再生が終わりました。もう一度試せます。', 'ok'),
  });
});

// 機能サポートの確認
if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
  setStatus('このブラウザは録音に対応していません。最新の Chrome / Safari などをお試しください。', 'error');
  els.recOriginalBtn.disabled = true;
}
