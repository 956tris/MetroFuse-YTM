/* MetroFuse contributors, GPL-3.0. See SOURCE for provenance and limits. */
import {
  videoId,search,page,playlistPage,home,homeContinuation,radio,library,accountName,
  artistMetadata,lyricsBrowseId,parseLyricsPage,isVideoMusicType,counterpartVideoId,selectMusicVideoCandidate,
} from './modules/catalog.js';
import {
  jsonValue,guestMusicContext,extractVisitorData,hasDirectPlayableAudio,selectAudio,selectVideo,signaturePlan,
} from './modules/media.js';
import {loginRequest,loginUi,validateCookie,authorization} from './modules/account.js';

const PLAYER_CACHE_TTL_MS = 20 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;
const PO_TOKEN_CACHE_TTL_MS = 15 * 60 * 1000;
const PO_TOKEN_FAILURE_BACKOFF_MS = 2 * 60 * 1000;
const PO_TOKEN_TIMEOUT_MS = 2500;
const PERSIST_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STORAGE_ENTRY_BYTES = 200 * 1024;
const BOOTSTRAP_STORAGE_KEY = 'ytm:bootstrap:v1';
const VISITOR_STORAGE_KEY = 'ytm:visitorData:v1';
const GUEST_PROFILE_STORAGE_KEY = 'ytm:guestProfile:v1';
const SONGS_SEARCH_PARAMS = 'EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D';

function createTtlCache(ttlMs, maxEntries) {
  const map = new Map();
  return {
    get(key) {
      const existing = map.get(key);
      if (!existing) return undefined;
      if (existing.expires <= Date.now()) {
        map.delete(key);
        return undefined;
      }
      map.delete(key);
      map.set(key, existing);
      return existing.value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, {value, expires: Date.now() + ttlMs});
      while (map.size > maxEntries) map.delete(map.keys().next().value);
    },
    delete(key) { map.delete(key); },
    clear() { map.clear(); }
  };
}

function dedupe(inflight, key, fn) {
  const existing = inflight.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

let host, bootstrapPromise, playerScriptPromise, playerScriptUrl, wwwVisitorData, wwwVisitorDataExpires = 0;
let cookie = null;
let lastWorkingGuestProfile = 0;
let guestProfileLoaded = false;
let poTokenUnavailableUntil = 0;
const homeSnapshotServedKeys = new Set();
const librarySnapshotServedKeys = new Set();

async function storageGet(key) {
  if (typeof host?.storage?.get !== 'function') return null;
  try { return await host.storage.get(key); } catch { return null; }
}

async function storageSet(key, value) {
  if (typeof host?.storage?.set !== 'function') return;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length > MAX_STORAGE_ENTRY_BYTES) return;
    await host.storage.set(key, value);
  } catch {}
}

async function storageRemove(key) {
  if (typeof host?.storage?.remove === 'function') {
    try { await host.storage.remove(key); } catch {}
  } else if (typeof host?.storage?.set === 'function') {
    try { await host.storage.set(key, null); } catch {}
  }
}

function sessionStorageTag(sessionCookie) {
  return sessionCookie ? 'auth' : 'guest';
}

function homeStorageKey(sessionCookie, request) {
  const lang = String(request?.language ?? '').toLowerCase() || 'default';
  const country = String(request?.country ?? '').toUpperCase() || 'default';
  return ('ytm:home:v1:' + sessionStorageTag(sessionCookie) + ':' + lang + ':' + country).slice(0, 120);
}

function libraryStorageKey(sessionCookie, likedSongsOnly) {
  return ('ytm:library:v1:' + sessionStorageTag(sessionCookie) + ':' + (likedSongsOnly ? 'liked' : 'all')).slice(0, 120);
}

async function ensureGuestProfileLoaded() {
  if (guestProfileLoaded) return;
  guestProfileLoaded = true;
  const saved = await storageGet(GUEST_PROFILE_STORAGE_KEY);
  const idx = Number(saved?.index);
  if (Number.isInteger(idx) && idx >= 0 && idx < GUEST_PLAYER_PROFILES.length) {
    lastWorkingGuestProfile = idx;
  }
}
const players = createTtlCache(PLAYER_CACHE_TTL_MS, 100);
const videoPlayers = createTtlCache(PLAYER_CACHE_TTL_MS, 100);
const searchCache = createTtlCache(SEARCH_CACHE_TTL_MS, 100);
const catalogCache = createTtlCache(CATALOG_CACHE_TTL_MS, 64);
const poTokenCache = createTtlCache(PO_TOKEN_CACHE_TTL_MS, 64);
const inflightPlayers = new Map();
const inflightVideoPlayers = new Map();
const inflightSearches = new Map();
const inflightCatalog = new Map();
const inflightPoTokens = new Map();
const inflightCrossMatches = new Map();
const counterpartCache = new Map();
const crossMatchCache = new Map();

// Multi-client guest player profiles ordered for full-song streaming past 1 MiB / 60s.
const GUEST_PLAYER_PROFILES = [
  {
    endpoint:'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    clientId:'101',
    userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    client:{clientName:'VISIONOS',clientVersion:'0.1',osName:'visionOS',osVersion:'1.3.21O771',deviceMake:'Apple',deviceModel:'RealityDevice14,1'},
  },
  {
    endpoint:'https://music.youtube.com/youtubei/v1/player?prettyPrint=false',
    clientId:'101',
    userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    client:{clientName:'VISIONOS',clientVersion:'1.02',osName:'visionOS',osVersion:'26.5.23O471',deviceMake:'Apple',deviceModel:'RealityDevice17,1'},
  },
  {
    endpoint:'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    clientId:'5',
    userAgent:'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
    client:{clientName:'IOS',clientVersion:'20.10.4',deviceMake:'Apple',deviceModel:'iPhone16,2',osName:'iPhone',osVersion:'18.3.2.22D82'},
  },
  {
    endpoint:'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    clientId:'3',
    userAgent:'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
    client:{clientName:'ANDROID',clientVersion:'20.10.38',osName:'Android',osVersion:'14',androidSdkVersion:34},
  },
  {
    endpoint:'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    clientId:'28',
    userAgent:'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    client:{clientName:'ANDROID_VR',clientVersion:'1.65.10',osName:'Android',osVersion:'12L',deviceMake:'Oculus',deviceModel:'Quest 3',androidSdkVersion:32},
  },
];

