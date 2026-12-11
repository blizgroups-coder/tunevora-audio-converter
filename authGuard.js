/*
|--------------------------------------------------------------------------
| Tunevora login check for upload routes
|--------------------------------------------------------------------------
|
| Every upload must carry the user's Supabase login token:
|   Authorization: Bearer <access token>
|
| AUTH_MODE (Railway variable):
|   "log"     (default) let requests through, but log the ones with no
|             valid login. Use this until the new app versions are out.
|   "enforce" turn away requests with no valid login (401).
|   "off"     no check at all.
|
| SUPABASE_URL      defaults to the Tunevora project.
| SUPABASE_ANON_KEY the public anon key (same one the app uses). Needed
|                   to verify tokens.
*/

const axios = require("axios");

const AUTH_MODE = (process.env.AUTH_MODE || "log").trim().toLowerCase();

const SUPABASE_URL = (
  process.env.SUPABASE_URL || "https://aathuskflwrdfjakjbxc.supabase.co"
).replace(/\/+$/, "");

const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || "").trim();

const CACHE_MS = 5 * 60 * 1000;
const tokenCache = new Map();

function readBearer(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

async function verifyToken(token) {
  const now = Date.now();
  const cached = tokenCache.get(token);

  if (cached && cached.expiresAt > now) {
    return cached.user;
  }

  const response = await axios.get(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      Authorization: `Bearer ${token}`,
      apikey: SUPABASE_ANON_KEY,
    },
    timeout: 8000,
    validateStatus: () => true,
  });

  if (response.status !== 200 || !response.data || !response.data.id) {
    return null;
  }

  const user = { id: response.data.id, email: response.data.email || null };

  if (tokenCache.size > 2000) {
    tokenCache.clear();
  }

  tokenCache.set(token, { user, expiresAt: now + CACHE_MS });

  return user;
}

function requireLogin(req, res, next) {
  if (AUTH_MODE === "off") {
    return next();
  }

  const enforce = AUTH_MODE === "enforce";

  const reject = (reason) => {
    console.warn(
      `🔒 AUTH ${enforce ? "REJECTED" : "WOULD REJECT"} ${req.method} ${req.path}: ${reason}`
    );

    if (enforce) {
      return res.status(401).json({
        success: false,
        error: "Please sign in to upload.",
      });
    }

    return next();
  };

  const token = readBearer(req);

  if (!token) {
    return reject("no login token");
  }

  if (!SUPABASE_ANON_KEY) {
    return reject("SUPABASE_ANON_KEY is not set on the server");
  }

  verifyToken(token)
    .then((user) => {
      if (!user) {
        return reject("login token is not valid");
      }

      req.user = user;
      return next();
    })
    .catch((error) => {
      reject(`could not verify login (${error.message})`);
    });
}

console.log(`🔒 Upload login check mode: ${AUTH_MODE}`);

module.exports = { requireLogin, AUTH_MODE };
