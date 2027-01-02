/* Adapted from MetroList's YouTubeItemParser, YouTubeSearchOperations, and YouTubeCanvas, GPL-3.0. */
const ITEMS = new Set(['musicResponsiveListItemRenderer','musicTwoRowItemRenderer','musicMultiRowListItemRenderer','musicCardShelfRenderer']);
const HEADERS = new Set(['musicDetailHeaderRenderer','musicResponsiveHeaderRenderer','musicImmersiveHeaderRenderer','musicVisualHeaderRenderer']);
const SHELVES = new Set(['musicCarouselShelfRenderer','musicShelfRenderer','musicImmersiveCarouselShelfRenderer','gridRenderer','musicGridShelfRenderer','musicCardShelfRenderer']);
const SHELF_HEADERS = new Set(['musicCarouselShelfBasicHeaderRenderer','musicCarouselShelfHeaderRenderer','musicImmersiveCarouselShelfBasicHeaderRenderer','musicImmersiveCarouselShelfHeaderRenderer','gridHeaderRenderer','musicGridShelfBasicHeaderRenderer']);
const NOISE_WORDS = new Set(['feat','ft','featuring','official','video','music','audio','lyric','lyrics','hd','4k','explicit','clean','deluxe','expanded','edition','remaster','remastered','visualizer','single','album']);