async function refreshBootstrapFromNetwork() {
  const response = await host.http({url:'https://music.youtube.com/sw.js_data',followRedirects:true,maxBytes:2097152,timeoutMs:8000});
  if (response.status !== 200) throw Error('YouTube Music bootstrap HTTP '+response.status);
  const context = guestMusicContext(response.body);
  if (!context?.client?.clientName || !context.client.clientVersion) throw Error('BOOTSTRAP_UNAVAILABLE');
  const visitorData = extractVisitorData(response.body);
  const result = {context, visitorData};
  await storageSet(BOOTSTRAP_STORAGE_KEY, {...result, savedAt: Date.now()});
  return result;
}

async function bootstrap() {
  if (!bootstrapPromise) bootstrapPromise = (async () => {
    const persisted = await storageGet(BOOTSTRAP_STORAGE_KEY);
    const hasPersisted = persisted?.context?.client?.clientName && persisted.context.client.clientVersion
      && Number(persisted.savedAt) > 0 && (Date.now() - Number(persisted.savedAt)) < PERSIST_TTL_MS;
    if (hasPersisted) {
      const value = {context: persisted.context, visitorData: persisted.visitorData ?? null};
      void refreshBootstrapFromNetwork().then(fresh => {
        bootstrapPromise = Promise.resolve(fresh);
      }).catch(() => {});
      return value;
    }
    return refreshBootstrapFromNetwork();
  })().catch(error => { bootstrapPromise = null; throw error; });
  return bootstrapPromise;
}

async function guestVisitorData(forceWww = false) {
  if (!forceWww && wwwVisitorData && wwwVisitorDataExpires > Date.now()) return wwwVisitorData;
  if (!forceWww) {
    const persisted = await storageGet(VISITOR_STORAGE_KEY);
    if (persisted?.value && Number(persisted.expiresAt) > Date.now()) {
      wwwVisitorData = persisted.value;
      wwwVisitorDataExpires = Number(persisted.expiresAt);
      return wwwVisitorData;
    }
    const config = await bootstrap().catch(() => null);
    return config?.visitorData ?? null;
  }
  try {
    const res = await host.http({url:'https://www.youtube.com/sw.js_data',maxBytes:2097152,timeoutMs:5000});
    if (res.status === 200) {
      const vd = extractVisitorData(res.body);
      if (vd) {
        wwwVisitorData = vd;
        wwwVisitorDataExpires = Date.now() + 10 * 60 * 1000;
        await storageSet(VISITOR_STORAGE_KEY, {value: vd, expiresAt: wwwVisitorDataExpires});
        return vd;
      }
    }
  } catch {
    // Fall back to music bootstrap visitorData
  }
  const config = await bootstrap().catch(() => null);
  return config?.visitorData ?? null;
}

const RETRYABLE_METHODS = new Set(['search', 'browse', 'next', 'player']);

async function api(method, fields, profile = null, sessionCookie = cookie, locale = null) {
  const config = await bootstrap(), context = JSON.parse(JSON.stringify(config.context));
  if (profile) {
    const {clientId,...client} = profile;
    context.client = {...context.client,...client};
  }
  const language = locale?.language ?? await host.settings.get('contentLanguage'), country = locale?.country ?? await host.settings.get('contentCountry');
  if (language) context.client.hl = language;
  if (country) context.client.gl = country;
  const maxAttempts = RETRYABLE_METHODS.has(method) ? 2 : 1;
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await host.http({url:'https://music.youtube.com/youtubei/v1/'+method+'?prettyPrint=false',
        method:'POST',headers:{'Content-Type':'application/json','X-Goog-Api-Format-Version':'1','X-YouTube-Client-Name':profile?.clientId ?? '67',
          'X-YouTube-Client-Version':context.client.clientVersion,Origin:'https://music.youtube.com','X-Origin':'https://music.youtube.com',Referer:'https://music.youtube.com/',
          ...(profile?.userAgent && {'User-Agent':profile.userAgent}),
          ...(sessionCookie && !profile && {Cookie:sessionCookie,Authorization:authorization(sessionCookie),'X-Goog-AuthUser':'0'})},
        body:JSON.stringify({context,...fields}),maxBytes:2097152,timeoutMs:8000});
      if (response.status === 200) return JSON.parse(response.body);
      lastError = Error('YouTube Music '+method+' HTTP '+response.status);
      if (attempt + 1 < maxAttempts && (response.status === 429 || response.status >= 500)) {
        await new Promise(resolve => setTimeout(resolve, 150));
        continue;
      }
      throw lastError;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < maxAttempts && !String(error?.message ?? '').startsWith('YouTube Music '+method+' HTTP ')) {
        await new Promise(resolve => setTimeout(resolve, 150));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

const BOTGUARD_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';

async function mintPoTokens(videoIdValue, visitorDataValue) {
  if (typeof host?.call !== 'function') return null;
  if (Date.now() < poTokenUnavailableUntil) return null;
  const key = String(videoIdValue ?? '') + '|' + String(visitorDataValue ?? '');
  const cached = poTokenCache.get(key);
  if (cached !== undefined) return cached?.failed ? null : cached;
  return dedupe(inflightPoTokens, key, async () => {
    try {
      let timer;
      const res = await Promise.race([
        host.call('attestation.botguard/v1', {
          requestKey: BOTGUARD_REQUEST_KEY,
          contentBinding: videoIdValue,
          sessionBinding: visitorDataValue || undefined,
        }),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), PO_TOKEN_TIMEOUT_MS); }),
      ]).finally(() => clearTimeout(timer));
      if (res && (res.poToken || res.sessionPoToken)) {
        poTokenUnavailableUntil = 0;
        poTokenCache.set(key, res);
        return res;
      }
      poTokenUnavailableUntil = Date.now() + PO_TOKEN_FAILURE_BACKOFF_MS;
      poTokenCache.set(key, {failed: true});
    } catch {
      // Host does not support BotGuard attestation or it failed; back off so playback never stalls
      poTokenUnavailableUntil = Date.now() + PO_TOKEN_FAILURE_BACKOFF_MS;
      poTokenCache.set(key, {failed: true});
    }
    return null;
  });
}

