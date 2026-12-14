const { spawn } = require("child_process");

let ffmpegPath;
try {
  ffmpegPath = require("ffmpeg-static");
} catch (error) {
  ffmpegPath = "ffmpeg";
}

/*
|--------------------------------------------------------------------------
| Tunevora DJ Analysis (v1)
|--------------------------------------------------------------------------
|
| Finds the tempo (BPM) and the musical key of an uploaded master, so DJs
| can mix songs. Our own code, no extra libraries:
|
| 1. ffmpeg decodes the song to mono 11,025 Hz samples (first 6 minutes).
| 2. Tempo: "spectral flux" onset curve, then autocorrelation with the
|    beat and its multiples, searched from 70 to 180 BPM.
| 3. Key: a chromagram (energy of the 12 notes), compared with the
|    major and minor key profiles (bass notes count double).
|
| Results are a best guess. Artists can correct them in Studio
| (bpm_key_source = 'artist').
|
*/

const DJ_ANALYSIS_VERSION = "tunevora-dj-analysis-v1";

const SAMPLE_RATE = 11025;
const MAX_SECONDS = 360;
const MIN_SECONDS = 20;
const MIN_BPM = 70;
const MAX_BPM = 180;
const MIN_BPM_CONFIDENCE = 0.4;

const NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];

// Camelot wheel numbers, indexed by root note (C = 0).
const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

// Key profiles (C major / C minor), tuned for pop and electronic music
// (Sha'ath 2011, from Krumhansl-Kessler).
const MAJOR_PROFILE = [6.6, 2.0, 3.5, 2.3, 4.6, 4.0, 2.5, 5.2, 2.4, 3.7, 2.3, 3.4];
const MINOR_PROFILE = [6.5, 2.7, 3.5, 5.4, 2.6, 3.5, 2.5, 5.2, 4.0, 2.7, 4.3, 3.2];

function decodeMono(inputFile, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegPath,
      [
        "-v", "error",
        "-i", inputFile,
        "-t", String(MAX_SECONDS),
        "-vn",
        "-ac", "1",
        "-ar", String(SAMPLE_RATE),
        "-f", "f32le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    const chunks = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("DJ analysis timed out"));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`DJ analysis decode failed: ${stderr.trim()}`));
        return;
      }
      const buffer = Buffer.concat(chunks);
      const samples = new Float32Array(Math.floor(buffer.length / 4));
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = buffer.readFloatLE(i * 4);
      }
      resolve(samples);
    });
  });
}

/* In-place radix-2 FFT. re/im are Float64Arrays of length n (power of 2). */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wRe = Math.cos(angle);
    const wIm = Math.sin(angle);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < half; k += 1) {
        const a = i + k;
        const b = a + half;
        const tRe = re[b] * curRe - im[b] * curIm;
        const tIm = re[b] * curIm + im[b] * curRe;
        re[b] = re[a] - tRe;
        im[b] = im[a] - tIm;
        re[a] += tRe;
        im[a] += tIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function hann(size) {
  const w = new Float64Array(size);
  for (let i = 0; i < size; i += 1) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
  }
  return w;
}