export function videoId(identity) {
  const identifiers = identity?.identifiers ?? {};
  const owner = identifiers.pluginOwner ?? identifiers.plugin;
  const id = identifiers.youtube ?? (!owner || owner === 'metrofuse.youtube-music' ? identity?.canonicalId : null);
  return typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

export function renderers(root, names) {
  const found = [], pending = root == null ? [] : [root];
  while (pending.length) {
    const item = pending.pop();
    if (Array.isArray(item)) pending.push(...item.slice().reverse());
    else if (item && typeof item === 'object') {
      for (const key of Object.keys(item)) if (names.has(key) && item[key] && typeof item[key] === 'object') found.push(item[key]);
      pending.push(...Object.values(item).reverse());
    }
  }
  return found;
}

const runs = value => Array.isArray(value?.runs) ? value.runs : [];
const text = value => typeof value === 'string' ? value.trim() : (value?.simpleText ?? runs(value).map(run => run.text ?? '').join('')).trim();
const endpoint = row => row?.navigationEndpoint ?? row?.onTap ?? row?.playNavigationEndpoint ?? {};
const column = (row, field, index) => row?.[field]?.[index]?.[field === 'flexColumns' ? 'musicResponsiveListItemFlexColumnRenderer' : 'musicResponsiveListItemFixedColumnRenderer']?.text;
const title = row => text(row.title) || text(column(row,'flexColumns',0)) || text(row.secondTitle);
const metadata = row => [row.subtitle,row.secondSubtitle,column(row,'flexColumns',1)].map(runs).find(value => value.length) ?? [];

function kind(browse) {
  const id = browse?.browseId ?? '';
  const page = browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
  if (page === 'MUSIC_PAGE_TYPE_ALBUM' || id.startsWith('MPRE')) return 'album';
  if (page === 'MUSIC_PAGE_TYPE_ARTIST' || id.startsWith('UC')) return 'artist';
  if (page === 'MUSIC_PAGE_TYPE_PLAYLIST' || /^(VL|PL|OLAK)/.test(id)) return 'playlist';
  return null;
}

function artwork(row) {
  return [row.thumbnail,row.thumbnailRenderer,row.foregroundThumbnail]
    .flatMap(value => [value,...renderers(value,new Set(['musicThumbnailRenderer','croppedSquareThumbnailRenderer','thumbnail']))].filter(Boolean))
    .flatMap(value => value.thumbnails ?? []).map(value => value.url)
    .filter(value => typeof value === 'string' && value.startsWith('https://')).pop() ?? '';
}

function credit(values) {
  const byBrowse = [...new Set(values.filter(value => kind(endpoint(value).browseEndpoint) === 'artist').map(value => text(value.text)).filter(Boolean))].join(', ');
  if (byBrowse) return byBrowse;
  for (const value of values) {
    const raw = text(value?.text);
    if (!raw || raw === '•' || raw === '·' || raw === '-' || raw === '–') continue;
    if (/^(?:song|video|album|single|ep|podcast|episode)$/i.test(raw)) continue;
    if (/^\d{1,3}:\d{2}(?::\d{2})?$/.test(raw)) continue;
    if (/\b(?:views?|plays?|listeners?|monthly|subscribers?)\b/i.test(raw)) continue;
    return raw.replace(/\s*-\s*Topic\s*$/i, '').trim();
  }
  return '';
}

function duration(value) {
  if (typeof value !== 'string' || !/^\d{1,3}:\d{1,2}(?::\d{1,2})?$/.test(value.trim())) return null;
  const parts = value.trim().split(':').map(Number);
  if (parts.slice(1).some(part => part >= 60)) return null;
  return parts.reduce((total,part) => total*60+part,0)*1000;
}

function track(row) {
  const watch = endpoint(row).watchEndpoint ?? endpoint(row).watchPlaylistEndpoint;
  const id = row.playlistItemData?.videoId ?? watch?.videoId ?? renderers(row.overlay,new Set(['watchEndpoint']))[0]?.videoId
    ?? runs(column(row,'flexColumns',0)).map(run => endpoint(run).watchEndpoint?.videoId).find(Boolean);
  if (!videoId({canonicalId:id}) || collection(row) || !title(row)) return null;
  const values = metadata(row), album = values.find(value => kind(endpoint(value).browseEndpoint) === 'album');
  return {id,title:title(row),artist:credit(values),album:text(album?.text),
    duration:[text(column(row,'fixedColumns',0)),...values.map(value => value.text)].map(duration).find(value => value != null) ?? 0,
    artwork:artwork(row),extras:trackExtras(id,album,row)};
}

function trackExtras(id,album,row) {
  const type = row.musicVideoType ?? endpoint(row).watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType;
  const explicit = renderers(row.badges,new Set(['musicInlineBadgeRenderer'])).some(value => value.icon?.iconType === 'MUSIC_EXPLICIT_BADGE');
  const status = renderers(row.menu,new Set(['likeButtonRenderer']))
    .find(value => !value.target?.videoId || value.target.videoId === id)?.likeStatus;
  return {youtube:id,...(album && {albumId:endpoint(album).browseEndpoint.browseId}),...(type && {musicVideoType:type}),
    ...(explicit && {explicit:'true'}),...(['LIKE','DISLIKE','INDIFFERENT'].includes(status) && {likeStatus:status})};
}

const unique = values => [...values.reduce((found,value) => { if (!found.has(value.id)) found.set(value.id,value); return found; },new Map()).values()];

function collection(row) {
  const navigation = endpoint(row), browse = navigation.browseEndpoint;
  const watch = navigation.watchPlaylistEndpoint ?? (!navigation.watchEndpoint?.videoId ? navigation.watchEndpoint : null);
  const id = browse?.browseId ?? watch?.playlistId, type = kind(browse) ?? (watch?.playlistId ? 'playlist' : null);
  if (!id || id.startsWith('FEmusic_library') || !type || !title(row)) return null;
  return {id,title:title(row),type,credit:credit(metadata(row)),artwork:artwork(row)};
}

function catalog(value, type, tracks = [], albums = []) {
  if (type === 'artist') return {id:value.id,name:value.title,artwork:value.artwork,tracks,albums};
  if (type === 'album') return {id:value.id,title:value.title,artist:value.credit,artwork:value.artwork,tracks};
  return {id:value.id,title:value.title,author:value.credit,artwork:value.artwork,tracks};
}

export function search(root, limit) {
  limit = Math.max(1,Math.min(Number(limit) || 30,100));
  const rows = renderers(root.contents,ITEMS), collections = unique(rows.map(collection).filter(Boolean));
  return {tracks:unique(rows.map(track).filter(Boolean)).slice(0,limit),
    albums:collections.filter(value => value.type === 'album').slice(0,limit).map(value => catalog(value,'album')),
    artists:collections.filter(value => value.type === 'artist').slice(0,limit).map(value => catalog(value,'artist')),
    playlists:collections.filter(value => value.type === 'playlist').slice(0,limit).map(value => catalog(value,'playlist'))};
}

export function page(root, id, type, songs=null) {
  const header = [...renderers(root.header,HEADERS),...renderers(root.contents,HEADERS)].find(value => text(value.title));
  if (!header) return null;
  const rows = type === 'playlist' ? [] : renderers(root.contents,ITEMS);
  const tracks = type === 'playlist' ? (songs ?? playlistPage(root)).tracks : rows.map(track).filter(Boolean);
  const value = {id,title:text(header.title),credit:credit([...runs(header.straplineTextOne),...runs(header.subtitle)]),artwork:artwork(header)};
  const albums = type === 'artist' ? unique(rows.map(collection).filter(value => value?.type === 'album')).map(value => catalog(value,'album')) : [];
  return catalog(value,type,type === 'playlist' ? tracks : unique(tracks),albums);
}

export function artistMetadata(root) {
  const header = [...renderers(root.header,HEADERS),...renderers(root.contents,HEADERS)].find(value => text(value.title));
  const descShelf = renderers(root.contents,new Set(['musicDescriptionShelfRenderer']))[0];
  const biography = text(header?.description) || text(descShelf?.description) || null;
  const monthlyListeners = text(header?.monthlyListenerCount) ||
    text(header?.subscriptionButton?.subscribeButtonRenderer?.longSubscriberCountText) ||
    text(header?.subscriptionButton?.subscribeButtonRenderer?.subscriberCountText) ||
    text(header?.subtitle) || null;
  const rows = renderers(root.contents,ITEMS);
  const collections = unique(rows.map(collection).filter(Boolean));
  const relatedArtists = collections.filter(v => v.type === 'artist').slice(0,16).map(v => catalog(v,'artist'));
  const playlists = collections.filter(v => v.type === 'playlist').slice(0,16).map(v => catalog(v,'playlist'));
  return {
    ...(biography ? {biography} : {}),
    ...(monthlyListeners ? {monthlyListeners} : {}),
    ...(relatedArtists.length ? {relatedArtists} : {}),
    ...(playlists.length ? {playlists} : {}),
  };
}

export function lyricsBrowseId(nextRoot) {
  const tabs = renderers(nextRoot,new Set(['tabRenderer']));
  for (const tab of tabs) {
    const browse = tab.endpoint?.browseEndpoint;
    const id = browse?.browseId;
    if (!id) continue;
    const pageType = browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
    if (pageType === 'MUSIC_PAGE_TYPE_TRACK_LYRICS' || id.startsWith('MPLYt') || text(tab.title).toLowerCase() === 'lyrics') {
      return id;
    }
  }
  return null;
}

export function parseLyricsPage(browseRoot) {
  const timed = renderers(browseRoot,new Set(['timedLyricsRenderer']))[0];
  if (timed && Array.isArray(timed.timedLyricsData) && timed.timedLyricsData.length) {
    const lines = timed.timedLyricsData
      .map(entry => {
        const lineText = String(entry?.lyricLine ?? '').trim();
        if (!lineText) return null;
        const start = Number(entry?.cueRange?.startTimeMilliseconds);
        const end = Number(entry?.cueRange?.endTimeMilliseconds);
        return {
          text: lineText,
          ...(Number.isFinite(start) && start >= 0 ? {timeMs: start} : {}),
          ...(Number.isFinite(end) && end > start ? {endTimeMs: end} : {}),
        };
      })
      .filter(Boolean);
    if (lines.length) {
      return {lines, source: text(timed.sourceMessage) || 'YouTube Music'};
    }
  }
  const shelf = renderers(browseRoot,new Set(['musicDescriptionShelfRenderer']))[0];
  const rawText = text(shelf?.description);
  if (!rawText) return null;
  const lines = rawText.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => ({text: line}));
  if (!lines.length) return null;
  return {lines, source: text(shelf?.footer) || 'YouTube Music'};
}

