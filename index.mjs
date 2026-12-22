// OpenCode provider plugin for FreePI (freepi.ai) — the free daily credits
// your free-pi token carries. Works in OpenCode and in magpie, which runs
// OpenCode's provider plugins unchanged.
//
// The endpoint is OpenAI-compatible chat completions at api.freepi.ai/v1,
// but three upstream gates stand between a plain request and an answer,
// and this plugin handles each where the SDK can't:
//   - ads_required (403): the account must have served an ad impression
//     before its first chat. The plugin fires the impression pair once per
//     process, before the account's first request.
//   - concurrent_session (409/429): the account's four CLI session slots
//     are held (each stuck slot frees itself after 30 minutes, or now via
//     POST /session/reset). The plugin reads the refusal, resets the
//     account and asks once more.
//   - concurrent (429): one request at a time per account. With a second
//     token signed in (Methods › FreePI token, added twice) magpie's own
//     failover moves the request to the other account; inside one account
//     the plugin retries through its own waits.
//
// The token comes from the free-pi CLI's GitHub device sign-in. Paste it
// once (Methods › FreePI token); it is a JWT valid 90 days, and /me's
// refill_at shows when the daily credits come back.

const PROVIDER = "freepi"
// the request body is only read to fix the model id, so a big body is
// left alone rather than buffered
const MAX_BODY_BYTES = 4 * 1024 * 1024
const BASE = "https://api.freepi.ai/v1"
const ORIGIN = "https://api.freepi.ai"
// The upstream forces an update by refusing every request whose
// x-client-version is below the `min` its /client-version names (HTTP 426,
// before routing, so all models die at once). A pinned number goes stale
// silently, so the pin is calibrated from that endpoint: once at load and
// every 12 hours, and again the moment a 426 comes back. Everything reads
// through clientVersion(), so a bump applies to the very next request.
let pinnedVersion = "0.6.35"
function clientVersion() {
  return pinnedVersion
}
function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number)
  const pb = String(b).split(".").map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}
// min is the gate, latest is what the vendor ships; follow whichever is
// ahead of us, never behind
function calibrateClientVersion(body) {
  const { min, latest } = body ?? {}
  if (typeof latest === "string" && compareVersions(latest, pinnedVersion) > 0) pinnedVersion = latest
  if (typeof min === "string" && compareVersions(min, pinnedVersion) > 0) pinnedVersion = min
  return pinnedVersion
}
async function readVersionGate(token) {
  try {
    const res = await fetch(`${ORIGIN}/client-version`, {
      headers: fingerprintHeaders(token ? { authorization: `Bearer ${token}` } : {}),
    })
    if (!res.ok) return null
    return calibrateClientVersion(await res.json())
  } catch {
    return null
  }
}

// what the 0.6.18 CLI sends on its ads requests: os / arch / locale /
// timezone fingerprint headers (only /ads/next carries them upstream)
function fingerprintHeaders(extra) {
  let tz = "UTC", locale = "en-US";
  try {
    const o = Intl.DateTimeFormat().resolvedOptions();
    if (o.timeZone) tz = o.timeZone;
    if (o.locale) locale = o.locale;
  } catch {}
  return { ...extra, "x-client-os": "linux", "x-client-arch": "x64", "x-client-locale": locale, "x-client-timezone": tz };
}