/* Magnitude spectra, calling onFrame(mags) for each frame. */
function forEachSpectrum(samples, size, hop, onFrame) {
  const window = hann(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const mags = new Float64Array(size / 2);
  for (let start = 0; start + size <= samples.length; start += hop) {
    for (let i = 0; i < size; i += 1) {
      re[i] = samples[start + i] * window[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < size / 2; k += 1) {
      mags[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    }
    onFrame(mags);
  }
}

function estimateTempo(samples) {
  const size = 1024;
  const hop = 64;
  const fps = SAMPLE_RATE / hop;
  const bins = size / 2;
  // Only use up to ~5.5 kHz (all of it at this sample rate).
  let previous = null;
  const flux = [];

  forEachSpectrum(samples, size, hop, (mags) => {
    const logMags = new Float64Array(bins);
    for (let k = 0; k < bins; k += 1) {
      logMags[k] = Math.log1p(100 * mags[k]);
    }
    if (previous) {
      let sum = 0;
      for (let k = 1; k < bins; k += 1) {
        const diff = logMags[k] - previous[k];
        if (diff > 0) sum += diff;
      }
      flux.push(sum);
    }
    previous = logMags;
  });

  const n = flux.length;
  if (n < fps * MIN_SECONDS * 0.5) return null;

  // Remove the slow trend (local mean over ~0.5 s) and keep the peaks.
  const radius = Math.round(fps * 0.25);
  const onset = new Float64Array(n);
  let windowSum = 0;
  let left = 0;
  let right = -1;
  for (let i = 0; i < n; i += 1) {
    while (right < Math.min(n - 1, i + radius)) windowSum += flux[++right];
    while (left < i - radius) windowSum -= flux[left++];
    const mean = windowSum / (right - left + 1);
    onset[i] = Math.max(0, flux[i] - mean);
  }

  // Autocorrelation up to 4 beats of the slowest tempo.
  const maxLag = Math.ceil(((60 * fps) / MIN_BPM) * 4) + 2;
  const ac = new Float64Array(maxLag + 1);
  for (let lag = 0; lag <= maxLag && lag < n; lag += 1) {
    let sum = 0;
    for (let i = 0; i + lag < n; i += 1) sum += onset[i] * onset[i + lag];
    ac[lag] = sum / (n - lag);
  }
  if (ac[0] <= 0) return null;

  const acAt = (lag) => {
    const i = Math.floor(lag);
    if (i + 1 > maxLag) return 0;
    const f = lag - i;
    return ac[i] * (1 - f) + ac[i + 1] * f;
  };

  // Score each tempo with the beat and its multiples (2, 3, 4 beats).
  let best = null;
  const scores = [];
  for (let bpm = MIN_BPM; bpm <= MAX_BPM + 1e-9; bpm += 0.05) {
    const lag = (60 * fps) / bpm;
    // Gentle preference for tempos near 128 BPM breaks exact ties
    // between a tempo and its half or double.
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 128) / 1.0) ** 2);
    const score =
      prior *
      (acAt(lag) +
        0.5 * acAt(2 * lag) +
        0.25 * acAt(3 * lag) +
        0.25 * acAt(4 * lag));
    scores.push([bpm, score]);
    if (!best || score > best[1]) best = [bpm, score];
  }

  // If half or double the winner scores almost as well, prefer the one in
  // the usual DJ range of 85 to 175 BPM.
  let bpm = best[0];
  const scoreNear = (target) => {
    let found = 0;
    for (const [b, s] of scores) {
      if (Math.abs(b - target) < 0.5) found = Math.max(found, s);
    }
    return found;
  };
  if (bpm < 85 && bpm * 2 <= MAX_BPM && scoreNear(bpm * 2) > 0.8 * best[1]) bpm *= 2;
  if (bpm > 175 && bpm / 2 >= MIN_BPM && scoreNear(bpm / 2) > 0.8 * best[1]) bpm /= 2;

  // Fine tune: look 1 BPM either side, using up to 8 beats, which gives
  // a much sharper answer than the first search.
  const fineMaxLag = Math.min(n - 1, Math.ceil(((60 * fps) / (bpm - 1)) * 8) + 2);
  const fineAc = new Float64Array(fineMaxLag + 1);
  const fineFrom = Math.floor(((60 * fps) / (bpm + 1)) * 0.98);
  for (let lag = fineFrom; lag <= fineMaxLag; lag += 1) {
    let sum = 0;
    for (let i = 0; i + lag < n; i += 1) sum += onset[i] * onset[i + lag];
    fineAc[lag] = sum / (n - lag);
  }
  const fineAt = (lag) => {
    const i = Math.floor(lag);
    if (i < fineFrom || i + 1 > fineMaxLag) return 0;
    const f = lag - i;
    return fineAc[i] * (1 - f) + fineAc[i + 1] * f;
  };
  let fineBest = [bpm, -1];
  for (let b = bpm - 1; b <= bpm + 1 + 1e-9; b += 0.01) {
    const lag = (60 * fps) / b;
    let score = 0;
    for (let k = 1; k <= 8; k += 1) score += fineAt(k * lag);
    if (score > fineBest[1]) fineBest = [b, score];
  }
  bpm = fineBest[0];

  // Confidence: how much the winner stands out from the average score.
  const mean = scores.reduce((a, s) => a + s[1], 0) / scores.length;
  const confidence = mean > 0 ? Math.min(1, (best[1] / mean - 1) / 2) : 0;

  // No clear beat (ambient, spoken word, a test tone): leave BPM empty.
  if (confidence < MIN_BPM_CONFIDENCE) return null;

  let rounded = Math.round(bpm * 10) / 10;
  if (Math.abs(rounded - Math.round(rounded)) <= 0.1) rounded = Math.round(rounded);
  return { bpm: rounded, confidence: Math.round(confidence * 100) / 100 };
}

