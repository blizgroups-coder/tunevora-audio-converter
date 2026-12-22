/*
|--------------------------------------------------------------------------
| Moving cover (short silent loop shown behind a song in the player)
|--------------------------------------------------------------------------
|
| POST /motion-cover   (Authorization: Bearer <Supabase login token>)
| multipart: video=<file>, kind=song|album, item_id=<uuid>
|
| Takes a 3 to 8 second MP4, MOV or WebM (up to 100 MB). The sound is removed,
| the picture is cropped to 9:16 and made 720x1280 H.264 (30 fps at most), and a
| poster picture (first frame, JPG) is made too. Both go to R2 under
| motion-covers/<item_id>/. Then the database function save_motion_cover is
| called with the artist's own login: it checks they may edit that song or
| album, saves the row and sends it to admin review (status pending).
| Always needs a valid login, whatever AUTH_MODE says (new route).
|
| Returns { success, motion_cover: { id, status, video_url, poster_url } }.
*/

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const axios = require("axios");
const multer = require("multer");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");
const ffprobeStatic = require("ffprobe-static");
const { uploadToR2 } = require("./r2Service");

ffmpeg.setFfmpegPath(ffmpegPath);
ffmpeg.setFfprobePath(ffprobeStatic.path);

const SUPABASE_URL = (
  process.env.SUPABASE_URL || "https://aathuskflwrdfjakjbxc.supabase.co"
).replace(/\/+$/, "");

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm"]);
const MIN_SECONDS = 3;
const MAX_SECONDS = 8.5; // a little room over 8 s for phone clips
const MIN_SIDE = 480;
const OUT_W = 720;
const OUT_H = 1280;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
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
  return {
    apikey: (process.env.SUPABASE_ANON_KEY || "").trim(),
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

async function callerId(token) {
  const response = await axios.get(`${SUPABASE_URL}/auth/v1/user`, {
    headers: asCaller(token), timeout: 8000, validateStatus: () => true,
  });
  return response.status === 200 && response.data && response.data.id ? response.data.id : null;
}

async function rpc(token, name, body) {
  return axios.post(`${SUPABASE_URL}/rest/v1/rpc/${name}`, body, {
    headers: asCaller(token), timeout: 10000, validateStatus: () => true,
  });
}

/** Login check before the upload is read, so strangers can't send big files. */
async function needLogin(req, res, next) {
  const token = bearer(req);
  if (!token) return res.status(401).json({ success: false, error: "Please sign in." });
  try {
    const id = await callerId(token);
    if (!id) return res.status(401).json({ success: false, error: "Please sign in again." });
    req.motionCaller = { id, token };
    return next();
  } catch (_) {
    return res.status(401).json({ success: false, error: "Please sign in again." });
  }
}

function probeVideo(file) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(file, (error, data) => {
      if (error) return reject(httpError(422, "This file could not be read as a video."));
      const video = (data.streams || []).find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
      if (!video) return reject(httpError(422, "This file has no video in it."));
      let width = Number(video.width) || 0;
      let height = Number(video.height) || 0;
      // Phone videos are often stored sideways with a rotation flag.
      const rotate = Math.abs(Number((video.tags && video.tags.rotate) || (video.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation || 0)) % 180;
      if (rotate === 90) [width, height] = [height, width];
      const duration = Number(video.duration) || Number(data.format && data.format.duration) || 0;
      resolve({ width, height, duration });
    });
  });
}

/** 9:16 crop from the middle, 720x1280, no sound, small and quick to start. */
function toLoopMp4(input, output) {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .noAudio()
      .videoCodec("libx264")
      .videoFilters([
        `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase`,
        `crop=${OUT_W}:${OUT_H}`,
        "fps=fps='min(30,source_fps)'",
        "format=yuv420p",
      ])
      .outputOptions([
        "-t", String(MAX_SECONDS),
        "-preset", "veryfast",
        "-crf", "24",
        "-maxrate", "2500k",
        "-bufsize", "5000k",
        "-profile:v", "high",
        "-movflags", "+faststart",
        "-map_metadata", "-1",
        "-sn", "-dn",
      ])
      .format("mp4")
      .on("end", () => resolve(output))
      .on("error", (error) => {
        console.error("❌ MOTION COVER CONVERSION ERROR:", error.message);
        reject(httpError(422, "This video could not be converted."));
      })
      .save(output);
  });
}