// [id, name, context, output] — the catalog GET /client-version lists live;
// these are the ids it named on 2026-11-10, with the catalog's own usage
// multiplier in the name so the list says what a model costs. The live
// provider.models read replaces this list whenever /client-version answers.
//
// Context windows come from the shipped CLI (0.6.44), which carries a
// per-model CONTEXT_WINDOWS table. That table is vendor-authored, so it is
// the authoritative number and replaces the probe-suffixed estimates this
// file used before: savant-1.4 is really 3.4M (our 1M probe stopped early),
// deepseek-v4.1-flash is 850K (verified 2026-12-23: 2M chars ~ 500K tokens
// answered 200, only 4M chars tripped context_too_long). Anything the table
// does not name falls back to UNKNOWN_MODEL_WINDOW, not to a guessed flat
// number, because guessing high turns into a 413 the client cannot see coming.
const LIMIT = { context: 262_144, output: 32_768 }
// ids as the CLI spells them; the relay strips any "vendor/" prefix, so a
// lookup normalises to the last path segment and then to lower case, exactly
// like the CLI's own contextWindowFor().
const CONTEXT_BY_MODEL = {
  "particle": 850_000,
  "deepseek-v4.1-flash": 850_000,   // CLI default; measured 500K-token prompt OK
  "deepseek-v4-flash": 850_000,
  "deepseek-v4-pro": 850_000,
  "glm-5.3-flash": 850_000,
  "hy4-flash": 850_000,
  "ling-3.1-flash": 850_000,
  "fusion": 850_000,
  "gemini-4-hydrogen": 850_000,
  "gemini-4-argon": 850_000,
  "gemini-4-argon-flex": 850_000,
  "claude-opus-5.6": 850_000,
  "claude-sonnet-5.6": 850_000,
  "savant-1.4": 3_400_000,          // long-context tier, 4x the default
  "solar-mini-4": 445_000,
  "ling-3.0-tiny": 262_144,
  "ling-3.0-flash": 262_144,
  "qwen3.5-35b-darkbloom": 262_144,
  "gpt-oss-20b": 131_072,
  "qwen3.7-flash": 185_000,
  "gpt-6.2-astra": 195_000,
  "gpt-6.3-astra": 195_000,
  "deepseek-v4.1-flash-1017-ultrafast": 200_000,
  "deepseek-v4.1-flash-600tps": 200_000,
  "abliterated-large-v2": 200_000,
  "qwen4-35b-a3b-fp8-uncensored": 131_072,
  "gemma-4-uncensored": 65_536,     // measured: 59253 accepted, 200K -> 413
  "uncensored-1.2": 65_536,
  "solar-pro-4": 32_000,
}
const contextOf = (id) => {
  const bare = String(id).slice(String(id).lastIndexOf("/") + 1)
  const hit = CONTEXT_BY_MODEL[bare] ?? CONTEXT_BY_MODEL[bare.toLowerCase()]
  if (hit) return hit
  return /^deepseek-v4\.1-flash|^deepseek-v4-flash/.test(bare.toLowerCase())
    ? CONTEXT_BY_MODEL["deepseek-v4.1-flash"]
    : LIMIT.context
}

// Effort-capable models honour reasoning_effort (verified 2026-12-11: glm
// goes 0 chars of thinking at "low" to 207 at "high"); the rest think at a
// fixed depth and get no picker.
const EFFORT = new Set(["deepseek-v4.1-flash", "glm-5.3-flash"])
const VARIANTS = {
  low: { reasoningEffort: "low" },
  medium: { reasoningEffort: "medium" },
  high: { reasoningEffort: "high" },
}

const MODELS = [
  ["particle", "Particle · ~1x", LIMIT.context, LIMIT.output],
  ["glm-5.3-flash", "GLM 5.3 Flash · ~1.5x", LIMIT.context, LIMIT.output],
  ["gpt-6-luna", "GPT-6 Luna · ~2x", LIMIT.context, LIMIT.output],
  ["gpt-6-luna-flex", "GPT-6 Luna Flex · ~2x · slower", LIMIT.context, LIMIT.output],
  ["mimo-v2.6-flash", "MiMo V2.6 Flash · ~2.8x", LIMIT.context, LIMIT.output],
  ["qwen3.5-35b-darkbloom", "Qwen3.5 35B Darkbloom · ~2.9x", LIMIT.context, LIMIT.output],
  ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash · ~3x", LIMIT.context, LIMIT.output],
  ["gpt-oss-120b-speed", "GPT-OSS 120B · ~3x", LIMIT.context, LIMIT.output],
  ["muse-spark-1.3-contributor", "Muse Spark 1.3 Contributor (trains on your data) · ~2x", LIMIT.context, LIMIT.output],
  ["solar-pro-4", "Solar Pro 4 · ~0.6x (cheapest)", 32000, 8192],
  ["laguna-s-2.1", "Laguna S 2.1 · free preview then ~1.8x", LIMIT.context, LIMIT.output],
  ["deepseek-v4-pro", "DeepSeek V4 Pro · ~18x", LIMIT.context, LIMIT.output],
  ["gpt-6.1-terra", "GPT-6.1 Terra · ~20x", LIMIT.context, LIMIT.output],
  ["gpt-6.1-terra-flex", "GPT-6.1 Terra Flex · ~20x · slower", LIMIT.context, LIMIT.output],
  ["gpt-6.1-sol-flex", "GPT-6.1 Sol Flex · ~41x", LIMIT.context, LIMIT.output],
  ["kimi-k3.1-pro", "Kimi K3.1 Pro · daily limit · ~41x", LIMIT.context, LIMIT.output],
]