export function isVideoMusicType(raw) {
  const upper = String(raw ?? '').toUpperCase().trim();
  if (!upper) return false;
  const normalized = upper.replace(/^MUSIC_VIDEO_TYPE_/, '');
  if (normalized.includes('ATV') || normalized.includes('PODCAST') || normalized.includes('PRIVATELY_OWNED')) return false;
  return normalized.includes('OMV') || normalized.includes('OFFICIAL_SOURCE') || normalized.includes('UGC')
    || normalized.includes('USER_GENERATED') || normalized.includes('LIVE') || normalized.includes('VIDEO');
}

export function counterpartVideoId(nextRoot, sourceVideoId) {
  if (!sourceVideoId) return null;
  const wrappers = renderers(nextRoot,new Set(['playlistPanelVideoWrapperRenderer']));
  for (const wrapper of wrappers) {
    const primaryId = wrapper.primaryRenderer?.playlistPanelVideoRenderer?.videoId;
    if (!primaryId || !Array.isArray(wrapper.counterpart)) continue;
    for (const entry of wrapper.counterpart) {
      const counterpartId = entry?.counterpartRenderer?.playlistPanelVideoRenderer?.videoId;
      if (!counterpartId) continue;
      const forward = sourceVideoId === primaryId;
      if (!forward && sourceVideoId !== counterpartId) continue;
      const targetId = forward ? counterpartId : primaryId;
      if (targetId === sourceVideoId || !videoId({canonicalId:targetId})) continue;
      const targetType = forward
        ? entry?.counterpartRenderer?.playlistPanelVideoRenderer?.navigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType
        : null;
      if (!targetType || isVideoMusicType(targetType)) return targetId;
    }
  }
  return null;
}

