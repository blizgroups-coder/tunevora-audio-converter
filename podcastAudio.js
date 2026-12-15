/*
|--------------------------------------------------------------------------
| Podcast episode audio (spoken word)
|--------------------------------------------------------------------------
|
| POST /podcast/episode-audio   (Authorization: Bearer <Supabase login token>)
| multipart: audio=<file>, show_id=<uuid>
|
| Songs must be real masters (MASTER_POLICY). Podcast episodes are speech,
| so here MP3, M4A, WAV, FLAC, OGG and video files (MP4, MOV, WebM; the sound
| is taken out) are all fine. Every file is turned into one AAC 128 kbps M4A,
| levelled to -16 LUFS (the usual podcast loudness), and saved in R2 under
| podcasts/<show_id>/. The caller must own the show. Always needs a valid
| login, whatever AUTH_MODE says (new route, no old app uses it).
|
| Returns { audio_url, mime_type, file_size, duration_sec }. Studio then
| saves the podcast_episodes row itself (RLS: show owner only).
|
| POST /audiobook/chapter-audio  multipart: audio=<file>, book_id=<uuid>
| Same sound treatment for audiobook chapters, saved in audiobooks/<book_id>/.
| The caller must have uploaded the book, and the book must not be live.
*/

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const axios = require("axios");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");
const ffprobeStatic = require("ffprobe-static");
const { uploadToR2 } = require("./r2Service");

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobeStatic.path);

const SUPABASE_URL = (
  process.env.SUPABASE_URL || "https://aathuskflwrdfjakjbxc.supabase.co"
).replace(/\/+$/, "");

const EPISODE_EXTENSIONS = new Set([
  ".mp3", ".m4a", ".aac", ".wav", ".wave", ".flac", ".aif", ".aiff",
  ".ogg", ".opus", ".mp4", ".mov", ".webm",
]);
const MAX_EPISODE_SECONDS = 6 * 60 * 60;
const MAX_JOBS = 2;
let runningJobs = 0;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function bearer(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function asCaller(token) {
  return { apikey: (process.env.SUPABASE_ANON_KEY || "").trim(), Authorization: `Bearer ${token}` };
}

async function callerId(token) {
  const response = await axios.get(`${SUPABASE_URL}/auth/v1/user`, {
    headers: asCaller(token), timeout: 8000, validateStatus: () => true,
  });
  return response.status === 200 && response.data && response.data.id ? response.data.id : null;
}

async function showOwner(token, showId) {
  const response = await axios.get(`${SUPABASE_URL}/rest/v1/podcast_shows`, {
    params: { id: `eq.${showId}`, select: "owner_id" },
    headers: asCaller(token), timeout: 8000, validateStatus: () => true,
  });
  if (response.status !== 200 || !Array.isArray(response.data)) return null;
  return response.data[0] ? response.data[0].owner_id : null;
}

/** Audiobook chapters can only change while the book is not live (same rule as the database). */
async function bookOwnerIfEditable(token, bookId) {
  const response = await axios.get(`${SUPABASE_URL}/rest/v1/audiobooks`, {
    params: { id: `eq.${bookId}`, select: "uploader_id,approval_status" },
    headers: asCaller(token), timeout: 8000, validateStatus: () => true,
  });
  if (response.status !== 200 || !Array.isArray(response.data) || !response.data[0]) return { owner: null };
  return { owner: response.data[0].uploader_id, live: response.data[0].approval_status === "approved" };
}

function probe(file) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(file, (error, data) => {
      if (error) return reject(httpError(422, "This file could not be read as audio."));
      const audio = (data.streams || []).find((s) => s.codec_type === "audio");
      if (!audio) return reject(httpError(422, "This file has no sound in it."));
      resolve({ duration: Number(data.format && data.format.duration) || 0 });
    });
  });
}

function toEpisodeAac(input, output) {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .noVideo()
      .audioCodec("aac")
      .audioBitrate("128k")
      .audioChannels(2)
      .audioFrequency(44100)
      .audioFilters("loudnorm=I=-16:TP=-1.5:LRA=11")
      .outputOptions(["-movflags", "+faststart", "-map_metadata", "-1"])
      .format("mp4")
      .on("end", () => resolve(output))
      .on("error", (error) => {
        console.error("❌ EPISODE CONVERSION ERROR:", error.message);
        reject(httpError(422, "This audio could not be converted."));
      })
      .save(output);
  });
}