function appendPoToken(url, poToken) {
  if (!url || !poToken || /[?&]pot=/.test(url)) return url;
  return url + (url.includes('?') ? '&' : '?') + 'pot=' + encodeURIComponent(poToken);
}

async function fetchGuestPlayer(id, requireVideo = false, attestation = undefined) {
  await ensureGuestProfileLoaded();
  const config = await bootstrap();
  const language = (await host.settings.get('contentLanguage')) || config.context.client.hl || 'en';
  const country = (await host.settings.get('contentCountry')) || config.context.client.gl || 'US';
  let vd = await guestVisitorData(false);
  const att = attestation !== undefined ? attestation : (await mintPoTokens(id, vd));
  const sessionPot = att?.sessionPoToken || att?.poToken || null;
  let lastValue = null;

  const orderedProfiles = lastWorkingGuestProfile > 0
    ? [GUEST_PLAYER_PROFILES[lastWorkingGuestProfile], ...GUEST_PLAYER_PROFILES.filter((_, i) => i !== lastWorkingGuestProfile)]
    : GUEST_PLAYER_PROFILES;

  for (let attempt = 0; attempt < 2; attempt++) {
    let terminalCount = 0;
    for (let i = 0; i < orderedProfiles.length; i++) {
      const profile = orderedProfiles[i];
      try {
        const client = {...profile.client, hl:language, gl:country, ...(vd ? {visitorData:vd} : {})};
        const reqBody = {
          context:{client, user:{}},
          videoId:id,
          contentCheckOk:true,
          racyCheckOk:true,
          ...(sessionPot ? {serviceIntegrityDimensions:{poToken:sessionPot}} : {}),
        };
        const response = await host.http({
          url: profile.endpoint,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-YouTube-Client-Name': profile.clientId,
            'X-YouTube-Client-Version': profile.client.clientVersion,
            'User-Agent': profile.userAgent,
            ...(vd ? {'X-Goog-Visitor-Id': vd} : {}),
          },
          body: JSON.stringify(reqBody),
          maxBytes: 2097152,
          timeoutMs: 4500,
        });
        if (response.status !== 200) continue;
        const parsed = JSON.parse(response.body);
        lastValue = parsed;
        if (parsed.videoDetails?.videoId && parsed.videoDetails.videoId !== id) continue;
        const ok = requireVideo ? Boolean(selectVideo(parsed, {maxHeight:2160})) : hasDirectPlayableAudio(parsed);
        if (ok) {
          const workingIndex = GUEST_PLAYER_PROFILES.indexOf(profile);
          if (workingIndex !== lastWorkingGuestProfile) {
            lastWorkingGuestProfile = workingIndex;
            void storageSet(GUEST_PROFILE_STORAGE_KEY, {index: workingIndex, savedAt: Date.now()});
          }
          return parsed;
        }
        const status = parsed.playabilityStatus?.status;
        if (status === 'ERROR' || status === 'UNPLAYABLE' || status === 'LOGIN_REQUIRED') {
          terminalCount++;
        }
      } catch {
        // Try next profile
      }
    }
    if (attempt === 0 && terminalCount < orderedProfiles.length) {
      // Rotate visitorData once and retry in case the previous edge egress IP or token was rate-limited
      wwwVisitorData = null;
      wwwVisitorDataExpires = 0;
      vd = await guestVisitorData(true);
    } else {
      break;
    }
  }
  return lastValue;
}

async function player(id, {requireVideo = false, attestation = null} = {}) {
  const cache = requireVideo ? videoPlayers : players;
  const inflight = requireVideo ? inflightVideoPlayers : inflightPlayers;
  const existing = cache.get(id);
  if (existing !== undefined) return existing;
  return dedupe(inflight, id, async () => {
    let value = null;
    if (!cookie) {
      const guest = await fetchGuestPlayer(id, requireVideo, attestation);
      if (guest) {
        const guestOk = requireVideo ? Boolean(selectVideo(guest, {maxHeight:2160})) : hasDirectPlayableAudio(guest);
        if (guestOk) value = guest;
      }
    }
    if (!value) {
      const fields = {
        videoId:id,
        contentCheckOk:true,
        racyCheckOk:true,
        ...(attestation?.sessionPoToken ? {serviceIntegrityDimensions:{poToken:attestation.sessionPoToken}} : {}),
      };
      value = await api('player',fields);
      const ready = requireVideo
        ? Boolean(selectVideo(value, {maxHeight:2160}))
        : hasDirectPlayableAudio(value);
      if (!ready && cookie) {
        const guest = await fetchGuestPlayer(id, requireVideo, attestation);
        if (guest && (requireVideo ? Boolean(selectVideo(guest, {maxHeight:2160})) : hasDirectPlayableAudio(guest))) {
          value = guest;
        }
      }
    }
    if (value.videoDetails?.videoId && value.videoDetails.videoId !== id) throw Error('PLAYER_ID_MISMATCH');
    const cacheable = requireVideo ? Boolean(selectVideo(value, {maxHeight:2160})) : hasDirectPlayableAudio(value);
    if (cacheable) cache.set(id, value);
    return value;
  });
}