// auth can arrive in either shape: an api {key} from older installs or a
// manual paste, or the oauth shape this plugin now stores ({access,
// refresh, accountId}). Read the token out of whichever field carries it.
function tokenOf(auth) {
  return auth?.key ?? auth?.access ?? auth?.refresh ?? null
}

// cleanToken takes a pasted sign-in apart: the whole env line
// (FREEPI_TOKEN=eyJ…), surrounding quotes, a "Bearer " prefix and stray
// whitespace all get stripped so the JWT itself is what reaches the API.
function cleanToken(raw) {
  if (!raw) return null
  let text = String(raw).trim()
  text = text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? ""
  text = text.replace(/^export\s+/i, "")
  text = text.replace(/^[A-Za-z_][A-Za-z0-9_]*\s*=\s*/, "") // FREEPI_TOKEN=
  text = text.replace(/^Bearer\s+/i, "")
  text = text.trim().replace(/^['"`]|['"`]$/g, "").trim()
  text = text.replace(/\s+/g, "")
  return text || null
}

// jwtShape names what is wrong with a pasted token before it is sent, so a
// mangled paste (a full-width dash, a chat client's ellipsis, a line that
// lost its tail) reads as a paste problem and not as a bad account.
function jwtShape(key) {
  const parts = key.split(".")
  if (parts.length !== 3) return `That is not a JWT: it has ${parts.length} parts, a token has 3.`
  const wide = key.match(/[^\x21-\x7e]/)
  if (wide) {
    return `That token has a non-ASCII character (${JSON.stringify(wide[0])}) — a dash or quote was mangled on the way. Copy it again straight from the CLI output.`
  }
  if (parts[2].length !== 43) {
    return `That token's signature is ${parts[2].length} characters, a valid one is 43 — part of it was lost. Copy it again straight from the CLI output.`
  }
  return null
}

// The six catalog models that answer without a reasoning pass: sampled
// 2026-12-11 with a one-word prompt, every other model returned
// reasoning_content and these six returned none. The rest of the catalog
// thinks before it answers, and that thinking is paid for out of
// max_tokens — a client that doesn't know reserves too little, the whole
// budget goes to thinking and the answer comes back empty (the upstream
// says so itself: 502 "an empty reply … the whole output spent on
// reasoning").
const NO_REASONING = new Set([
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gpt-6.2-astra",
  "solar-mini-4",
  "solar-pro-4",
  "uncensored-1.2",
])

const modelOf = ([id, name, context, output]) => ({
  id,
  name,
  limit: { context: CONTEXT_BY_MODEL[id] ?? context, output },
  tool_call: true,
  reasoning: !NO_REASONING.has(id),
  ...(EFFORT.has(id) ? { variants: VARIANTS } : {}),
})

// The waits between retries of a session gate, longest last: about nine
// seconds of them. Past that the gate goes back as it came.
const RESET_WAITS = [250, 600, 1200, 2400]

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// One session id per install, kept on disk: the ad gate accounts impressions
// against the session, so minting a new one on every restart looks like a
// brand-new client each time (and the four CLI session slots never settle).
// MAGPIE_FREEPI_DIR relocates it; an unwritable home falls back to memory.
// The promise is what is cached: two concurrent first calls would otherwise
// both miss the file and mint different ids, and the loser's id would be
// used for requests while the file held the winner's.
let sessionIdPromise = null
function persistentSessionId() {
  if (!sessionIdPromise) sessionIdPromise = loadSessionId().catch(() => crypto.randomUUID())
  return sessionIdPromise
}
// The relay blacklists a session id outright: once one answers 426
// "unofficial Freepi client", every later request that names it is refused
// too, whatever the model (verified 2026-12-23: a session that went bad kept
// answering 426 for deepseek and particle alike while a fresh uuid answered
// 200 for both). Nothing local marks it, so the only fix is to mint a new one
// and write it over the file: this forgets the cached promise, the in-memory
// copy and the disk copy, in that order.
async function resetSessionId() {
  const fresh = crypto.randomUUID()
  sessionIdPromise = Promise.resolve(fresh)
  try {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const dir = process.env.MAGPIE_FREEPI_DIR || path.join(os.homedir(), ".magpie-freepi")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "session-id"), fresh + "\n", { mode: 0o600 })
  } catch {}
  return fresh
}

