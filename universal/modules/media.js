/* MetroFuse contributors, GPL-3.0. See SOURCE. */
const failure = code => ({error:{code}});

export function extractVisitorData(source) {
  if (typeof source !== 'string') return null;
  const match = /"(Cg[A-Za-z0-9_%-]{16,})"/.exec(source);
  return match ? match[1] : null;
}

export function guestMusicContext(source) {
  let response;
  try { response = JSON.parse(source.slice(source.indexOf('['))); } catch (_) { return null; }
  const pending = [response];
  while (pending.length) {
    const value = pending.pop();
    if (!Array.isArray(value)) continue;
    // Public sw.js_data client tuples carry locale, numeric client profile and version.
    if (value[15] === 67 && typeof value[16] === 'string' && /^1\.\d{8}\.\d{2}\.\d{2}$/.test(value[16])
      && typeof value[0] === 'string' && typeof value[1] === 'string') {
      return {client:{clientName:'WEB_REMIX',clientVersion:value[16],hl:value[0],gl:value[1]},user:{}};
    }
    pending.push(...value);
  }
  return null;
}

export function queryParameters(value) {
  const result = {};
  for (const part of String(value ?? '').split('&')) {
    const split = part.indexOf('='), key = split < 0 ? part : part.slice(0,split), text = split < 0 ? '' : part.slice(split+1);
    try { result[decodeURIComponent(key.replace(/\+/g,' '))] = decodeURIComponent(text.replace(/\+/g,' ')); }
    catch (_) { return null; }
  }
  return result;
}

export function jsonValue(source, key) {
  const match = new RegExp('"'+key+'"\\s*:\\s*').exec(source);
  if (!match) return null;
  const start = match.index+match[0].length;
  let end = start, depth = 0, quoted = false, escaped = false;
  for (; end < source.length; end++) {
    const character = source[end];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') { quoted = false; if (depth === 0) { end++; break; } }
    } else if (character === '"') quoted = true;
    else if (character === '{' || character === '[') depth++;
    else if (character === '}' || character === ']') { if (--depth <= 0) { end++; break; } }
    else if (depth === 0 && (character === ',' || character === ')')) break;
  }
  try { return JSON.parse(source.slice(start,end)); } catch (_) { return null; }
}

// Interpret only the well-known array signature operations. Unknown player code
// is rejected rather than evaluated as arbitrary downloaded JavaScript.
export function signaturePlan(source) {
  const candidates = [...source.matchAll(/function\(([A-Za-z_$][\w$]*)\)\{\1=\1\.split\(""\);([^{}]+?)return \1\.join\(""\)\}/g)];
  const plans = [];
  for (const candidate of candidates) {
    const argument = candidate[1], body = candidate[2], plan = [];
    let valid = true;
    for (const statement of body.split(';').map(value => value.trim()).filter(Boolean)) {
      const call = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)(?:,(\d+))?\)$/.exec(statement);
      if (!call || call[3] !== argument) { valid = false; break; }
      const object = new RegExp('(?:var\\s+)?'+call[1].replace(/\$/g,'\\$')+'=\\{([\\s\\S]*?)\\};').exec(source);
      const helper = object && new RegExp('(?:^|,)'+call[2].replace(/\$/g,'\\$')+':function\\(([^)]*)\\)\\{([^}]*)\\}').exec(object[1]);
      if (!helper) { valid = false; break; }
      const parameters = helper[1].split(','), code = helper[2].replace(/\s+/g,'');
      const first = parameters[0], second = parameters[1];
      const escapedFirst = first.replace(/\$/g,'\\$'), escapedSecond = second?.replace(/\$/g,'\\$');
      if (code === first+'.reverse()' || code === first+'.reverse();') plan.push(['reverse',0]);
      else if (code === first+'.splice(0,'+second+')' || code === first+'.splice(0,'+second+');') plan.push(['splice',Number(call[4])]);
      else if (second && new RegExp('^var([\\w$]+)='+escapedFirst+'\\[0\\];'+escapedFirst+'\\[0\\]='+escapedFirst+'\\['+escapedSecond+'%'+escapedFirst+'\\.length\\];'+escapedFirst+'\\['+escapedSecond+'(?:%'+escapedFirst+'\\.length)?\\]=\\1;?$').test(code)) plan.push(['swap',Number(call[4])]);
      else { valid = false; break; }
      if (plan.some(value => !Number.isSafeInteger(value[1]))) { valid = false; break; }
    }
    if (valid && plan.length) plans.push(plan);
  }
  return plans.length === 1 ? plans[0] : null;
}