async function decipherPlan(value) {
  let path = value.assets?.js;
  if (!path && videoId({canonicalId:value.videoDetails?.videoId})) {
    const response = await host.http({url:'https://www.youtube-nocookie.com/embed/'+value.videoDetails.videoId,maxBytes:2097152,timeoutMs:10000});
    if (response.status === 200) path = jsonValue(response.body,'jsUrl');
  }
  if (typeof path !== 'string') return null;
  const url = path.startsWith('/') ? 'https://www.youtube.com'+path : path;
  if (!/^https:\/\/(?:music\.|www\.)?youtube\.com\/s\/player\//.test(url)) return null;
  if (!playerScriptPromise || playerScriptUrl !== url) {
    playerScriptUrl = url;
    playerScriptPromise = (async () => {
      const response = await host.http({url,maxBytes:2097152,timeoutMs:10000});
      return response.status === 200 ? signaturePlan(response.body) : null;
    })().catch(() => { playerScriptPromise = null; playerScriptUrl = null; return null; });
  }
  return playerScriptPromise;
}

async function browse(id, type) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,240}$/.test(id)) return null;
  if (type === 'album' || type === 'artist') {
    const cKey = (cookie ? 'auth:' : 'guest:') + type + ':' + id;
    const cached = catalogCache.get(cKey);
    if (cached !== undefined) return cached;
    return dedupe(inflightCatalog, cKey, async () => {
      const session = cookie;
      const result = page(await api('browse', {browseId: id}, null, session), id, type);
      if (result && cookie === session) catalogCache.set(cKey, result);
      return result;
    });
  }
  const browseId = type === 'playlist' && !id.startsWith('VL') ? 'VL'+id : id;
  const session=cookie, first=await api('browse',{browseId},null,session);
  if (type !== 'playlist') return page(first,id,type);
  const songs=playlistPage(first), result=page(first,id,type,songs);
  if (!result) return null;
  let next=songs.next;
  const seen=new Set();
  while (next && result.tracks.length<10000 && !seen.has(next)) {
    if (cookie!==session) throw Error('ACCOUNT_CHANGED');
    seen.add(next);
    const more=playlistPage(await api('browse',{continuation:next},null,session));
    result.tracks.push(...more.tracks.slice(0,10000-result.tracks.length));
    next=more.next;
  }
  if (cookie!==session) throw Error('ACCOUNT_CHANGED');
  return result;
}

function trackVideoId(track) {
  if (!track || typeof track !== 'object') return null;
  return videoId({
    canonicalId: track.providerTrackId ?? track.id,
    identifiers: track.extras ?? track.identifiers ?? {},
  });
}

async function resolveMusicVideoId(track) {
  const sourceId = trackVideoId(track);
  if (sourceId && isVideoMusicType(track?.extras?.musicVideoType)) return sourceId;
  const key = JSON.stringify([sourceId, track?.title ?? '', track?.artist ?? '', track?.duration ?? track?.durationMs ?? 0]);
  const cached = counterpartCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  let resolved = null;
  if (sourceId) {
    try {
      const nextRes = await api('next', {videoId:sourceId, playlistId:'RDAMVM'+sourceId});
      resolved = counterpartVideoId(nextRes, sourceId);
    } catch {}
    if (!resolved) {
      try {
        const nextRes = await api('next', {videoId:sourceId});
        resolved = counterpartVideoId(nextRes, sourceId);
      } catch {}
    }
  }
  if (!resolved && track?.title) {
    try {
      const q = [track.title, track.artist].filter(Boolean).join(' ');
      const searchRes = await api('search', {query:q, params:'EgWKAQIQAWoKEAMQBBAJEAoQBQ%3D%3D'});
      resolved = selectMusicVideoCandidate(track, search(searchRes, 15).tracks, sourceId);
    } catch {}
  }
  counterpartCache.set(key, {value:resolved, expires:Date.now() + (resolved ? 300000 : 60000)});
  while (counterpartCache.size > 32) counterpartCache.delete(counterpartCache.keys().next().value);
  return resolved;
}