function toPoster(input, output) {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .outputOptions(["-frames:v", "1", "-q:v", "3"])
      .on("end", () => resolve(output))
      .on("error", () => reject(httpError(422, "This video could not be converted.")))
      .save(output);
  });
}

function removeFile(file) {
  try { if (file && fs.existsSync(file)) fs.unlinkSync(file); } catch (_) { /* ignore */ }
}

async function handleMotionCover(req, res) {
  const file = req.file;
  let output = null;
  let poster = null;
  try {
    if (!file) throw httpError(400, "Choose a video file.");
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (!VIDEO_EXTENSIONS.has(ext)) throw httpError(415, "Use an MP4, MOV or WebM video.");
    const kind = String((req.body && req.body.kind) || "").trim();
    if (kind !== "song" && kind !== "album") throw httpError(400, "Invalid release type.");
    const itemId = String((req.body && req.body.item_id) || "").trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(itemId)) throw httpError(400, "Invalid release.");

    const { token } = req.motionCaller;
    const allowed = await rpc(token, "motion_cover_can_upload", { p_kind: kind, p_item: itemId });
    if (allowed.status !== 200 || allowed.data !== true) throw httpError(403, "You can't add a moving cover to this release.");

    const source = await probeVideo(file.path);
    if (source.duration < MIN_SECONDS - 0.05) throw httpError(422, "The video is too short. Use 3 to 8 seconds.");
    if (source.duration > MAX_SECONDS) throw httpError(422, "The video is too long. Use 3 to 8 seconds.");
    if (Math.min(source.width, source.height) < MIN_SIDE) throw httpError(422, "The video is too small. Use at least 720×1280.");

    if (runningJobs >= MAX_JOBS) throw httpError(429, "Studio is busy converting other files. Try again in a minute.");
    runningJobs += 1;
    try {
      output = `${file.path}_loop.mp4`;
      poster = `${file.path}_poster.jpg`;
      await toLoopMp4(file.path, output);
      await toPoster(output, poster);
    } finally {
      runningJobs -= 1;
    }

    const result = await probeVideo(output);
    const size = fs.statSync(output).size;
    const stem = `${Date.now()}_${crypto.randomBytes(6).toString("hex")}`;
    const folder = `motion-covers/${itemId}`;
    const videoUrl = await uploadToR2(output, `${stem}.mp4`, folder, "video/mp4");
    const posterUrl = await uploadToR2(poster, `${stem}.jpg`, folder, "image/jpeg");

    const saved = await rpc(token, "save_motion_cover", {
      p_kind: kind,
      p_item: itemId,
      p_video_url: videoUrl,
      p_poster_url: posterUrl,
      p_duration_ms: Math.round(Math.min(result.duration, MAX_SECONDS) * 1000),
      p_width: result.width,
      p_height: result.height,
      p_bytes: size,
    });
    if (saved.status !== 200 || !saved.data) {
      console.error("❌ MOTION COVER SAVE ERROR:", saved.status, saved.data);
      throw httpError(saved.status === 403 ? 403 : 500, saved.status === 403 ? "You can't add a moving cover to this release." : "Could not save the moving cover");
    }

    console.log("🎞️ MOTION COVER READY", { kind, itemId, size, duration: result.duration });
    return res.status(200).json({ success: true, motion_cover: saved.data });
  } catch (error) {
    if (!error.status) console.error("❌ MOTION COVER ERROR:", error.message);
    return res.status(error.status || 500).json({
      success: false,
      error: error.status ? error.message : "Could not save the moving cover",
    });
  } finally {
    if (file) removeFile(file.path);
    removeFile(output);
    removeFile(poster);
  }
}

function registerMotionCoverRoutes(app, uploadsDirectory) {
  const videoUpload = multer({ dest: uploadsDirectory, limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 } });
  app.post("/motion-cover", needLogin, videoUpload.single("video"), handleMotionCover);
}

module.exports = { registerMotionCoverRoutes, handleMotionCover, toLoopMp4, probeVideo };