function removeFile(file) {
  try { if (file && fs.existsSync(file)) fs.unlinkSync(file); } catch (_) { /* ignore */ }
}

/** Login check before the upload is read, so strangers can't send big files. */
async function needLogin(req, res, next) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ success: false, error: "Please sign in." });
  try {
    const id = await callerId(token);
    if (!id) return res.status(401).json({ success: false, error: "Please sign in again." });
    req.podcastCaller = { id, token };
    return next();
  } catch (_) {
    return res.status(401).json({ success: false, error: "Please sign in again." });
  }
}

/**
 * One handler for podcast episodes and audiobook chapters.
 * kind "episode": form field show_id, caller must own the show, saved in podcasts/<show_id>/.
 * kind "chapter": form field book_id, caller must own the book and it must not be live,
 *                 saved in audiobooks/<book_id>/.
 */
function makeHandler(kind) {
  const idField = kind === "chapter" ? "book_id" : "show_id";
  return async function handleSpokenAudio(req, res) {
    const file = req.file;
    let output = null;
    try {
      if (!file) throw httpError(400, "Choose an audio or video file.");
      const ext = path.extname(file.originalname || "").toLowerCase();
      if (!EPISODE_EXTENSIONS.has(ext)) {
        throw httpError(415, "Use MP3, M4A, WAV, FLAC, OGG, or a video (MP4, MOV, WebM).");
      }
      const targetId = String((req.body && req.body[idField]) || "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(targetId)) throw httpError(400, kind === "chapter" ? "Invalid book." : "Invalid show.");

      if (kind === "chapter") {
        const book = await bookOwnerIfEditable(req.podcastCaller.token, targetId);
        if (!book.owner || book.owner !== req.podcastCaller.id) throw httpError(403, "You can't add chapters to this book.");
        if (book.live) throw httpError(409, "This book is live. Edit the book first to send it back to review, then change chapters.");
      } else {
        const owner = await showOwner(req.podcastCaller.token, targetId);
        if (!owner || owner !== req.podcastCaller.id) throw httpError(403, "You can't add episodes to this show.");
      }

      const source = await probe(file.path);
      if (source.duration > MAX_EPISODE_SECONDS) throw httpError(422, "Each file can be up to 6 hours long.");

      if (runningJobs >= MAX_JOBS) throw httpError(429, "Studio is busy converting other files. Try again in a minute.");
      runningJobs += 1;
      try {
        output = `${file.path}_spoken.m4a`;
        await toEpisodeAac(file.path, output);
      } finally {
        runningJobs -= 1;
      }

      const result = await probe(output);
      const size = fs.statSync(output).size;
      const name = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}.m4a`;
      const folder = kind === "chapter" ? `audiobooks/${targetId}` : `podcasts/${targetId}`;
      const audioUrl = await uploadToR2(output, name, folder, "audio/mp4");

      console.log(kind === "chapter" ? "📚 CHAPTER AUDIO READY" : "🎙️ EPISODE AUDIO READY", { targetId, size, duration: result.duration });
      return res.status(200).json({
        success: true,
        audio_url: audioUrl,
        mime_type: "audio/mp4",
        file_size: size,
        duration_sec: Math.max(1, Math.round(result.duration)),
      });
    } catch (error) {
      if (!error.status) console.error(`❌ ${kind.toUpperCase()} AUDIO ERROR:`, error.message);
      return res.status(error.status || 500).json({
        success: false,
        error: error.status ? error.message : "Could not save the audio",
      });
    } finally {
      if (file) removeFile(file.path);
      removeFile(output);
    }
  };
}

const handleEpisodeAudio = makeHandler("episode");
const handleChapterAudio = makeHandler("chapter");

function registerPodcastRoutes(app, upload) {
  app.post("/podcast/episode-audio", needLogin, upload.single("audio"), handleEpisodeAudio);
  app.post("/audiobook/chapter-audio", needLogin, upload.single("audio"), handleChapterAudio);
}

module.exports = { registerPodcastRoutes, handleEpisodeAudio, handleChapterAudio, toEpisodeAac, probe, EPISODE_EXTENSIONS };
