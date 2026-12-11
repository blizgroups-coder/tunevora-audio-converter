const { spawn } = require("child_process");
const ffmpegPath = require("ffmpeg-static");

/*
|--------------------------------------------------------------------------
| Tunevora Master Analysis (v1)
|--------------------------------------------------------------------------
|
| One extra ffmpeg pass over the uploaded master that measures:
|
| 1. Effective bit depth  - catches 16-bit audio padded into a 24-bit file.
| 2. Ultrasonic energy    - catches "hi-res" files that were upsampled from
|                           44.1 / 48 kHz (nothing above ~24 kHz), and WAV/FLAC
|                           files that were made from an MP3/AAC (nothing
|                           above ~20 kHz).
| 3. Loudness (EBU R128)  - integrated LUFS, true peak and loudness range, plus
|                           the gain the player should use to play every song
|                           at the same loudness.
|
| Results are used to decide which quality versions are genuine and are
| returned to Studio, so artists see an honest quality report.
|
*/

const ANALYSIS_VERSION = "tunevora-master-analysis-v1";

// Loudness the player normalises to (same as Spotify "Normal").
const TARGET_LUFS = -14;

// Never let normalisation push the true peak above this.
const MAX_TRUE_PEAK_DB = -1;

// Band energy relative to the whole signal, below which the band is
// considered empty. Real recordings measured -15 to -25 dB, upsampled and
// MP3-made files measured -75 to -85 dB.
const EMPTY_BAND_DB = -65;

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Master analysis timed out"));
    }, timeoutMs);

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 2_000_000) {
        stderr = stderr.slice(-200_000);
      }
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(
          new Error(
            `Master analysis failed (ffmpeg exit ${code}): ${stderr.slice(-400)}`
          )
        );
        return;
      }
      resolve(stderr);
    });
  });
}

function lastNumber(text, regex) {
  let match;
  let value = null;
  const re = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`);
  while ((match = re.exec(text)) !== null) {
    const n = Number.parseFloat(match[1]);
    if (Number.isFinite(n)) value = n;
  }
  return value;
}

function round(value, digits = 1) {
  if (value === null || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/**
 * Analyse a master file.
 *
 * @param {string} inputFile
 * @param {{ masterSampleRate: number, masterBitDepth: number, duration?: number }} metadata
 */
async function analyzeMaster(inputFile, metadata = {}) {
  const sampleRate = Number(metadata.masterSampleRate) || 0;

  if (sampleRate <= 0) {
    throw new Error("Master analysis needs the sample rate");
  }

  // Hi-res masters: look above 25 kHz (an upsampled 44.1/48 kHz file has
  // nothing there). CD-rate masters: look above 20.8 kHz (MP3/AAC encoders
  // cut everything above ~16-20.5 kHz).
  const highPassHz = sampleRate > 48000 ? 25000 : 20800;
  const canCheckBand = sampleRate / 2 > highPassHz + 500;

  const filters = [
    "[0:a]asplit=3[full][loud][band]",
    "[full]astats@full=measure_perchannel=none:measure_overall=Bit_depth+RMS_level[fullout]",
    "[loud]ebur128=peak=true:framelog=quiet[loudout]",
  ];

  if (canCheckBand) {
    filters.push(
      `sinc=r=${sampleRate}:hp=${highPassHz}:att=140[ir]`,
      "[band]aformat=channel_layouts=mono,aformat=sample_fmts=fltp[bandmono]",
      "[bandmono][ir]afir,astats@hf=measure_perchannel=none:measure_overall=RMS_level[bandout]"
    );
  } else {
    filters.push("[band]anullsink");
  }

  const args = [
    "-hide_banner",
    "-nostats",
    "-i",
    inputFile,
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[fullout]",
    "-f",
    "null",
    "-",
    "-map",
    "[loudout]",
    "-f",
    "null",
    "-",
  ];

  if (canCheckBand) {
    args.push("-map", "[bandout]", "-f", "null", "-");
  }

  // Allow ~1.5x realtime for very long files, at least 3 minutes.
  const durationSeconds = Number(metadata.duration) || 600;
  const timeoutMs = Math.max(180_000, durationSeconds * 1500);

  const log = await runFfmpeg(args, timeoutMs);

  const fullLines = log
    .split("\n")
    .filter((line) => line.includes("astats@full"))
    .join("\n");
  const bandLines = log
    .split("\n")
    .filter((line) => line.includes("astats@hf"))
    .join("\n");

  // "Bit depth: 19/24/24/24" -> the second number is the highest bit
  // actually used by any sample.
  const bitDepthMatch = fullLines.match(/Bit depth:\s*(\d+)\/(\d+)/);
  const effectiveBitDepth = bitDepthMatch
    ? Number.parseInt(bitDepthMatch[2], 10)
    : null;

  const fullRmsDb = lastNumber(fullLines, /RMS level dB:\s*(-?[\d.]+|-inf)/);
  const bandRmsDb = canCheckBand
    ? lastNumber(bandLines, /RMS level dB:\s*(-?[\d.]+)/)
    : null;

  // ebur128 summary block.
  const summary = log.slice(log.lastIndexOf("Summary:"));
  const integratedLufs = lastNumber(summary, /\bI:\s*(-?[\d.]+)\s*LUFS/);
  const loudnessRange = lastNumber(summary, /\bLRA:\s*(-?[\d.]+)\s*LU/);
  const truePeakDb = lastNumber(summary, /\bPeak:\s*(-?[\d.]+)\s*dBFS/);

  const bandRelativeDb =
    bandRmsDb !== null && fullRmsDb !== null
      ? bandRmsDb - fullRmsDb
      : null;

  const bandEmpty =
    bandRelativeDb !== null && bandRelativeDb < EMPTY_BAND_DB;

  // Normalisation gain, limited so the true peak stays under -1 dBTP.
  let replayGainDb = null;
  if (integratedLufs !== null && integratedLufs > -70) {
    replayGainDb = TARGET_LUFS - integratedLufs;
    if (truePeakDb !== null) {
      replayGainDb = Math.min(replayGainDb, MAX_TRUE_PEAK_DB - truePeakDb);
    }
  }

  const declaredBitDepth = Number(metadata.masterBitDepth) || 0;
  const paddedBits =
    effectiveBitDepth !== null &&
    declaredBitDepth >= 24 &&
    effectiveBitDepth <= 16;

  return {
    analysisVersion: ANALYSIS_VERSION,
    effectiveBitDepth,
    paddedBits,
    bandCheckHz: canCheckBand ? highPassHz : null,
    bandRelativeDb: round(bandRelativeDb),
    upsampled: sampleRate > 48000 && bandEmpty,
    possibleLossyOrigin: sampleRate <= 48000 && bandEmpty,
    integratedLufs: round(integratedLufs),
    loudnessRange: round(loudnessRange),
    truePeakDb: round(truePeakDb),
    targetLufs: TARGET_LUFS,
    replayGainDb: round(replayGainDb, 2),
  };
}

module.exports = {
  ANALYSIS_VERSION,
  TARGET_LUFS,
  analyzeMaster,
};