const YTM_VERSION_TAG_RE = /\b(remix|live|acoustic|instrumental|karaoke|sped up|slowed|nightcore|cover)\b/g;
const YTM_NOISE_RE = /(?:\s*[-–—|]\s*|\s+)(?:official(?:\s+music)?\s+(?:audio|video)|lyric(?:s)?(?:\s+video)?|visuali[sz]er|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|from\s+["“'].+["”']|original\s+motion\s+picture\s+soundtrack|(?:explicit|clean)(?:\s+version)?|(?:deluxe|expanded|special|anniversary|collector'?s?)\s+edition|bonus\s+track|album\s+version|single\s+version)\s*$/i;
const YTM_EDITION_INNER_RE = /^(?:explicit|clean|explicit\s+version|clean\s+version|(?:deluxe|expanded|special|anniversary|standard|collector'?s?)\s*(?:edition|version)?|bonus\s+track|album\s+version|single\s+version|original\s+soundtrack|original\s+motion\s+picture\s+soundtrack|soundtrack|ost|remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+remaster(?:ed)?)$/i;
const YTM_FEAT_RE = /\b(?:feat\.?|ft\.?|featuring|prod\.?)\s+.*$/i;
const YTM_ARTIST_SPLIT_RE = /\s*(?:,|;|\/|&|\+|×|\s+x\s+|\s+and\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+)\s*/i;

function normalizeMatchText(value) {
  return String(value ?? '')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function cleanMatchTitle(value) {
  return String(value ?? '')
    .replace(/\(([^)]*)\)|\[([^]]*)]|（([^）]*)）|【([^】]*)】/g, (full, a, b, c, d) => {
      const inner = (a || b || c || d || '').trim();
      return (YTM_NOISE_RE.test(' ' + inner) || YTM_EDITION_INNER_RE.test(inner) || YTM_FEAT_RE.test(inner) || /^from\s+/i.test(inner) || /soundtrack/i.test(inner)) ? ' ' : full;
    })
    .replace(YTM_NOISE_RE, ' ')
    .replace(YTM_FEAT_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitArtistCredits(raw) {
  return String(raw ?? '').replace(/\s*-\s*Topic\s*$/i, '').split(YTM_ARTIST_SPLIT_RE).map(normalizeMatchText).filter(Boolean);
}

function extractMatchVersionTags(value) {
  const norm = normalizeMatchText(value);
  const tags = [];
  let m;
  YTM_VERSION_TAG_RE.lastIndex = 0;
  while ((m = YTM_VERSION_TAG_RE.exec(norm)) !== null) {
    if (!tags.includes(m[1])) tags.push(m[1]);
  }
  return tags;
}

function bigramDice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const c = counts.get(g) ?? 0;
    if (c > 0) { overlap++; counts.set(g, c - 1); }
  }
  return (2 * overlap) / ((a.length - 1) + (b.length - 1));
}

function scoreCrossMatch(wantedTitle, wantedArtist, wantedDurMs, candidate) {
  const wt = normalizeMatchText(cleanMatchTitle(wantedTitle));
  const ct = normalizeMatchText(cleanMatchTitle(candidate?.title));
  if (!wt || !ct) return 0;

  let score = 0;
  if (wt === ct) score += 60;
  else if ((` ${ct} `).includes(` ${wt} `) || (` ${wt} `).includes(` ${ct} `)) score += 45;
  else {
    const wTokens = wt.split(' ').filter(Boolean);
    const cSet = new Set(ct.split(' ').filter(Boolean));
    const shared = wTokens.filter(t => cSet.has(t)).length;
    const tokenRatio = wTokens.length ? shared / Math.max(wTokens.length, cSet.size) : 0;
    const dice = bigramDice(wt, ct);
    const sim = Math.max(tokenRatio, dice);
    if (sim < 0.6) return 0;
    score += Math.round(48 * sim);
  }

  const wCredits = splitArtistCredits(wantedArtist);
  const cCredits = splitArtistCredits(candidate?.artist);
  if (wCredits.length && cCredits.length) {
    const wa = normalizeMatchText(String(wantedArtist ?? '').replace(/\s*-\s*Topic\s*$/i, ''));
    const ca = normalizeMatchText(String(candidate?.artist ?? '').replace(/\s*-\s*Topic\s*$/i, ''));
    if (wa === ca) score += 40;
    else if (wCredits.some(w => cCredits.some(c => c === w || c.includes(w) || w.includes(c)))) score += 32;
    else {
      const dice = bigramDice(wCredits[0], cCredits[0]);
      if (dice >= 0.65) score += Math.round(28 * dice);
    }
  }

  const wVers = extractMatchVersionTags(wantedTitle);
  const cVers = extractMatchVersionTags(candidate?.title);
  if (wVers.some(t => !cVers.includes(t)) || cVers.some(t => !wVers.includes(t))) {
    return 0;
  }

  const rawCDur = Number(candidate?.duration ?? candidate?.durationMs ?? 0) || 0;
  const cDurMs = rawCDur > 0 && rawCDur < 10000 ? rawCDur * 1000 : rawCDur;
  if (wantedDurMs > 0 && cDurMs > 0) {
    const diff = Math.abs(wantedDurMs - cDurMs);
    if (diff > 25000 && diff / wantedDurMs > 0.2) return 0;
    if (diff <= 3000) score += 15;
    else if (diff <= 7000) score += 10;
    else if (diff <= 15000) score += 5;
  }

  return score;
}

async function resolveCrossProviderVideoId(request) {
  let loaded = null;
  if (typeof host?.track === 'function') {
    try { loaded = await host.track(request?.identity); } catch { loaded = null; }
  }
  const meta = request?.configuration?.track ?? request?.track ?? loaded ?? request?.configuration;
  const ids = request?.identity?.identifiers ?? {};
  const title = String(meta?.title ?? ids.title ?? '').trim();
  const artist = String(meta?.artist ?? ids.artist ?? '').trim();
  const rawDur = Number(meta?.durationMillis ?? meta?.durationMs ?? meta?.duration ?? ids.durationMillis ?? ids.durationMs ?? 0) || 0;
  const durationMs = rawDur > 0 && rawDur < 10000 ? rawDur * 1000 : rawDur;
  if (!title) return null;

  const cleanTitle = cleanMatchTitle(title) || title;
  const primaryArtist = String(artist).replace(/\s*-\s*Topic\s*$/i, '').split(YTM_ARTIST_SPLIT_RE)[0]?.trim() ?? '';
  const key = `${normalizeMatchText(cleanTitle)}|${normalizeMatchText(primaryArtist || artist)}|${Math.round(durationMs / 1000)}`;
  const cached = crossMatchCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  return dedupe(inflightCrossMatches, key, async () => {
    const queries = [...new Set([
      [cleanTitle, primaryArtist].filter(Boolean).join(' ').trim(),
      [title, artist].filter(Boolean).join(' ').trim(),
    ].filter(Boolean))];
    let matched = null;
    for (const q of queries) {
      let candidates = [];
      try {
        const songRes = search(await api('search', {query: q, params: SONGS_SEARCH_PARAMS}), 10);
        candidates = songRes?.tracks ?? [];
      } catch {}
      if (!candidates.length) {
        try {
          const fallbackRes = await searchWithFallback(q, 10);
          candidates = fallbackRes?.tracks ?? [];
        } catch {}
      }
      let bestScore = -1;
      for (const candidate of candidates) {
        const score = scoreCrossMatch(title, artist, durationMs, candidate);
        if (score <= 0) continue;
        const rawCDur = Number(candidate?.duration ?? candidate?.durationMs ?? 0) || 0;
        const cDurMs = rawCDur > 0 && rawCDur < 10000 ? rawCDur * 1000 : rawCDur;
        const tightDur = durationMs > 0 && cDurMs > 0 && Math.abs(durationMs - cDurMs) <= 5000;
        const threshold = tightDur ? 50 : 55;
        if (score >= threshold && score > bestScore) {
          const cid = trackVideoId(candidate);
          if (cid) {
            bestScore = score;
            matched = cid;
          }
        }
      }
      if (matched) break;
    }

    crossMatchCache.set(key, {value: matched, expires: Date.now() + (matched ? 20 * 60 * 1000 : 15 * 1000)});
    while (crossMatchCache.size > 200) crossMatchCache.delete(crossMatchCache.keys().next().value);
    return matched;
  });
}

const LIBRARY_CATEGORIES=['FEmusic_liked_videos','FEmusic_liked_albums','FEmusic_library_corpus_artists','FEmusic_liked_playlists'];
async function fetchLibraryPage(request, session, categories, prefix) {
  let cursor={section:0};
  if (request.continuation != null) {
    if (typeof request.continuation!=='string' || !request.continuation.startsWith(prefix) || request.continuation.length>16384) throw Error('INVALID_CONTINUATION');
    cursor=JSON.parse(request.continuation.slice(prefix.length));
    if (!Number.isInteger(cursor.section) || cursor.section<0 || cursor.section>=categories.length ||
      (cursor.token!=null && (typeof cursor.token!=='string' || !cursor.token.trim()))) throw Error('INVALID_CONTINUATION');
  }
  let result;
  try {
    result=library(await api('browse',cursor.token ? {continuation:cursor.token} : {browseId:categories[cursor.section]},null,session,request),request.likedSongsOnly);
  } catch (error) {
    if (cookie!==session) throw Error('ACCOUNT_CHANGED');
    result={items:[],complete:false};
  }
  if (cookie!==session) throw Error('ACCOUNT_CHANGED');
  const next=result.continuation ? {section:cursor.section,token:result.continuation}
    : cursor.section+1<categories.length ? {section:cursor.section+1} : null;
  const items=request.likedSongsOnly ? result.items.map(item => item.track
    ? {...item,track:{...item.track,extras:{...item.track.extras,likeStatus:'LIKE'}}} : item) : result.items;
  const pageResult = {...result,items,continuation:next ? prefix+JSON.stringify(next) : null};
  if (request.continuation == null && pageResult.complete && pageResult.items.length > 0 && cookie === session) {
    await storageSet(libraryStorageKey(session, Boolean(request.likedSongsOnly)), {
      items: pageResult.items, continuation: pageResult.continuation, complete: pageResult.complete, savedAt: Date.now()
    });
  }
  return pageResult;
}

async function accountLibrary(request) {
  const session=cookie;
  if (!session) return {items:[],complete:true};
  const categories=request.likedSongsOnly ? ['VLLM'] : LIBRARY_CATEGORIES;
  const prefix=request.likedSongsOnly ? 'ytm-likes:' : 'ytm-library:';
  if (request.continuation == null) {
    const lKey = libraryStorageKey(session, Boolean(request.likedSongsOnly));
    const persisted = await storageGet(lKey);
    const hasSnapshot = Array.isArray(persisted?.items) && persisted.items.length > 0
      && Number(persisted.savedAt) > 0 && (Date.now() - Number(persisted.savedAt)) < PERSIST_TTL_MS;
    if (hasSnapshot && !librarySnapshotServedKeys.has(lKey)) {
      librarySnapshotServedKeys.add(lKey);
      void fetchLibraryPage(request, session, categories, prefix).catch(() => {});
      return {items: persisted.items, continuation: persisted.continuation ?? null, complete: Boolean(persisted.complete)};
    }
    librarySnapshotServedKeys.add(lKey);
  }
  return fetchLibraryPage(request, session, categories, prefix);
}

function decodeJsSingleQuoted(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[++i];
      if (next === 'x' && i + 2 < raw.length) {
        out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 3), 16));
        i += 2;
      } else if (next === 'u' && i + 4 < raw.length) {
        out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
        i += 4;
      } else if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
    } else {
      out += raw[i];
    }
  }
  return out;
}