function normTokens(value) {
  return new Set(
    String(value ?? '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(t => t && !NOISE_WORDS.has(t)),
  );
}

export function selectMusicVideoCandidate(targetTrack, candidates, excludeId = null) {
  const targetTitle = normTokens(targetTrack?.title);
  if (!targetTitle.size) return null;
  const targetArtists = normTokens(targetTrack?.artist);
  const targetDur = Number(targetTrack?.duration ?? targetTrack?.durationMillis ?? 0);
  let bestId = null, bestScore = -1;
  for (const cand of candidates ?? []) {
    const id = videoId({canonicalId: cand.id, identifiers: cand.extras});
    if (!id || id === excludeId) continue;
    const type = cand.extras?.musicVideoType;
    if (type && !isVideoMusicType(type)) continue;
    const candTitle = normTokens(cand.title);
    if (!candTitle.size) continue;
    let overlap = 0;
    for (const t of targetTitle) if (candTitle.has(t)) overlap++;
    const titleSim = overlap / Math.max(targetTitle.size, candTitle.size);
    if (titleSim < 0.6) continue;
    if (targetArtists.size) {
      const candArtists = normTokens(cand.artist);
      if (candArtists.size) {
        let aOverlap = 0;
        for (const t of targetArtists) if (candArtists.has(t)) aOverlap++;
        if (aOverlap === 0) continue;
      }
    }
    const candDur = Number(cand.duration ?? cand.durationMillis ?? 0);
    if (targetDur > 0 && candDur > 0 && Math.abs(targetDur - candDur) > 90000) continue;
    const officialBonus = /OMV|OFFICIAL_SOURCE/i.test(String(type ?? '')) ? 0.5 : 0;
    const score = titleSim + officialBonus;
    if (score > bestScore) { bestScore = score; bestId = id; }
  }
  return bestId;
}

export function home(root) {
  let remaining=1000;
  return homeRoots(root).flatMap(shelves).map(shelf => {
    if (!remaining) return null;
    const header=shelf.header ?? shelf;
    if (renderers(header,new Set(['browseEndpoint'])).some(endpoint => endpoint.browseId?.startsWith('FEmusic_library'))) return null;
    const name=text(shelf.title) || renderers(header,SHELF_HEADERS).map(header => text(header.title)).find(Boolean);
    if (!name) return null;
    const seen = new Set();
    const items=[shelf,...renderers(shelf.contents ?? shelf.items,ITEMS)].map(row => {
      const value=collection(row);
      if (value) return {[value.type]:catalog(value,value.type)};
      const song=track(row);
      return song ? {track:song} : null;
    }).filter(value => {
      if (!value) return false;
      const id = Object.values(value)[0].id;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).slice(0,Math.min(100,remaining));
    remaining-=items.length;
    return items.length ? {title:name,items,layout:Number(shelf.numItemsPerColumn)>1 ? 'ROWS_GRID' : 'CARDS'} : null;
  }).filter(Boolean).slice(0,50);
}

function responseActions(root) {
  return [root.onResponseReceivedActions,root.onResponseReceivedEndpoints,root.onResponseReceivedCommands,root.actions]
    .flatMap(value => renderers(value,new Set(['appendContinuationItemsAction','reloadContinuationItemsCommand'])));
}

function homeRoots(root) {
  return [root.contents,root.continuationContents,...responseActions(root).map(value => value.continuationItems)].filter(Boolean);
}

function shelves(root) {
  const found = [], pending = [root];
  while (pending.length) {
    const current = pending.pop();
    if (Array.isArray(current)) pending.push(...current.slice().reverse());
    else if (current && typeof current === 'object') {
      for (const [name,value] of Object.entries(current).reverse()) {
        if (SHELVES.has(name) && value && typeof value === 'object') found.push(value);
        else pending.push(value);
      }
    }
  }
  return found;
}

const validContinuation = value => typeof value === 'string' && value.trim() && value.length <= 16384 ? value : null;
function inlineContinuation(contents) {
  return (Array.isArray(contents) ? contents : []).map(value => validContinuation(value.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token)).find(Boolean) ?? null;
}

function continuation(container) {
  return (container.continuations ?? []).map(value => validContinuation((value.nextRadioContinuationData ?? value.nextContinuationData)?.continuation)).find(Boolean)
    ?? inlineContinuation(container.contents);
}

export function homeContinuation(root) {
  return homeRoots(root).flatMap(value => renderers(value,new Set(['sectionListRenderer','sectionListContinuation'])))
    .map(continuation).find(Boolean) ?? responseActions(root).map(value => inlineContinuation(value.continuationItems)).find(Boolean) ?? null;
}

export function playlistPage(root) {
  const roots=homeRoots(root);
  const shelf=renderers(roots,new Set(['musicPlaylistShelfRenderer','musicPlaylistShelfContinuation']))[0]
    ?? renderers(roots,new Set(['musicShelfRenderer','musicShelfContinuation']))[0];
  const contents=shelf?.contents ?? roots[0];
  return {tracks:renderers(contents,ITEMS).map(track).filter(Boolean),
    next:shelf ? continuation(shelf) : inlineContinuation(contents) ?? homeContinuation(root)};
}

export function library(root,likedSongsOnly=false) {
  if (!root.contents && !root.continuationContents && !responseActions(root).length) throw Error('LIBRARY_CONTENTS_MISSING');
  if (root.responseContext?.mainAppWebResponseContext?.loggedOut === true) throw Error('LIBRARY_SESSION_EXPIRED');
  if (likedSongsOnly) {
    const {tracks,next}=playlistPage(root);
    if (tracks.length>1000) throw Error('LIBRARY_PAGE_LIMIT');
    return {items:unique(tracks).map(track=>({track})),continuation:next,complete:true};
  }
  const rows=homeRoots(root).flatMap(value => renderers(value,ITEMS));
  const seen=new Set(), items=rows.map(row => {
    const value=collection(row);
    if (value) return {[value.type]:catalog(value,value.type)};
    const song=track(row);
    return song ? {track:song} : null;
  }).filter(item => {
    if (!item) return false;
    const [type,value]=Object.entries(item)[0], key=type+':'+value.id;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (items.length>1000) throw Error('LIBRARY_PAGE_LIMIT');
  const containers=new Set(['musicShelfRenderer','musicShelfContinuation','musicPlaylistShelfRenderer','musicPlaylistShelfContinuation',
    'gridRenderer','gridContinuation','sectionListRenderer','sectionListContinuation']);
  const tokens=[...new Set([...homeRoots(root).flatMap(value => renderers(value,containers)).map(continuation),
    ...responseActions(root).map(value => inlineContinuation(value.continuationItems))].filter(Boolean))];
  return {items,continuation:tokens.length===1 ? tokens[0] : null,complete:tokens.length<=1};
}

export function radio(root) {
  const panel = root.continuationContents?.playlistPanelContinuation
    ?? renderers(root.contents,new Set(['musicQueueRenderer']))[0]?.content?.playlistPanelRenderer;
  if (!panel) return {tracks:[],continuation:null};
  const tracks = (panel.contents ?? []).map(value => {
    const row = value.playlistPanelVideoRenderer ?? value.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
    if (!row || !videoId({canonicalId:row.videoId}) || !text(row.title)) return null;
    const values = runs(row.longBylineText).length ? runs(row.longBylineText) : runs(row.shortBylineText);
    const album = values.find(value => kind(endpoint(value).browseEndpoint) === 'album');
    return {id:row.videoId,title:text(row.title),artist:credit(values) || text(row.shortBylineText),album:text(album?.text),
      duration:duration(text(row.lengthText)) ?? 0,artwork:artwork(row),extras:trackExtras(row.videoId,album,row)};
  }).filter(Boolean);
  return {tracks:unique(tracks).slice(0,100),continuation:continuation(panel)};
}

export function accountName(root) {
  return renderers(root,new Set(['activeAccountHeaderRenderer']))
    .map(value => text(value.accountName) || text(value.channelHandle) || text(value.email))
    .find(Boolean) || null;
}