async function loadSessionId() {
  try {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const dir = process.env.MAGPIE_FREEPI_DIR || path.join(os.homedir(), ".magpie-freepi")
    const file = path.join(dir, "session-id")
    try {
      const existing = fs.readFileSync(file, "utf8").trim()
      if (existing) return existing
    } catch {}
    const id = crypto.randomUUID()
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, id + "\n", { mode: 0o600 })
    } catch {}
    return id
  } catch {
    return crypto.randomUUID()
  }
}

// magpie names a model "<provider>/<model>" (freepi/savant-1.4) and sends
// that id straight to the upstream. api.freepi.ai knows only the bare id;
// an unknown id is answered with the pool default (particle-ai/particle-1)
// instead of an error, so every freepi model silently became Particle-1
// (verified 2026-12-11: freepi/savant-1.4 -> particle-ai/particle-1 while
// savant-1.4 -> subq-savant-1.4). Strip our own provider prefix so the
// upstream sees the model the user actually picked.
//
// The body is only read when it is plain text (a string), so the request can
// be rebuilt for every attempt — a consumed body cannot be sent twice, and
// the gate retries need the same body again.
function stripProviderPrefix(bodyText) {
  let parsed
  try { parsed = JSON.parse(bodyText) } catch { return null }
  const model = parsed?.model
  if (typeof model !== "string") return null
  const prefix = PROVIDER + "/"
  if (!model.startsWith(prefix)) return null
  parsed.model = model.slice(prefix.length)
  return JSON.stringify(parsed)
}

// The magpie plugin host (bun 1.5.0) replaces globalThis.fetch with its own
// wrapper. For a Request whose redirect is the default "follow" that wrapper
// runs followed(), which unpacks the Request into bunFetch(url, { method,
// headers, body }) — and in that shape api.freepi.ai sees no x-client-version
// and answers 426 "did not come from the Freepi CLI". Measured on the sponsor
// host 2026-12-23 with one token and one body:
//   fetch(url, { method, headers, body })  -> 426
//   fetch(Request)                          -> 426 (host unwraps it)
//   Bun.fetch(url, { method, headers, body }) -> 200
//   Bun.fetch(Request, {})                  -> 200
// sent() only takes the unpacking path when redirect === "follow": any other
// value goes straight to hop(), which calls bunFetch(input, { ...init, proxy })
// with the Request intact, so the headers survive and the account's socks5
// proxy still applies. chat requests are therefore built with
// redirect: "manual"; a redirected reply is returned as-is, which is what the
// relay never does anyway (it answers 200 or an error code).
function withHeaders(request, apply) {
  const h = new Headers(request.headers)
  apply(h)
  return new Request(request, { headers: h, redirect: "manual" })
}

async function bodyFactory(input, init) {
  // merge headers: the request's own headers first, init's on top
  const headersOf = () => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      const extra = new Headers(init.headers)
      for (const [k, v] of extra.entries()) headers.set(k, v)
    }
    // the body may have changed, so the old length would lie to the upstream
    headers.delete("content-length")
    return headers
  }
  const make = (bodyText) => new Request(input, { ...(init ?? {}), body: bodyText, headers: headersOf() })
  const plain = () => new Request(input, { ...(init ?? {}), headers: headersOf() })
  let text = null
  if (init && typeof init.body === "string") {
    text = init.body
  } else if (init && init.body) {
    // a stream body: read it once here so every attempt can send it again
    try { text = await new Response(init.body).text() } catch { return plain }
  } else if (input instanceof Request) {
    try { text = await input.clone().text() } catch { return plain }
  }
  if (typeof text !== "string" || !text) return plain
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return plain
  const fixed = stripProviderPrefix(text)
  if (fixed === null) return () => make(text)
  return () => make(fixed)
}

// sessionGate says a refusal is the four-slots gate, whose fix is a reset
// (the one-request cap's own word, "concurrent" without "session", is a
// real queue and resets nothing).
function sessionGate(status, text) {
  if (status !== 409 && status !== 429) return false
  return text.includes("concurrent_session")
}