function pearson(a, b) {
  const n = a.length;
  const ma = a.reduce((s, v) => s + v, 0) / n;
  const mb = b.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i += 1) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

function estimateKey(samples) {
  const size = 8192;
  const hop = 4096;
  const minHz = 65;
  const maxHz = 2100;
  const binHz = SAMPLE_RATE / size;
  const binPitch = new Int8Array(size / 2).fill(-1);
  for (let k = 1; k < size / 2; k += 1) {
    const hz = k * binHz;
    if (hz < minHz || hz > maxHz) continue;
    const midi = Math.round(69 + 12 * Math.log2(hz / 440));
    binPitch[k] = ((midi % 12) + 12) % 12;
  }

  const chroma = new Float64Array(12);
  let frames = 0;
  forEachSpectrum(samples, size, hop, (mags) => {
    const frame = new Float64Array(12);
    let total = 0;
    for (let k = 1; k < size / 2; k += 1) {
      const pc = binPitch[k];
      if (pc >= 0) {
        // Bass notes (under ~260 Hz) usually carry the home note.
        const weight = k * binHz < 260 ? 2 : 1;
        frame[pc] += weight * mags[k];
        total += weight * mags[k];
      }
    }
    if (total > 1e-6) {
      for (let pc = 0; pc < 12; pc += 1) chroma[pc] += frame[pc] / total;
      frames += 1;
    }
  });
  if (frames < 5) return null;

  const results = [];
  for (let root = 0; root < 12; root += 1) {
    const rotated = Array.from({ length: 12 }, (_, i) => chroma[(i + root) % 12]);
    results.push({ root, mode: "major", score: pearson(rotated, MAJOR_PROFILE) });
    results.push({ root, mode: "minor", score: pearson(rotated, MINOR_PROFILE) });
  }
  results.sort((a, b) => b.score - a.score);
  const top = results[0];
  const second = results[1];

  return {
    musicalKey: `${NOTE_NAMES[top.root]} ${top.mode}`,
    camelotKey: `${(top.mode === "major" ? CAMELOT_MAJOR : CAMELOT_MINOR)[top.root]}${top.mode === "major" ? "B" : "A"}`,
    keyConfidence: Math.round(Math.max(0, Math.min(1, (top.score - second.score) * 5)) * 100) / 100,
  };
}

async function analyzeDj(inputFile, metadata = {}) {
  const duration = Number(metadata.duration) || 0;
  const timeoutMs = Math.max(60_000, Math.min(240_000, duration * 1000));
  const samples = await decodeMono(inputFile, timeoutMs);

  if (samples.length < SAMPLE_RATE * MIN_SECONDS) {
    return {
      analysisVersion: DJ_ANALYSIS_VERSION,
      bpm: null,
      musicalKey: null,
      camelotKey: null,
      reason: "too_short",
    };
  }

  const tempo = estimateTempo(samples);
  const key = estimateKey(samples);

  return {
    analysisVersion: DJ_ANALYSIS_VERSION,
    bpm: tempo ? tempo.bpm : null,
    bpmConfidence: tempo ? tempo.confidence : null,
    musicalKey: key ? key.musicalKey : null,
    camelotKey: key ? key.camelotKey : null,
    keyConfidence: key ? key.keyConfidence : null,
  };
}

module.exports = {
  DJ_ANALYSIS_VERSION,
  analyzeDj,
};