async function searchWithFallback(query, limit) {
  const key = (cookie ? 'auth:' : 'guest:') + String(limit ?? '') + ':' + query.toLowerCase();
  const cached = searchCache.get(key);
  if (cached !== undefined) return cached;
  return dedupe(inflightSearches, key, async () => {
    let result;
    try {
      result = search(await api('search', {query}), limit);
    } catch (err) {
      const res = await host.http({
        url: 'https://music.youtube.com/search?q=' + encodeURIComponent(query),
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          ...(cookie ? {Cookie: cookie} : {}),
        },
        maxBytes: 2097152,
        timeoutMs: 8000,
      });
      if (res.status === 200) {
        const re = /initialData\.push\(\{path:\s*'((?:\\.|[^'\\])*)'[\s\S]*?data:\s*'((?:\\.|[^'\\])*)'/g;
        let m;
        while ((m = re.exec(res.body)) !== null) {
          const path = decodeJsSingleQuoted(m[1]);
          if (path === '/search' || path.startsWith('/search')) {
            result = search(JSON.parse(decodeJsSingleQuoted(m[2])), limit);
            break;
          }
        }
      }
      if (!result) throw err;
    }
    searchCache.set(key, result);
    return result;
  });
}

globalThis.plugin = {
  async init(context) {
    host = context;
    host.login({
      request: async () => loginRequest,
      ui: async () => loginUi,
      login: async credentials => {
        const candidate = validateCookie(credentials?.values?.cookie);
        const name = accountName(await api('account/account_menu',{},null,candidate));
        if (!name) throw Error('ACCOUNT_VERIFICATION_FAILED');
        cookie = candidate;
        players.clear();
        videoPlayers.clear();
        searchCache.clear();
        catalogCache.clear();
        poTokenCache.clear();
        inflightPlayers.clear();
        inflightVideoPlayers.clear();
        inflightSearches.clear();
        inflightCatalog.clear();
        inflightPoTokens.clear();
        homeSnapshotServedKeys.clear();
        librarySnapshotServedKeys.clear();
        const state = {loggedIn:true,accountName:name};
        host.loginState(state);
        return state;
      },
      logout: async () => {
        cookie=null;
        players.clear();
        videoPlayers.clear();
        searchCache.clear();
        catalogCache.clear();
        poTokenCache.clear();
        inflightPlayers.clear();
        inflightVideoPlayers.clear();
        inflightSearches.clear();
        inflightCatalog.clear();
        inflightPoTokens.clear();
        homeSnapshotServedKeys.clear();
        librarySnapshotServedKeys.clear();
        await storageRemove(libraryStorageKey('auth', false));
        await storageRemove(libraryStorageKey('auth', true));
        host.loginState({loggedIn:false});
      }
    });
    host.home(async request => {
      const session = cookie;
      const isInitial = !request.continuation;
      const hKey = isInitial ? homeStorageKey(session, request) : null;
      const fetchLiveHome = async () => {
        const response = await api('browse',request.continuation ? {continuation:request.continuation} : {browseId:'FEmusic_home'},null,session,request);
        if (cookie !== session) throw Error('ACCOUNT_CHANGED');
        const pageResult = {shelves:home(response),continuation:homeContinuation(response)};
        if (isInitial && pageResult.shelves.length > 0 && cookie === session) {
          await storageSet(hKey, {...pageResult, savedAt: Date.now()});
        }
        return pageResult;
      };
      if (isInitial) {
        const persisted = await storageGet(hKey);
        const hasSnapshot = Array.isArray(persisted?.shelves) && persisted.shelves.length > 0
          && Number(persisted.savedAt) > 0 && (Date.now() - Number(persisted.savedAt)) < PERSIST_TTL_MS;
        if (hasSnapshot && !homeSnapshotServedKeys.has(hKey)) {
          homeSnapshotServedKeys.add(hKey);
          void fetchLiveHome().catch(() => {});
          return {shelves: persisted.shelves, continuation: persisted.continuation ?? null};
        }
        homeSnapshotServedKeys.add(hKey);
        try {
          return await fetchLiveHome();
        } catch (error) {
          if (hasSnapshot) return {shelves: persisted.shelves, continuation: persisted.continuation ?? null};
          throw error;
        }
      }
      return fetchLiveHome();
    });
    host.search('youtube-music.search',async request => String(request.query ?? '').trim()
      ? searchWithFallback(String(request.query).trim(), request.limit) : {tracks:[]});
    host.catalog('youtube-music.catalog',{
      album:id => browse(id,'album'),artist:id => browse(id,'artist'),playlist:id => browse(id,'playlist'),
      library:accountLibrary,
      supportsLikedSongs:true,
      setSongVote:async request => {
        const id=videoId({canonicalId:request.trackId}), session=cookie;
        if (!id || !session) return false;
        if (!['LIKE','DISLIKE','INDIFFERENT'].includes(request.vote)) throw Error('INVALID_VOTE');
        const method={LIKE:'like/like',DISLIKE:'like/dislike',INDIFFERENT:'like/removelike'}[request.vote];
        const response=await api(method,{target:{videoId:id}},null,session);
        if (cookie!==session) throw Error('ACCOUNT_CHANGED');
        return !response.error && response.responseContext?.mainAppWebResponseContext?.loggedOut!==true;
      },
      recommendations:async request => {
        const id = videoId(request.identity);
        if (!id) return {tracks:[]};
        if (request.continuation != null && (typeof request.continuation !== 'string' || request.continuation.length > 16384)) throw Error('INVALID_CONTINUATION');
        const session = cookie;
        const max = Math.max(1,Math.min(Number(request.limit) || 100,100));
        let response = {tracks:[],continuation:null};
        if (request.continuation) {
          try {
            response = radio(await api('next',{continuation:request.continuation},null,session));
          } catch {}
        }
        if (!response.tracks.length) {
          response = radio(await api('next',{videoId:id,playlistId:'RDAMVM'+id},null,session));
        }
        if (!response.tracks.length) {
          response = radio(await api('next',{videoId:id,playlistId:'RD'+id},null,session));
        }
        if (cookie !== session) throw Error('ACCOUNT_CHANGED');
        return {...response,tracks:response.tracks.slice(0,max)};
      }
    });
    host.metadataSource('youtube-music.metadata',async request => {
      const id = videoId(request.identity);
      if (!id) return null;
      const details = (await player(id)).videoDetails;
      if (!details || details.videoId !== id) return null;
      const fields = {};
      if (typeof details.title === 'string' && details.title.trim()) fields.title = details.title;
      if (typeof details.author === 'string' && details.author.trim()) fields.artist = details.author;
      const duration = Number(details.lengthSeconds)*1000;
      if (Number.isSafeInteger(duration) && duration > 0) fields.duration = duration;
      if (!Object.keys(fields).length) return null;
      return {identity:{...request.identity,identifiers:{...request.identity.identifiers,youtube:id}},
        fields,confidence:1};
    });
    host.audioSource('youtube-music.audio',{transports:['RANGE_HTTP']},async request => {
      let id = videoId(request.identity);
      if (!id) id = await resolveCrossProviderVideoId(request);
      if (!id) return {error:{code:'IDENTITY_REQUIRED'}};
      if (!await host.settings.get('audioEnabled')) return {error:{code:'AUDIO_DISABLED'}};
      if (request.quality?.lossless) return {error:{code:'LOSSLESS_UNAVAILABLE'}};
      const cachedPlayer = players.get(id);
      const att = cachedPlayer !== undefined ? null : await mintPoTokens(id, wwwVisitorData);
      let value = cachedPlayer !== undefined ? cachedPlayer : await player(id, {attestation:att});
      let result = selectAudio(value,request.quality);
      if (cachedPlayer !== undefined && result.error?.code === 'STREAM_EXPIRED') {
        players.delete(id);
        const freshAtt = await mintPoTokens(id, wwwVisitorData);
        value = await player(id, {attestation:freshAtt});
        result = selectAudio(value,request.quality);
      }
      if (result.error?.code === 'SIGNATURE_TRANSFORM_UNAVAILABLE') {
        result = selectAudio(value,request.quality,await decipherPlan(value));
      }
      if (result.stream?.locator && att?.poToken) {
        result = {
          ...result,
          stream: {
            ...result.stream,
            locator: appendPoToken(result.stream.locator, att.poToken),
            attributes: {...(result.stream.attributes ?? {}), poToken: att.coldStart ? 'cold-start' : 'botguard'},
          },
        };
      }
      return result;
    });
    if (typeof host.lyrics === 'function') {
      host.lyrics('youtube-music.lyrics', async request => {
        const id = videoId(request?.identity);
        if (!id) return null;
        const nextRes = await api('next', {videoId:id});
        const browseId = lyricsBrowseId(nextRes);
        if (!browseId) return null;
        const browseRes = await api('browse', {browseId});
        return parseLyricsPage(browseRes);
      });
    }
    if (typeof host.service === 'function') {
      const canvasHandler = async request => {
        if ((await host.settings.get('canvasEnabled')) === false) return {};
        const track = request?.track ?? (typeof host.playerState === 'function' ? host.playerState()?.currentTrack : null);
        if (!track) return {};
        const vid = await resolveMusicVideoId(track);
        if (!vid) return {};
        const maxHeight = Math.max(144, Math.min(Number(request?.maxHeight) || 720, 1080));
        const att = await mintPoTokens(vid, wwwVisitorData);
        const pData = await player(vid, {requireVideo:true, attestation:att});
        const video = selectVideo(pData, {maxHeight});
        if (!video?.url) return {};
        return {...video, url: appendPoToken(video.url, att?.poToken), videoId:vid, source:'youtube_music_video'};
      };
      host.service('artwork.video-canvas/v1', canvasHandler);
      host.service('youtube-music.canvas/v1', canvasHandler);

      host.service('playback.video/v1', async request => {
        if ((await host.settings.get('videoEnabled')) === false) return {};
        const track = request?.track ?? (typeof host.playerState === 'function' ? host.playerState()?.currentTrack : null);
        if (!track) return {};
        const useCanvasMatch = (await host.settings.get('canvasEnabled')) !== false;
        const vid = (useCanvasMatch ? await resolveMusicVideoId(track) : null) ?? trackVideoId(track);
        if (!vid) return {};
        const allow4k = (await host.settings.get('video4k')) !== false;
        const cap = allow4k ? 2160 : 1080;
        const requested = Number(request?.maxHeight);
        const effectiveMax = Number.isFinite(requested) && requested >= 144 ? Math.min(requested, cap) : cap;
        const att = await mintPoTokens(vid, wwwVisitorData);
        const pData = await player(vid, {requireVideo:true, attestation:att});
        const video = selectVideo(pData, {maxHeight:effectiveMax, preferredCodecs:request?.preferredCodecs});
        if (!video?.url) return {};
        const variants = Array.isArray(video.variants)
          ? video.variants.map(v => ({...v, url: appendPoToken(v.url, att?.poToken)}))
          : undefined;
        return {...video, url: appendPoToken(video.url, att?.poToken), ...(variants ? {variants} : {}), videoId:vid};
      });

      host.service('catalog.artist-metadata/v1', async request => {
        const id = request?.id;
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,240}$/.test(id)) return {};
        const root = await api('browse', {browseId:id});
        return artistMetadata(root);
      });
    }
  },
  dispose() {
    cookie = null;
    lastWorkingGuestProfile = 0;
    guestProfileLoaded = false;
    poTokenUnavailableUntil = 0;
    homeSnapshotServedKeys.clear();
    librarySnapshotServedKeys.clear();
    players.clear();
    videoPlayers.clear();
    searchCache.clear();
    catalogCache.clear();
    poTokenCache.clear();
    inflightPlayers.clear();
    inflightVideoPlayers.clear();
    inflightSearches.clear();
    inflightCatalog.clear();
    inflightPoTokens.clear();
    inflightCrossMatches.clear();
    counterpartCache.clear();
    crossMatchCache.clear();
    bootstrapPromise = null;
    playerScriptPromise = null;
    playerScriptUrl = null;
    wwwVisitorData = null;
    wwwVisitorDataExpires = 0;
    host = null;
  }
};