export function decipherSignature(value, plan) {
  if (typeof value !== 'string' || !value.length || value.length > 10000 || !plan) return null;
  const parts = value.split('');
  for (const [operation,count] of plan) {
    if (operation === 'reverse') parts.reverse();
    else if (operation === 'splice') parts.splice(0,count);
    else if (operation === 'swap' && parts.length) { const index = count%parts.length, first = parts[0]; parts[0] = parts[index]; parts[index] = first; }
    else return null;
  }
  return parts.join('') || null;
}

function resolveLocator(format, plan) {
  let locator = format.url;
  if (!locator && (format.signatureCipher || format.cipher)) {
    const cipher = queryParameters(format.signatureCipher ?? format.cipher);
    if (!cipher?.url) return {error:'INVALID_STREAM_CIPHER'};
    const signature = cipher.sig ?? cipher.signature ?? decipherSignature(cipher.s,plan);
    if (!signature) return {error:'SIGNATURE_TRANSFORM_UNAVAILABLE'};
    locator = cipher.url+(cipher.url.includes('?') ? '&' : '?')+encodeURIComponent(cipher.sp || 'signature')+'='+encodeURIComponent(signature);
  }
  if (typeof locator !== 'string' || !/^https:\/\/[^/?#]+\.googlevideo\.com\//.test(locator)) return {error:'INVALID_STREAM_URL'};
  const parameters = queryParameters(locator.split('?')[1] ?? '');
  if (parameters?.n) return {error:'N_TRANSFORM_UNAVAILABLE'};
  const expiry = Number(parameters?.expire)*1000;
  if (expiry && expiry <= Date.now()+20000) return {error:'STREAM_EXPIRED'};
  return {locator,expiry:Number.isSafeInteger(expiry) && expiry > 0 ? expiry : null};
}

export function hasDirectPlayableAudio(player) {
  if (player?.playabilityStatus?.status !== 'OK') return false;
  return (player.streamingData?.adaptiveFormats ?? []).some(format =>
    /^audio\//.test(format.mimeType ?? '') && !format.drmFamilies && !format.drmTrackType &&
    typeof format.url === 'string' && /^https:\/\/[^/?#]+\.googlevideo\.com\//.test(format.url) && !/[?&]n=/.test(format.url));
}

export function selectAudio(player, quality = {}, plan = null) {
  if (quality.lossless) return failure('LOSSLESS_UNAVAILABLE');
  if (player?.playabilityStatus?.status !== 'OK') return failure('YOUTUBE_'+String(player?.playabilityStatus?.status ?? 'UNAVAILABLE').replace(/[^A-Z_]/g,''));
  const formats = (player.streamingData?.adaptiveFormats ?? []).filter(format =>
    /^audio\//.test(format.mimeType ?? '') && !format.drmFamilies && !format.drmTrackType);
  const candidates = formats.filter(format => {
    const bitrate = Number(format.averageBitrate ?? format.bitrate);
    return (!quality.maxBitrate || (bitrate > 0 && bitrate <= quality.maxBitrate))
      && (quality.preset !== 'MP4' || /^audio\/mp4/.test(format.mimeType));
  }).sort((first,second) => {
    const preferences = quality.preferredCodecs ?? [];
    const rank = format => { const index = preferences.findIndex(codec => format.mimeType?.includes(codec)); return index < 0 ? preferences.length : index; };
    return rank(first)-rank(second) || (quality.preset === 'LOW' ? 1 : -1)*(Number(first.averageBitrate ?? first.bitrate ?? 0)-Number(second.averageBitrate ?? second.bitrate ?? 0));
  });
  let reason = candidates.length ? 'STREAM_UNAVAILABLE' : (formats.length ? 'FORMAT_UNAVAILABLE' : 'STREAM_UNAVAILABLE');
  for (const format of candidates) {
    const resolved = resolveLocator(format, plan);
    if (resolved.error) { reason = resolved.error; continue; }
    const bitrate = Number(format.averageBitrate ?? format.bitrate), sampleRate = Number(format.audioSampleRate), contentLength = Number(format.contentLength);
    return {stream:{transport:'RANGE_HTTP',locator:resolved.locator,mimeType:format.mimeType.split(';')[0],codec:/codecs="([^"]+)"/.exec(format.mimeType)?.[1] ?? null,
      bitrate:Number.isSafeInteger(bitrate) && bitrate > 0 ? bitrate : null,
      sampleRate:Number.isSafeInteger(sampleRate) && sampleRate > 0 ? sampleRate : null,
      contentLength:Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : null,
      durationSeconds:Number(player.videoDetails?.lengthSeconds) || null,
      expiresAtMillis:resolved.expiry,
      attributes:{content:'guest audio',itag:String(format.itag)}}};
  }
  return failure(reason);
}

export function selectVideo(player, options = {}, plan = null) {
  if (player?.playabilityStatus?.status !== 'OK') return null;
  const maxHeight = Math.max(144, Math.min(Number(options.maxHeight) || 1080, 2160));
  const formats = [...(player.streamingData?.adaptiveFormats ?? []), ...(player.streamingData?.formats ?? [])].filter(format =>
    /^video\//.test(format.mimeType ?? '') && !format.drmFamilies && !format.drmTrackType && Number(format.height) >= 144);
  if (!formats.length) return null;
  const availableHeights = [...new Set(formats.map(f => Number(f.height)).filter(h => h >= 144 && h <= 2160))].sort((a,b) => b-a);
  const eligible = formats.filter(f => Number(f.height) <= maxHeight);
  const pool = (eligible.length ? eligible : formats).sort((a,b) => {
    const heightDiff = Number(b.height) - Number(a.height);
    if (heightDiff !== 0) return heightDiff;
    const codecScore = f => /avc1/i.test(f.mimeType ?? '') ? 3 : /vp0?9/i.test(f.mimeType ?? '') ? 2 : /av01/i.test(f.mimeType ?? '') ? 1 : 0;
    const cDiff = codecScore(b) - codecScore(a);
    if (cDiff !== 0) return cDiff;
    return Number(b.averageBitrate ?? b.bitrate ?? 0) - Number(a.averageBitrate ?? a.bitrate ?? 0);
  });
  for (const format of pool) {
    const resolved = resolveLocator(format, plan);
    if (resolved.error) continue;
    const bitrate = Number(format.averageBitrate ?? format.bitrate), contentLength = Number(format.contentLength);
    return {
      url: resolved.locator,
      videoId: player.videoDetails?.videoId ?? null,
      mimeType: format.mimeType.split(';')[0],
      codecs: /codecs="([^"]+)"/.exec(format.mimeType)?.[1] ?? null,
      width: Number(format.width) || null,
      height: Number(format.height) || null,
      bitrate: Number.isSafeInteger(bitrate) && bitrate > 0 ? bitrate : null,
      itag: Number(format.itag) || null,
      contentLengthBytes: Number.isSafeInteger(contentLength) && contentLength > 0 ? contentLength : null,
      durationSeconds: Number(player.videoDetails?.lengthSeconds) || null,
      expiresAtMillis: resolved.expiry,
      availableHeights,
    };
  }
  return null;
}