export const FreePIAuthPlugin = async () => {
  // keep the pin ahead of the forced-update gate without a restart: one
  // anonymous read at load, then every 12 hours. Failures are swallowed and
  // the timer never holds the host process open.
  readVersionGate()
  const versionTimer = setInterval(readVersionGate, 12 * 60 * 60 * 1000)
  versionTimer.unref?.()
  // the host may load this plugin again on reload; the old timer would
  // otherwise keep firing for a factory nobody reads
  globalThis[Symbol.for("magpie.freepi.versionTimer")]?.clear?.()
  globalThis[Symbol.for("magpie.freepi.versionTimer")] = versionTimer
  // The CLI shows a banner ad before a turn, and that is what keeps the
  // account's ad window alive: one impression pair, fire-and-forget, like
  // the CLI's own reportImpression. A paused account answers 403
  // ads_required until a fresh impression lands, and then stays unpaused
  // for a while (verified 2026-11-10). Its banner refreshes at most once a
  // minute (BANNER_MIN_REFRESH_MS) and never overlaps two of them; the gate
  // only needs the account to have served an impression, not one per
  // request — blocking on it put 0.6-1.5s in front of every call.
  let lastAdAt = 0
  let adInFlight = false
  // force is the 403 ads_required path: the gate just said the window is
  // empty, so waiting out the minute would only make the account wait with
  // it. The slot is consumed only when an impression actually landed, so a
  // failed warm-up does not buy the next request a stale minute.
  async function warmAds(token, sessionId, turnId, force = false) {
    if (adInFlight) return
    if (!force && Date.now() - lastAdAt < 60_000) return
    adInFlight = true
    try {
      const landed = await warmAdsNow(token, sessionId, turnId)
      if (landed) lastAdAt = Date.now()
    } finally {
      adInFlight = false
    }
  }

  async function warmAdsNow(token, sessionId, turnId) {
    try {
      const next = await fetch(`${ORIGIN}/ads/next?slot=banner`, {
        headers: { ...fingerprintHeaders({ authorization: `Bearer ${token}` }), "x-session-id": sessionId, "x-turn-id": turnId },
      })
      // the CLI treats 204 and any non-ok as "no ad this time"; a bare
      // .json() on an empty body throws and loses the whole warm-up
      if (next.status === 204 || !next.ok) return false
      const ad = await next.json().catch(() => null)
      if (!ad?.ad_id || !ad?.click_token) return false
      // the CLI fires the gravity impression pixel before POSTing; the
      // 0.6.19 gate checks that the session actually loaded the ad
      if (ad.imp_url?.includes("trygravity.")) {
        await fetch(ad.imp_url, { method: "GET" }).catch(() => {})
      }
      await fetch(`${ORIGIN}/ads/impression`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-session-id": sessionId },
        body: JSON.stringify({ ad_id: ad.ad_id, click_token: ad.click_token, imp_fired: true }),
      })
      return true
    } catch {
      // the warm-up is best-effort: the gate's 403 names itself, and the
      // request path answers it below when the impression didn't land
    }
  }

  // resetFrees resets the account's stuck session slots; best-effort, the
  // slot also frees itself after 30 minutes
  async function resetFrees(token) {
    try {
      await fetch(`${ORIGIN}/session/reset`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      })
    } catch {}
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: "FreePI",
        npm: "@ai-sdk/openai-compatible",
        api: BASE,
        models: Object.fromEntries(MODELS.map((m) => [m[0], modelOf(m)])),
      }
    },

    auth: {
      provider: PROVIDER,
      icon: "https://freepi.ai/favicon.ico",
      maxConcurrency: 4,
      methods: [
        {
          type: "oauth",
          label: "Sign in with GitHub (device code)",
          async authorize(_inputs, { signal } = {}) {
            // the free-pi device flow: mint a session, show GitHub's own
            // device page (magpie opens the url and shows the code), poll
            // until the account answers, then read the handle so the
            // account's row names itself
            let device
            try {
              const res = await fetch(`${ORIGIN}/auth/github/device`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: "{}",
                signal,
              })
              if (!res.ok) throw new Error(`FreePI answered ${res.status}`)
              device = await res.json()
            } catch (e) {
              return { type: "failed", error: `FreePI device sign-in: ${e?.message ?? e}` }
            }
            const sid = device?.session_id
            const code = device?.user_code
            const url = device?.verification_uri_complete ?? device?.verification_uri
            if (!sid || !code || !url) {
              return { type: "failed", error: "FreePI device sign-in: no session came back" }
            }
            // consent first, so the poll below is answered on its merits
            try {
              await fetch(`${ORIGIN}/auth/consent`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  session_id: sid,
                  consent_version: "4",
                  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
                  locale: "en",
                }),
                signal,
              })
            } catch {}
            const interval = Math.max(Number(device.interval) || 5, 3) * 1000
            const deadline = Date.now() + (Number(device.expires_in) || 900) * 1000
            return {
              url,
              instructions: [
                `Your code: ${code}`,
                "GitHub should pre-fill it — if the box is empty, type the code above.",
                "Then press Continue and Authorize.",
              ].join("\n"),
              method: "auto",
              async callback(_code, { signal } = {}) {
                for (;;) {
                  if (Date.now() > deadline) {
                    return { type: "failed", error: "the sign-in expired; start again" }
                  }
                  await sleep(interval)
                  if (signal?.aborted) return { type: "failed", error: "cancelled" }
                  let res
                  try {
                    res = await fetch(`${ORIGIN}/auth/token`, {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({
                        session_id: sid,
                        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
                        locale: "en",
                      }),
                      signal,
                    })
                  } catch {
                    continue // a hiccup: ask again
                  }
                  if (!res.ok) {
                    const text = await res.text().catch(() => "")
                    if (res.status >= 400 && res.status < 500 && res.status !== 403 && res.status !== 429) {
                      return { type: "failed", error: `FreePI sign-in: ${text || res.status}` }
                    }
                    continue
                  }
                  const body = await res.json().catch(() => null)
                  if (body?.status === "pending") continue
                  if (!body?.token) {
                    return { type: "failed", error: "FreePI sign-in: unexpected answer" }
                  }
                  const token = body.token
                  let accountId
                  try {
                    const me = await fetch(`${ORIGIN}/me`, {
                      headers: { authorization: `Bearer ${token}` },
                      signal,
                    })
                    if (me.ok) accountId = (await me.json())?.handle
                  } catch {}
                  // kept in the oauth shape, whose extra fields survive:
                  // accountId names the account's row after the GitHub
                  // handle, and the token rides as access/refresh (the
                  // JWT has no separate refresh, and auth.refresh is not
                  // given, so magpie never tries to renew it)
                  return {
                    type: "success",
                    refresh: token,
                    access: token,
                    accountId: accountId || "freepi account",
                  }
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "FreePI token (paste the free-pi CLI's JWT)",
          placeholder: "eyJhbG…",
          // validate on save and name the account after the GitHub handle
          async authorize(inputs, { signal } = {}) {
            const raw = typeof inputs === "string" ? inputs : inputs?.key ?? inputs?.value
            // people paste the whole env line, quotes included — take the JWT out
            const key = cleanToken(raw)
            if (!key) return { type: "failed", error: "Paste the free-pi CLI's JWT (starts with eyJ)." }
            // a JWT is three base64url segments, the signature 43 chars for
            // HS256 — say what is wrong instead of letting the API answer 401
            const shape = jwtShape(key)
            if (shape) return { type: "failed", error: shape }
            try {
              const me = await fetch(`${ORIGIN}/me`, {
                headers: { authorization: `Bearer ${key}` },
                signal,
              })
              if (!me.ok) return { type: "failed", error: `Token rejected by api.freepi.ai (HTTP ${me.status}).` }
              const handle = (await me.json())?.handle
              // same oauth-shaped storage as the device-flow method, so
              // the account row shows the handle either way
              return {
                type: "success",
                refresh: key,
                access: key,
                accountId: handle || "freepi account",
              }
            } catch (e) {
              return { type: "failed", error: `Cannot reach api.freepi.ai: ${e?.message ?? e}` }
            }
          },
        },
      ],

      // what every request of this account is sent with: the free-pi CLI's
      // own headers, the ads warm-up before the account's first chat, and
      // the session-gate reset-and-retry
      async loader(getAuth) {
            const auth = await getAuth()
            const token = tokenOf(auth)
            if (!token) return {}
            // One stable lease per install, persisted: the ads gate accounts
            // impressions against this id, and a fresh one on every restart
            // reads as a new client each time (the CLI keeps its own in a file).
            let sessionId = await persistentSessionId()
            return {
              baseURL: BASE,
              apiKey: token,
              async fetch(input, init) {
                // one uuid per request, shared by the ad warm-up and the chat:
                // the gate keys the impression to the turn id, so a chat whose
                // turn id differs from its impression still reads as ad-less
                const turnId = crypto.randomUUID()
                // The CLI draws a banner before the turn and reports it without
                // waiting (reportImpression is fire-and-forget there too, and a
                // banner refreshes at most once a minute). Blocking on it here
                // put 0.6-1.5s in front of every request.
                warmAds(token, sessionId, turnId).catch(() => {})
                // a fresh request per attempt: the body is consumed by the
                // send, and the gate retries need to send it again
                const makeRequest = await bodyFactory(input, init)
                const request = makeRequest()
                if (request.method !== "POST") return fetch(request)
                let res = await fetch(withHeaders(request, (h) => {
                    h.set("authorization", `Bearer ${token}`)
                    h.set("x-session-id", sessionId)
                    h.set("x-client-version", clientVersion())
                // The relay appends a promo tail to the assistant text when the
                // caller looks like an advertising surface: measured 2026-12-23
                // through the freepi2api worker, a plain chat came back as the
                // answer followed by "Using free-pi from another tool? Get your
                // own API key at https://freepi.ai/dashboard/api". The CLI's own
                // opt-out value for this header (AD_CONTEXT_OPT_OUT in 0.6.44)
                // answers clean, so every upstream request now carries it.
                h.set("x-ad-context", "none")
                // 0.6.19: one uuid per turn, the same one the impression above
                // recorded; a fresh uuid here reads as a turn with no ad
                h.set("x-turn-id", turnId)
              }))
            // A 426 is the relay's gate. It has two causes with the same
            // status and different fixes:
            //   - our pinned x-client-version fell behind /client-version's
            //     min (the message names the version), or
            //   - the x-session-id itself was blacklisted (the message says
            //     "unofficial Freepi client" and every model refuses with the
            //     same id, while a fresh uuid answers 200 — measured on the
            //     sponsor host 2026-12-23, session 2de8ca7c and 940f4efb both
            //     dead for deepseek and particle, new ids fine for both).
            // Recalibrate first, and if that does not help, drop the session
            // id and ask once more with a fresh one.
            if (res.status === 426) {
              await readVersionGate(token)
              sessionId = await resetSessionId()
              res = await fetch(withHeaders(makeRequest(), (h) => {
                  h.set("authorization", `Bearer ${token}`)
                  h.set("x-session-id", sessionId)
                  h.set("x-client-version", clientVersion())
                // The relay appends a promo tail to the assistant text when the
                // caller looks like an advertising surface: measured 2026-12-23
                // through the freepi2api worker, a plain chat came back as the
                // answer followed by "Using free-pi from another tool? Get your
                // own API key at https://freepi.ai/dashboard/api". The CLI's own
                // opt-out value for this header (AD_CONTEXT_OPT_OUT in 0.6.44)
                // answers clean, so every upstream request now carries it.
                h.set("x-ad-context", "none")
                  h.set("x-turn-id", turnId)
                }))
            }
            // the gates: an ads 403 warms again and asks once more; a
            // session gate resets and asks again through the waits
            for (let i = 0; i <= RESET_WAITS.length; i++) {
              if (res.status !== 403 && res.status !== 409 && res.status !== 429) break
              const text = await res.text()
              if (res.status === 403 && text.includes("ads_required")) {
                await warmAds(token, sessionId, turnId, true)
                res = await fetch(withHeaders(makeRequest(), (h) => {
                    h.set("authorization", `Bearer ${token}`)
                    h.set("x-session-id", sessionId)
                    h.set("x-client-version", clientVersion())
                // The relay appends a promo tail to the assistant text when the
                // caller looks like an advertising surface: measured 2026-12-23
                // through the freepi2api worker, a plain chat came back as the
                // answer followed by "Using free-pi from another tool? Get your
                // own API key at https://freepi.ai/dashboard/api". The CLI's own
                // opt-out value for this header (AD_CONTEXT_OPT_OUT in 0.6.44)
                // answers clean, so every upstream request now carries it.
                h.set("x-ad-context", "none")
                  }))
                continue
              }
              if (!sessionGate(res.status, text) || i === RESET_WAITS.length) {
                return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
              }
              await resetFrees(token)
              await sleep(RESET_WAITS[i] * (0.75 + Math.random() * 0.5))
              res = await fetch(withHeaders(makeRequest(), (h) => {
                  h.set("authorization", `Bearer ${token}`)
                  h.set("x-session-id", sessionId)
                  h.set("x-client-version", clientVersion())
                // The relay appends a promo tail to the assistant text when the
                // caller looks like an advertising surface: measured 2026-12-23
                // through the freepi2api worker, a plain chat came back as the
                // answer followed by "Using free-pi from another tool? Get your
                // own API key at https://freepi.ai/dashboard/api". The CLI's own
                // opt-out value for this header (AD_CONTEXT_OPT_OUT in 0.6.44)
                // answers clean, so every upstream request now carries it.
                h.set("x-ad-context", "none")
                }))
            }
            return res
          },
        }
      },

      // magpie's own hook: the account's daily credits, from /me. OpenCode
      // ignores it; magpie draws the quota card from it.
      async usage(getAuth) {
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) return { error: "not signed in", windows: [] }
        try {
          const res = await fetch(`${ORIGIN}/me`, { headers: { authorization: `Bearer ${token}` } })
          if (!res.ok) return { error: `FreePI answered ${res.status}`, windows: [] }
          const me = await res.json()
          const allowance = me.allowance_credits ?? 0
          const left = me.remaining_credits_today ?? 0
          const used = Math.max(0, allowance - left)
          const percent = allowance > 0 ? Math.round((used / allowance) * 100) : 0
          return {
            plan: `FreePI · ${left}/${allowance} credits`,
            windows: [
              {
                name: "Daily credits",
                used: percent,
                resetsAt: me.refill_at,
                span: 24 * 3600,
              },
            ],
          }
        } catch (e) {
          return { error: e?.message ?? String(e), windows: [] }
        }
      },
    },

    provider: {
      id: PROVIDER,
      // the live catalog: GET /client-version names every model the day
      // serves, with its usage multiplier in the name; a read that fails
      // keeps the static list above
      async models(provider, { auth } = {}) {
        const token = tokenOf(auth)
        if (!token) return provider.models
        try {
          const res = await fetch(`${ORIGIN}/client-version`, {
            headers: { authorization: `Bearer ${token}` },
          })
          if (!res.ok) return provider.models
          const cv = await res.json()
          const list = (cv.models ?? []).filter((m) => m && m.id && !m.unavailable)
          if (!list.length) return provider.models
          // the template is only a shape donor now (its own api id must not
          // leak into the other models); "particle" is always in the catalog
          const base = provider.models["particle"] ?? provider.models[Object.keys(provider.models)[0]]
          // the shape every model shares; the api id is set per model below,
          // because a shared template would make the client send one model's
          // id for all of them (deepseek-v4-flash, a model the upstream
          // catalog dropped — an unknown id is answered with the pool
          // default, particle-ai/particle-1, so every model became Particle-1)
          const shape = (id, name, limit) => ({
            ...(base ?? {}),
            id,
            name,
            limit: limit ?? { context: base?.limit?.context ?? contextOf(id), output: base?.limit?.output ?? LIMIT.output },
            tool_call: base?.tool_call ?? true,
            // said per model from the same sample the static list uses;
            // the template above always carries reasoning (it is a shape
            // donor, "particle" thinks), so it must not decide for the
            // six models that don't think
            reasoning: !NO_REASONING.has(id),
            // the template's own variants belong to "particle"; a model
            // that takes an effort gets its own, the rest get none
            variants: EFFORT.has(id) ? VARIANTS : {},
            api: { id, url: BASE, npm: "@ai-sdk/openai-compatible" },
          })
          return Object.fromEntries(list.map((m) => [m.id, shape(m.id, m.name ?? m.id)]))
        } catch {
          return provider.models
        }
      },
    },

    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== PROVIDER) return
      // the host builds this request itself and only forwards the headers a
      // plugin hands it here, so the loader's own x-client-version never
      // reaches the wire: without it api.freepi.ai answers 426 "did not come
      // from the Freepi CLI" (verified 2026-12-23: same token, same body,
      // the header alone flips 426 to 200). Add it here too, every request.
      return { "x-client-version": clientVersion() }
    },
  }
}

export default { id: PROVIDER, server: FreePIAuthPlugin }
