// 共用的 AudioContext、音檔解碼與播放、重新取樣成 16 kHz。

import { SAMPLE_RATE } from "./scoring.js";

const RESUME_TIMEOUT_MS = 2000;
const FETCH_TIMEOUT_MS = 8000;
const STALL_CHECK_MS = 600;
// 連續幾次檢查時間都沒前進才算播不出來：藍牙耳機等輸出裝置啟動較慢，第一次檢查時可能還沒開始走
const STALL_CHECKS = 2;

let ctx = null;
let current = null;

/** iOS 除了 suspended 還有 interrupted（切 App、鎖屏、來電、別的 App 出聲），都要重新喚醒。 */
function wake() {
  if (ctx && ctx.state !== "running" && ctx.state !== "closed") ctx.resume().catch(() => {});
}

export function audioContext() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  wake();
  return ctx;
}

/**
 * 在使用者點擊的當下（任何 await 之前）呼叫：iOS 只在這時候允許喚醒音訊。
 * 回傳的 Promise 在音訊確定可以出聲時完成；等太久仍叫不醒就失敗。
 */
export function unlockAudio() {
  const c = audioContext();
  if (c.state === "running") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      c.removeEventListener("statechange", check);
      if (c.state === "running") resolve();
      else reject(new Error("聲音被系統暫停了，請再按一次"));
    };
    const check = () => c.state === "running" && finish();
    const timer = setTimeout(finish, RESUME_TIMEOUT_MS);
    c.addEventListener("statechange", check);
  });
}

// 回到頁面、或使用者碰了畫面任何地方，都順手把被暫停的音訊叫醒
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && wake());
for (const type of ["touchend", "click", "keydown"]) document.addEventListener(type, wake, { capture: true, passive: true });

/**
 * iOS 的 Web Audio 預設會被靜音模式關掉；不錄音時設成 playback 就不受影響。
 * 要用麥克風時交還給系統決定（auto）。
 */
export function setPlaybackOnly(on) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = on ? "playback" : "auto";
  } catch {
    // 不支援就維持預設
  }
}

/** ?debug 用：目前的音訊狀態。 */
export function audioDebugInfo() {
  const session = navigator.audioSession ? navigator.audioSession.type : "n/a";
  return `audio: ${ctx ? `${ctx.state} @${ctx.currentTime.toFixed(1)}s` : "未建立"} · session: ${session}`;
}

function decode(arrayBuffer) {
  // Safari 舊版只支援 callback 形式，失敗時傳進來的可能是 null，一律換成有訊息的 Error
  return new Promise((resolve, reject) =>
    audioContext().decodeAudioData(arrayBuffer, resolve, (e) => reject(e instanceof Error ? e : new Error("音檔無法解碼"))),
  );
}

/** AudioBuffer -> 16 kHz 單聲道 Float32Array */
export async function toAnalysisRate(buffer) {
  const length = Math.max(1, Math.ceil(buffer.duration * SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, length, SAMPLE_RATE);
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

export function bufferFromSamples(samples, sampleRate) {
  const buffer = audioContext().createBuffer(1, samples.length, sampleRate);
  buffer.getChannelData(0).set(samples);
  return buffer;
}

/** 下載音檔；連線卡住時不無限等下去。 */
async function download(url) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: abort.signal });
    if (!r.ok) throw new Error(`無法下載音檔（${r.status}）`);
    return await r.arrayBuffer();
  } catch (e) {
    if (e.name === "AbortError") throw new Error("下載音檔逾時，請檢查網路後再按一次");
    if (e instanceof TypeError) throw new Error("下載音檔失敗，請檢查網路後再按一次");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const cache = new Map();

/** 下載並解碼音檔，同一個網址只處理一次；失敗的不留著，下次重新下載。 */
export function loadAudio(url) {
  if (!cache.has(url)) {
    const p = download(url).then(decode);
    p.catch(() => cache.delete(url));
    cache.set(url, p);
  }
  return cache.get(url);
}

/**
 * 播放 AudioBuffer，回傳播放結束時完成的 Promise；會先停止正在播放的聲音。
 * 音訊沒在走（播不出聲音）時會失敗，不會一直等下去。
 */
export function play(buffer) {
  stop();
  const c = audioContext();
  const src = c.createBufferSource();
  src.buffer = buffer;
  src.connect(c.destination);
  return new Promise((resolve, reject) => {
    const startedAt = c.currentTime;
    let checks = 0;
    const check = () => {
      if (current !== src) return resolve(); // 已被停止或換成別的聲音
      if (c.currentTime > startedAt) return;
      if (++checks < STALL_CHECKS) {
        watchdog = setTimeout(check, STALL_CHECK_MS);
        return;
      }
      // 時間一直沒有前進：音訊其實沒在跑。狀態若還顯示 running（iOS 從背景回來偶爾如此），
      // 先停掉，下次點擊才會真的重新喚醒。
      stop();
      if (c.state === "running") c.suspend().catch(() => {});
      reject(new Error("聲音沒有播出來，請再按一次"));
    };
    let watchdog = setTimeout(check, STALL_CHECK_MS);
    src.onended = () => {
      clearTimeout(watchdog);
      if (current === src) current = null;
      resolve();
    };
    current = src;
    src.start();
  });
}

export function stop() {
  if (current) {
    const src = current;
    current = null;
    try {
      src.stop();
    } catch {
      // 已經停止
    }
  }
}
