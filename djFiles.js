const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const axios = require("axios");
const { S3Client, PutObjectCommand, GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

let ffmpegPath;
try {
  ffmpegPath = require("ffmpeg-static");
} catch (error) {
  ffmpegPath = "ffmpeg";
}

/*
|--------------------------------------------------------------------------
| Tunevora DJ files (v1)
|--------------------------------------------------------------------------
|
| Makes the files DJs buy, from the best lossless version of a song:
|
|   WAV   24-bit, 44.1 or 48 kHz   (RIFF INFO tags)
|   AIFF  24-bit, 44.1 or 48 kHz   (ID3 tags + cover; best for Pioneer gear)
|   MP3   320 kbps CBR, 44.1 kHz   (ID3 tags + cover)
|
| 44.1 / 48 kHz 24-bit plays on every CDJ, XDJ, Denon and Numark player.
| Tags inside each file: title, artist, album, year, genre, BPM, key, ISRC.
|
| Files go to a PRIVATE R2 bucket (R2_DJ_BUCKET_NAME, no public access).
| Buyers get them only through short signed links from the backend.
|
| Railway variables needed:
|   R2_DJ_BUCKET_NAME          private bucket for DJ files
|   (no service role key: every database call uses the caller's own login)
|   SUPABASE_ANON_KEY          already set, used to check who is asking
|
*/

const DJ_FILES_VERSION = "tunevora-dj-files-v1";

const SUPABASE_URL = (
  process.env.SUPABASE_URL || "https://aathuskflwrdfjakjbxc.supabase.co"
).replace(/\/+$/, "");

// Best source first. Only lossless sources are used.
const SOURCE_COLUMNS = [
  "hires192_audio_url",
  "hires96_audio_url",
  "hires48_audio_url",
  "lossless_audio_url",
];

function run(args, timeoutMs = 300_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("DJ file encoding timed out"));
    }, timeoutMs);
    child.stderr.on("data", (c) => {
      stderr = (stderr + c.toString()).slice(-4000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed: ${stderr.trim().split("\n").slice(-3).join(" ")}`));
    });
  });
}

/* 88.2 / 176.4 kHz go to 44.1; 96 / 192 go to 48; others stay (max 48). */
function djSampleRate(sourceRate) {
  const r = Number(sourceRate) || 44100;
  if (r <= 48000) return r === 48000 ? 48000 : 44100;
  return r % 44100 === 0 ? 44100 : 48000;
}

/* Safe file name: "Artist - Title". */
function niceName(tags) {
  const raw = `${tags.artist || "Unknown"} - ${tags.title || "Untitled"}`;
  return raw.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
}

function metadataArgs(tags) {
  const pairs = {
    title: tags.title,
    artist: tags.artist,
    album_artist: tags.artist,
    album: tags.album || tags.title,
    date: tags.year ? String(tags.year) : undefined,
    genre: tags.genre,
    TBPM: tags.bpm != null ? String(Math.round(Number(tags.bpm))) : undefined,
    TKEY: tags.key || undefined,
    TSRC: tags.isrc || undefined,
    publisher: "Tunevora",
    comment: tags.comment || "Tunevora DJ download",
  };
  const args = [];
  for (const [k, v] of Object.entries(pairs)) {
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      args.push("-metadata", `${k}=${String(v).trim()}`);
    }
  }
  return args;
}

/* Key in the short form DJ apps read from TKEY: "Am", "F#", "Ebm". */
function shortKey(musicalKey) {
  const m = String(musicalKey || "").match(/^([A-G][#b]?)\s+(major|minor)$/i);
  if (!m) return null;
  return `${m[1]}${m[2].toLowerCase() === "minor" ? "m" : ""}`;
}

/**
 * Make the three DJ files on disk. Returns { wav, aiff, mp3 } paths.
 * coverPath is optional (JPG/PNG). Pure local work: easy to test.
 */
async function makeDjFiles({ sourcePath, sourceRate, coverPath, tags, outDir }) {
  fs.mkdirSync(outDir, { recursive: true });
  const base = niceName(tags);
  const rate = String(djSampleRate(sourceRate));
  const meta = metadataArgs({ ...tags, key: shortKey(tags.key) || tags.key });
  const hasCover = coverPath && fs.existsSync(coverPath);
  const out = {
    wav: path.join(outDir, `${base}.wav`),
    aiff: path.join(outDir, `${base}.aiff`),
    mp3: path.join(outDir, `${base}.mp3`),
  };
  const resample = ["-af", "aresample=resampler=soxr:precision=28"];

  // WAV: audio only (RIFF INFO tags; covers are not standard in WAV).
  await run([
    "-v", "error", "-y", "-i", sourcePath,
    "-map", "0:a:0", "-map_metadata", "-1", ...meta,
    ...resample, "-ar", rate, "-c:a", "pcm_s24le", out.wav,
  ]);

  // AIFF with ID3 tags and cover.
  await run([
    "-v", "error", "-y", "-i", sourcePath,
    ...(hasCover ? ["-i", coverPath] : []),
    "-map", "0:a:0", ...(hasCover ? ["-map", "1:v:0", "-c:v", "copy", "-disposition:v", "attached_pic"] : []),
    "-map_metadata", "-1", ...meta,
    ...resample, "-ar", rate, "-c:a", "pcm_s24be",
    "-write_id3v2", "1", "-id3v2_version", "3", out.aiff,
  ]);

  // MP3 320 CBR with ID3v2.3 tags and cover.
  await run([
    "-v", "error", "-y", "-i", sourcePath,
    ...(hasCover ? ["-i", coverPath] : []),
    "-map", "0:a:0", ...(hasCover ? ["-map", "1:v:0", "-c:v", "copy", "-disposition:v", "attached_pic"] : []),
    "-map_metadata", "-1", ...meta,
    ...resample, "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "320k",
    "-id3v2_version", "3", out.mp3,
  ]);

  return out;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(filePath)
      .on("data", (d) => hash.update(d))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

let privateS3 = null;
function privateBucket() {
  const bucket = (process.env.R2_DJ_BUCKET_NAME || "").trim();
  if (!bucket) throw new Error("R2_DJ_BUCKET_NAME is not set (private bucket for DJ files)");
  if (bucket === (process.env.R2_BUCKET_NAME || "").trim()) {
    throw new Error("R2_DJ_BUCKET_NAME must be a different, private bucket");
  }
  if (!privateS3) {
    privateS3 = new S3Client({
      region: "auto",
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return { s3: privateS3, bucket };
}

const CONTENT_TYPES = { wav: "audio/wav", aiff: "audio/aiff", mp3: "audio/mpeg" };

async function uploadPrivate(filePath, key, format) {
  const { s3, bucket } = privateBucket();
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: fs.createReadStream(filePath),
    ContentLength: fs.statSync(filePath).size,
    ContentType: CONTENT_TYPES[format],
  }));
}

function anonKey() {
  const key = (process.env.SUPABASE_ANON_KEY || "").trim();
  if (!key) throw new Error("SUPABASE_ANON_KEY is not set");
  return key;
}

/* Headers for a database call made with the caller's own login. */
function asCaller(token) {
  return { apikey: anonKey(), Authorization: `Bearer ${token}` };
}

/* Ask the database, with the caller's own login, if they may manage this song. */
async function callerCanManage(token, songId) {
  const anon = (process.env.SUPABASE_ANON_KEY || "").trim();
  const response = await axios.post(
    `${SUPABASE_URL}/rest/v1/rpc/dj_can_manage`,
    { p_song_id: songId },
    {
      headers: { apikey: anon, Authorization: `Bearer ${token}` },
      timeout: 8000,
      validateStatus: () => true,
    }
  );
  return response.status === 200 && response.data === true;
}

async function loadSong(songId, token) {
  const cols = [
    "id", "title", "artist", "album_id", "release_year", "genre", "cover_url",
    "bpm", "musical_key", "isrc", "dj_allowed", "approval_status", "withdrawn",
    "master_sample_rate", ...SOURCE_COLUMNS,
  ].join(",");
  const response = await axios.get(`${SUPABASE_URL}/rest/v1/songs`, {
    params: { id: `eq.${songId}`, select: cols },
    headers: asCaller(token),
    timeout: 8000,
  });
  return Array.isArray(response.data) ? response.data[0] || null : null;
}

async function download(url, filePath, maxBytes) {
  const response = await axios.get(url, {
    responseType: "stream",
    timeout: 120_000,
    maxContentLength: maxBytes,
  });
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    response.data.pipe(out);
    out.on("finish", resolve);
    out.on("error", reject);
    response.data.on("error", reject);
  });
}

async function registerFiles(songId, files, token) {
  const response = await axios.post(
    `${SUPABASE_URL}/rest/v1/rpc/dj_register_files`,
    { p_song_id: songId, p_files: files },
    {
      headers: asCaller(token),
      timeout: 8000,
      validateStatus: () => true,
    }
  );
  if (response.status !== 200 && response.status !== 204) {
    throw new Error(`Could not register DJ files (${response.status})`);
  }
}

/**
 * Whole job for one song: checks, download source + cover, make files,
 * upload privately, register in the database. Returns a short summary.
 */
async function buildDjFilesForSong(songId, token) {
  const song = await loadSong(songId, token);
  if (!song) throw Object.assign(new Error("Song not found"), { status: 404 });
  if (song.dj_allowed !== true) {
    throw Object.assign(new Error("The artist has not allowed DJ use for this song"), { status: 409 });
  }
  if (song.approval_status !== "approved" || song.withdrawn) {
    throw Object.assign(new Error("Only live songs can be sold to DJs"), { status: 409 });
  }
  const sourceColumn = SOURCE_COLUMNS.find((c) => song[c]);
  if (!sourceColumn) {
    throw Object.assign(new Error("This song has no lossless version to make DJ files from"), { status: 409 });
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "dj-"));
  try {
    const sourcePath = path.join(work, "source.flac");
    await download(song[sourceColumn], sourcePath, 600 * 1024 * 1024);

    let coverPath = null;
    if (song.cover_url) {
      const ext = /\.png(\?|$)/i.test(song.cover_url) ? "png" : "jpg";
      coverPath = path.join(work, `cover.${ext}`);
      try {
        await download(song.cover_url, coverPath, 15 * 1024 * 1024);
      } catch (error) {
        console.warn("⚠️ DJ files: cover download failed:", error.message);
        coverPath = null;
      }
    }

    const sourceRate = /hires192/.test(sourceColumn) ? 192000 : /hires96/.test(sourceColumn) ? 96000
      : /hires48/.test(sourceColumn) ? 48000 : song.master_sample_rate;

    const made = await makeDjFiles({
      sourcePath,
      sourceRate,
      coverPath,
      outDir: path.join(work, "out"),
      tags: {
        title: song.title,
        artist: song.artist,
        year: song.release_year,
        genre: song.genre,
        bpm: song.bpm,
        key: song.musical_key,
        isrc: song.isrc,
      },
    });

    const files = [];
    for (const format of ["wav", "aiff", "mp3"]) {
      const filePath = made[format];
      const r2Key = `dj/${song.id}/${path.basename(filePath)}`;
      await uploadPrivate(filePath, r2Key, format);
      files.push({
        format,
        r2_key: r2Key,
        bytes: fs.statSync(filePath).size,
        sha256: await sha256File(filePath),
      });
    }

    await registerFiles(song.id, files, token);

    return {
      version: DJ_FILES_VERSION,
      song_id: song.id,
      source: sourceColumn,
      sample_rate: djSampleRate(sourceRate),
      files: files.map(({ format, bytes }) => ({ format, bytes })),
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Download link for a buyer. The database (dj_claim_download, run with the
 * buyer's own login) checks owner, paid, format and the 20-download limit,
 * counts the download and gives the private file key. We sign a 5-minute link.
 */
const DOWNLOAD_LINK_SECONDS = 300;
const CLAIM_ERRORS = { P0002: 404, "42501": 403, "54000": 429 };

async function claimDownloadLink(token, purchaseId, format) {
  const response = await axios.post(
    `${SUPABASE_URL}/rest/v1/rpc/dj_claim_download`,
    { p_purchase_id: purchaseId, p_format: format },
    { headers: asCaller(token), timeout: 8000, validateStatus: () => true }
  );
  if (response.status !== 200 || typeof response.data !== "string") {
    const code = response.data && response.data.code;
    const status = response.status === 401 ? 401 : CLAIM_ERRORS[code] || 400;
    const message = (response.data && response.data.message) || "Could not get the download";
    throw Object.assign(new Error(message), { status });
  }
  const key = response.data;
  const { s3, bucket } = privateBucket();
  const fileName = key.split("/").pop();
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    }),
    { expiresIn: DOWNLOAD_LINK_SECONDS }
  );
  return { url, file_name: fileName, expires_in: DOWNLOAD_LINK_SECONDS };
}

/**
 * Play link for the DJ page. The database (dj_load_song, run with the DJ's
 * own login) checks every time: DJ is open, the DJ plan is active and the
 * artist allows DJs. The link works for 2 minutes, enough to load the song.
 */
const PLAY_LINK_SECONDS = 120;

async function loadSongLink(token, songId) {
  const response = await axios.post(
    `${SUPABASE_URL}/rest/v1/rpc/dj_load_song`,
    { p_song_id: songId },
    { headers: asCaller(token), timeout: 8000, validateStatus: () => true }
  );
  if (response.status !== 200 || !response.data || !response.data.key) {
    const code = response.data && response.data.code;
    const status = response.status === 401 ? 401 : CLAIM_ERRORS[code];
    if (!status) throw new Error(`dj_load_song failed (${response.status})`);
    const message = status === 401 ? "Please sign in again." : response.data.message;
    throw Object.assign(new Error(message), { status });
  }
  const { key, ...song } = response.data;
  const { s3, bucket } = privateBucket();
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: bucket, Key: key, ResponseCacheControl: "no-store" }),
    { expiresIn: PLAY_LINK_SECONDS }
  );
  return { url, expires_in: PLAY_LINK_SECONDS, song };
}

module.exports = {
  DJ_FILES_VERSION,
  loadSongLink,
  buildDjFilesForSong,
  claimDownloadLink,
  callerCanManage,
  makeDjFiles,
  djSampleRate,
  shortKey,
};
