'use strict';
/*
 * Ooka Feed - TizenBrew background service.
 *
 * Why a service: Facebook/Instagram/X refuse the TV's old browser, so the
 * app never opens their sites. Instead this service (running on the TV)
 * fetches a configurable list of DIRECT video URLs and hands them to the
 * app, which plays the mp4 itself. No site, no login, no old-browser page.
 *
 *   GET http://127.0.0.1:8100/health
 *   GET http://127.0.0.1:8100/feed            -> {items:[...], sources:{...}}
 *   GET http://127.0.0.1:8100/feed?refresh=1  -> bypass the 10-minute cache
 *   GET http://127.0.0.1:8100/proxy?url=<url-encoded mp4>  (Range forwarded)
 *
 * Sources (merged, de-duplicated by id/videoUrl/shareUrl):
 *   1. feed.json in the repo (default URL below; override OOKA_FEED_URL).
 *      Its "items" are direct mp4s; its "sources" can add:
 *        youtubeChannelId / youtubeRssUrl -> brand Shorts RSS entries
 *          (title + watch URL; playable only if a direct mp4 is also known,
 *           otherwise the app lists them as share-only and skips playback)
 *        extraFeedUrls -> more feed.json-shaped documents
 *   2. Embedded sample mp4s, used when feed.json cannot be fetched, so the
 *      prototype always plays something on first install.
 *
 * Plain Node.js, no dependencies, ES5-style for the old Tizen Node runtime.
 * Target URLs are never logged.
 */
var http = require('http');
var https = require('https');
var url = require('url');

var HOST = '127.0.0.1';
var PORT = parseInt(process.env.OOKA_FEED_PORT, 10) || 8100;
var FEED_JSON_URL = process.env.OOKA_FEED_URL ||
  'https://cdn.jsdelivr.net/gh/ayman-mamdoh/ooka-feed@main/feed.json';
var CACHE_MS = 10 * 60 * 1000;
var MAX_REDIRECTS = 5;
var MAX_JSON_BYTES = 4 * 1024 * 1024; /* Mixkit vertical page is ~175KB HTML */

var SAMPLE_ITEMS = [{"id": "mixkit-51792", "title": "Road that passes through the rugged relief of a desert.", "author": "Mixkit", "source": "mixkit", "category": "travel", "categoryAr": "سفر", "videoUrl": "https://assets.mixkit.co/videos/51792/51792-720.mp4", "shareUrl": "https://mixkit.co/free-stock-video/vertical/", "poster": "https://assets.mixkit.co/videos/51792/51792-thumb-360-0.jpg", "width": 720, "height": 1280, "duration": 22, "playable": true}, {"id": "mixkit-1170", "title": "Sun setting or rising over palm trees.", "author": "Mixkit", "source": "mixkit", "category": "general", "categoryAr": "عام", "videoUrl": "https://assets.mixkit.co/videos/1170/1170-720.mp4", "shareUrl": "https://mixkit.co/free-stock-video/vertical/", "poster": "https://assets.mixkit.co/videos/1170/1170-thumb-360-0.jpg", "width": 720, "height": 1280, "duration": 34, "playable": true}, {"id": "mixkit-51506", "title": "Aerial view of sea waves crash at a rock .", "author": "Mixkit", "source": "mixkit", "category": "sea", "categoryAr": "بحر وشاطئ", "videoUrl": "https://assets.mixkit.co/videos/51506/51506-720.mp4", "shareUrl": "https://mixkit.co/free-stock-video/vertical/", "poster": "https://assets.mixkit.co/videos/51506/51506-thumb-360-0.jpg", "width": 720, "height": 1280, "duration": 25, "playable": true}, {"id": "mixkit-1548", "title": "Panting dog.", "author": "Mixkit", "source": "mixkit", "category": "animals", "categoryAr": "حيوانات", "videoUrl": "https://assets.mixkit.co/videos/1548/1548-720.mp4", "shareUrl": "https://mixkit.co/free-stock-video/vertical/", "poster": "https://assets.mixkit.co/videos/1548/1548-thumb-360-0.jpg", "width": 720, "height": 1280, "duration": 15, "playable": true}, {"id": "mixkit-51502", "title": "Overhead view of a rocky coast and waves crashing.", "author": "Mixkit", "source": "mixkit", "category": "nature", "categoryAr": "طبيعة", "videoUrl": "https://assets.mixkit.co/videos/51502/51502-720.mp4", "shareUrl": "https://mixkit.co/free-stock-video/vertical/", "poster": "https://assets.mixkit.co/videos/51502/51502-thumb-360-0.jpg", "width": 720, "height": 1280, "duration": 16, "playable": true}, {"id": "mixkit-12171", "title": "Serving Parmesan cheese in spaghetti bolognese close up engraving.", "author": "Mixkit", "source": "mixkit", "category": "food", "categoryAr": "أكل وشرب", "videoUrl": "https://assets.mixkit.co/videos/12171/12171-720.mp4", "shareUrl": "https://mixkit.co/free-stock-video/vertical/", "poster": "https://assets.mixkit.co/videos/12171/12171-thumb-360-0.jpg", "width": 720, "height": 1280, "duration": 15, "playable": true}];

function corsHeaders(extra) {
  var h = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, Accept, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Type',
    'Cache-Control': 'no-store'
  };
  if (extra) for (var k in extra) h[k] = extra[k];
  return h;
}

function sendJson(res, status, obj) {
  if (res.headersSent) { try { res.end(); } catch (e) {} return; }
  var body = JSON.stringify(obj);
  res.writeHead(status, corsHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  }));
  res.end(body);
}

/* GET a URL as text (redirects followed, size capped). cb(err, text, finalUrl) */
function fetchText(target, redirectsLeft, cb) {
  var parsed;
  try { parsed = url.parse(target); } catch (e) { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return cb(new Error('bad url'));
  }
  var lib = parsed.protocol === 'https:' ? https : http;
  var req = lib.get({
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.path || '/',
    headers: { 'User-Agent': 'OokaFeed/1.2.0 (Tizen TV)', 'Accept': 'application/json, application/rss+xml, text/xml, */*' }
  }, function (up) {
    var status = up.statusCode || 0;
    if (status >= 300 && status < 400 && up.headers.location && redirectsLeft > 0) {
      up.resume();
      return fetchText(url.resolve(target, up.headers.location), redirectsLeft - 1, cb);
    }
    if (status < 200 || status >= 300) {
      up.resume();
      return cb(new Error('http ' + status));
    }
    var chunks = [], total = 0, done = false;
    up.on('data', function (c) {
      total += c.length;
      if (total > MAX_JSON_BYTES && !done) { done = true; req.destroy(); cb(new Error('too large')); return; }
      chunks.push(c);
    });
    up.on('end', function () { if (!done) { done = true; cb(null, Buffer.concat(chunks).toString('utf8'), target); } });
    up.on('error', function (e) { if (!done) { done = true; cb(e); } });
  });
  req.on('error', function (e) { cb(e); });
  req.setTimeout(15000, function () { req.destroy(); cb(new Error('timeout')); });
}

/* v1.2.0: Mixkit 720 ONLY. Coverr clips failed often on the TV (flaky
 * CDN: closed connections / empty bodies, rechecked 2026-12-24), while all
 * Mixkit -720.mp4 URLs answered 206 video/mp4. Every source (feed.json,
 * extra feeds, live refresh, fallback) is filtered through this. */
function isMixkit720(item) {
  return !!(item && item.source === 'mixkit' &&
    /^https:\/\/assets\.mixkit\.co\/videos\/(\d+)\/\1-720\.mp4$/.test(item.videoUrl || ''));
}

function cleanItem(raw, sourceName) {
  if (!raw || typeof raw !== 'object') return null;
  var videoUrl = typeof raw.videoUrl === 'string' ? raw.videoUrl : '';
  var shareUrl = typeof raw.shareUrl === 'string' ? raw.shareUrl : '';
  if (videoUrl && !/^https?:\/\//i.test(videoUrl)) videoUrl = '';
  if (shareUrl && !/^https?:\/\//i.test(shareUrl)) shareUrl = '';
  if (!videoUrl && !shareUrl) return null;
  var item = {
    id: String(raw.id || videoUrl || shareUrl),
    title: String(raw.title || 'بدون عنوان'),
    author: String(raw.author || ''),
    source: String(raw.source || sourceName || 'feed'),
    videoUrl: videoUrl,
    shareUrl: shareUrl || videoUrl,
    poster: (typeof raw.poster === 'string' && /^https?:\/\//i.test(raw.poster)) ? raw.poster : '',
    category: String(raw.category || 'general'),
    categoryAr: String(raw.categoryAr || raw.category || 'عام'),
    width: parseInt(raw.width, 10) || 0,
    height: parseInt(raw.height, 10) || 0,
    duration: parseInt(raw.duration, 10) || 0,
    playable: !!videoUrl
  };
  return isMixkit720(item) ? item : null;
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .trim();
}

/* YouTube channel RSS: <entry><yt:videoId>..</yt:videoId><title>..</title>
 * <link rel="alternate" href="https://www.youtube.com/watch?v=.."/>
 * <author><name>..</name></author> ... Direct mp4 is not in RSS, so these
 * items are share-only until a resolver supplies videoUrl. */
function parseYouTubeRss(xml) {
  var items = [];
  var entries = String(xml || '').split(/<entry>/).slice(1);
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    var vid = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1] || '';
    var title = decodeEntities((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
    var author = decodeEntities((e.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/) || [])[1] || '');
    var link = (e.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || [])[1] ||
               (vid ? 'https://www.youtube.com/watch?v=' + vid : '');
    if (!link) continue;
    items.push({
      id: 'yt-' + (vid || link), title: title || 'YouTube Short', author: author,
      source: 'youtube', videoUrl: '', shareUrl: decodeEntities(link), poster: '', playable: false
    });
  }
  return items;
}


/* Live public-reels refresh, no API key: Mixkit vertical page only.
 * Pexels/Pixabay APIs need a key and their pages are bot-walled (tested
 * 2026-12-24: 403); Coverr was dropped in v1.2.0 (TV failures). Parsed
 * items merge with feed.json; on any failure curated items still play. */
function parseMixkitVertical(htmlText) {
  var items = [], re = /<img src="https:\/\/assets\.mixkit\.co\/videos\/(\d+)\/\1-thumb-360-0\.jpg"[^>]*alt="([^"]*)" width="(\d+)" height="(\d+)"/g, m;
  while ((m = re.exec(htmlText))) {
    if (parseInt(m[4], 10) <= parseInt(m[3], 10)) continue; /* vertical only */
    items.push({ id: 'mixkit-' + m[1], title: decodeEntities(m[2]), author: 'Mixkit', source: 'mixkit',
      category: 'general', categoryAr: 'عام',
      videoUrl: 'https://assets.mixkit.co/videos/' + m[1] + '/' + m[1] + '-720.mp4',
      shareUrl: 'https://mixkit.co/free-stock-video/vertical/',
      poster: 'https://assets.mixkit.co/videos/' + m[1] + '/' + m[1] + '-thumb-360-0.jpg', width: 720, height: 1280 });
  }
  return items;
}
var CATEGORIES = [
  { id: 'all', nameAr: 'الكل' }, { id: 'nature', nameAr: 'طبيعة' },
  { id: 'sea', nameAr: 'بحر وشاطئ' }, { id: 'city', nameAr: 'مدينة' },
  { id: 'people', nameAr: 'ناس' }, { id: 'food', nameAr: 'أكل وشرب' },
  { id: 'animals', nameAr: 'حيوانات' }, { id: 'travel', nameAr: 'سفر' },
  { id: 'general', nameAr: 'عام' },
  { id: 'facebook', nameAr: 'فيسبوك' }, { id: 'instagram', nameAr: 'إنستجرام' },
  { id: 'tiktok', nameAr: 'تيك توك' }, { id: 'x', nameAr: 'إكس' }
];


/* ===== Social reels resolver v1.2.0 (prototype, live-tested 2026-12-24) ===== */
var SOCIAL_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 4.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/2.1 TV Safari/537.36 OokaFeed/1.2.0';

function socialFetch(target, headers, redirects, cb) {
  var p; try { p = url.parse(target); } catch (e) { p = null; }
  if (!p || (p.protocol !== 'http:' && p.protocol !== 'https:')) return cb(new Error('bad url'));
  var h = { 'User-Agent': SOCIAL_UA, 'Accept': '*/*', 'Accept-Language': 'en-US,en;q=0.8' };
  if (headers) for (var k in headers) h[k] = headers[k];
  var lib = p.protocol === 'https:' ? https : http;
  var done = false;
  function fin(e, t, finalUrl, setCookie) { if (!done) { done = true; cb(e, t, finalUrl, setCookie); } }
  var req = lib.get({ hostname: p.hostname, port: p.port || (p.protocol === 'https:' ? 443 : 80), path: p.path || '/', headers: h }, function (up) {
    var st = up.statusCode || 0;
    if (st >= 300 && st < 400 && up.headers.location && redirects > 0) {
      up.resume(); return socialFetch(url.resolve(target, up.headers.location), headers, redirects - 1, cb);
    }
    var chunks = [], total = 0;
    up.on('data', function (c) { total += c.length; if (total > 6 * 1024 * 1024) { req.destroy(); fin(new Error('too large')); return; } chunks.push(c); });
    up.on('end', function () {
      var text = Buffer.concat(chunks).toString('utf8');
      if (st < 200 || st >= 300) return fin(new Error('http ' + st + ' ' + text.slice(0, 160).replace(/\s+/g, ' ')));
      fin(null, text, target, up.headers['set-cookie'] || []);
    });
    up.on('error', fin);
  });
  req.on('error', fin);
  req.setTimeout(20000, function () { req.destroy(); fin(new Error('timeout')); });
}
function unescapeJson(s) {
  return String(s || '').replace(/\\\\\//g, '/').replace(/\\u0026/gi, '&').replace(/\\u002f/gi, '/').replace(/\\\//g, '/')
    .replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>').replace(/&amp;/g, '&').replace(/\\"/g, '"');
}
function firstMatch(text, patterns) {
  for (var i = 0; i < patterns.length; i++) {
    var m = String(text || '').match(patterns[i]);
    if (m && m[1]) return unescapeJson(m[1]);
  }
  return '';
}
function item(platform, id, title, author, videoUrl, shareUrl, poster) {
  return { id: platform + '-' + id, title: title || platform, author: author || '',
    source: platform, category: platform, categoryAr: platform,
    videoUrl: videoUrl || '', shareUrl: shareUrl, poster: poster || '',
    width: 720, height: 1280, duration: 0, playable: !!videoUrl,
    referer: shareUrl };
}

/* ---- X via FxTwitter (unofficial third party) ---- */
function resolveX(shareUrl, cb) {
  var m = shareUrl.match(/status\/(\d+)/);
  if (!m) return cb(new Error('x: no status id'));
  socialFetch('https://api.fxtwitter.com/2/status/' + m[1], { 'Accept': 'application/json' }, 3, function (err, text) {
    if (err) return cb(err);
    var doc; try { doc = JSON.parse(text); } catch (e) { return cb(new Error('x: bad json')); }
    var st = doc.status || doc.tweet || {};
    var media = st.media || {};
    var videos = media.videos || [];
    var best = null;
    videos.forEach(function (v) {
      var formats = v.formats || v.variants || [];
      formats.forEach(function (f) {
        var u = f.url || ''; if (!/\.mp4/.test(u)) return;
        var hgt = f.height || 0;
        if (!best || (hgt <= 720 && hgt > (best.height || 0)) || (best.height > 720 && hgt < best.height))
          best = { url: u, height: hgt, width: f.width || 0 };
      });
      if (!best && v.url && /\.mp4/.test(v.url)) best = { url: v.url, height: v.height || 0, width: v.width || 0 };
    });
    if (!best) return cb(new Error('x: no mp4 in FxTwitter response'));
    var author = (st.author && (st.author.screen_name || st.author.name)) || '';
    var it = item('x', m[1], st.text || 'X video', author, best.url, shareUrl,
      (videos[0] && (videos[0].thumbnail_url || videos[0].poster)) || '');
    it.width = best.width || 720; it.height = best.height || 1280;
    cb(null, it);
  });
}

/* ---- TikTok: oEmbed verify + hydration playAddr attempt ---- */
function resolveTikTok(shareUrl, cb) {
  socialFetch('https://www.tiktok.com/oembed?url=' + encodeURIComponent(shareUrl), { 'Accept': 'application/json' }, 3, function (err, text) {
    var id = (shareUrl.match(/video\/(\d+)/) || [])[1] || '';
    var embedOk = !err;
    if (!id && embedOk) { try { id = JSON.parse(text).embed_product_id || ''; } catch (e) {} }
    socialFetch(shareUrl, { 'Referer': 'https://www.tiktok.com/' }, 5, function (e2, html, finalUrl, setCookie) {
      if (e2) return cb(new Error('tiktok: oembed=' + (embedOk ? 'ok(iframe only)' : err.message) + '; page=' + e2.message));
      var play = firstMatch(html, [
        /"playAddr":"([^"]+)"/, /"play_addr":\{"url_list":\["([^"]+)"/,
        /"downloadAddr":"([^"]+)"/]);
      var title = firstMatch(html, [/"desc":"([^"]{1,200})"/, /<title>([^<]+)<\/title>/]);
      var author = firstMatch(html, [/"uniqueId":"([^"]+)"/]);
      if (!play) return cb(new Error('tiktok: oembed=' + (embedOk ? 'ok(iframe only)' : 'fail') + '; no playAddr (anonymous gated?)'));
      var it = item('tiktok', id || Date.now(), title, author, play, shareUrl, '');
      /* CDN 403s without the anonymous session cookie from the page fetch
       * (verified 2026-12-24: 403 referer-only, 206 with cookie). Keep in
       * service memory only; never send to the app/feed.json. */
      it.cookie = (setCookie || []).map(function (c) { return c.split(';')[0]; }).join('; ');
      it.referer = 'https://www.tiktok.com/';
      cb(null, it);
    });
  });
}

/* ---- Instagram: embed page video_url attempt ---- */
function resolveInstagram(shareUrl, cb) {
  var m = shareUrl.match(/instagram\.com\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);
  if (!m) return cb(new Error('ig: no shortcode'));
  var embed = 'https://www.instagram.com/reel/' + m[1] + '/embed/captioned/';
  socialFetch(embed, { 'Referer': 'https://www.instagram.com/' }, 5, function (err, html) {
    if (err) return cb(new Error('ig embed: ' + err.message));
    var v = firstMatch(html, [
      /video_url\\":\\"(https:[^"]+?)\\"/, /"video_url":"([^"]+)"/,
      /property="og:video" content="([^"]+)"/,
      /"contentUrl":"([^"]+\.mp4[^"]*)"/, /(https:(?:\\\/|\/)scontent[^" ]+\.mp4[^" ]*)/]);
    var poster = firstMatch(html, [/property="og:image" content="([^"]+)"/, /"display_url":"([^"]+)"/]);
    var author = firstMatch(html, [/"username":"([^"]+)"/]);
    if (!v) return cb(new Error('ig: embed page has no video_url (login wall?)'));
    cb(null, item('instagram', m[1], 'Instagram Reel', author, v, shareUrl, poster));
  });
}

/* ---- Facebook: plugins/video.php hd_src attempt ---- */
function resolveFacebook(shareUrl, cb) {
  var plugin = 'https://www.facebook.com/plugins/video.php?href=' + encodeURIComponent(shareUrl) + '&show_text=0';
  socialFetch(plugin, { 'Referer': 'https://www.facebook.com/' }, 5, function (err, html) {
    if (err) return cb(new Error('fb plugin: ' + err.message));
    var v = firstMatch(html, [
      /"hd_src":"([^"]+)"/, /"browser_native_hd_url":"([^"]+)"/,
      /"sd_src":"([^"]+)"/, /"browser_native_sd_url":"([^"]+)"/,
      /property="og:video" content="([^"]+)"/, /"playable_url":"([^"]+)"/,
      /"playable_url_quality_hd":"([^"]+)"/]);
    var poster = firstMatch(html, [/property="og:image" content="([^"]+)"/]);
    var id = (shareUrl.match(/(?:reel|videos)\/(\d+)/) || [])[1] || Date.now();
    if (!v) return cb(new Error('fb: plugin page has no hd_src/sd_src (login wall?)'));
    cb(null, item('facebook', id, 'Facebook Reel', '', v, shareUrl, poster));
  });
}

function resolveSocial(shareUrl, cb) {
  if (/x\.com|twitter\.com/.test(shareUrl)) return resolveX(shareUrl, cb);
  if (/tiktok\.com/.test(shareUrl)) return resolveTikTok(shareUrl, cb);
  if (/instagram\.com/.test(shareUrl)) return resolveInstagram(shareUrl, cb);
  if (/facebook\.com|fb\.watch/.test(shareUrl)) return resolveFacebook(shareUrl, cb);
  cb(new Error('unknown platform'));
}

/* X discovery: FxTwitter media RSS for a handle -> status ids -> resolve few */
function xHandleMedia(handle, limit, cb) {
  socialFetch('https://fxtwitter.com/' + encodeURIComponent(handle) + '/media.xml', {}, 3, function (err, xml) {
    if (err) return cb(err);
    var ids = [], re = /status\/(\d+)/g, m, seen = {};
    while ((m = re.exec(xml)) && ids.length < (limit || 10)) {
      if (!seen[m[1]]) { seen[m[1]] = 1; ids.push(m[1]); }
    }
    cb(null, ids);
  });
}


var streamRegistry={};

var cache = { at: 0, payload: null };

function buildFeed(force, cb) {
  if (!force && cache.payload && (Date.now() - cache.at) < CACHE_MS) return cb(null, cache.payload);
  var status = { feedJson: 'pending', youtubeRss: 'not-configured', extraFeeds: 0, fallbackSamples: false, coverrLive: 'disabled (v1.2.0: TV failures)', mixkitLive: 'pending', social: 'pending' };
  var collected = [];

  function finish() {
    var seen = {}, items = [];
    for (var i = 0; i < collected.length; i++) {
      var it = collected[i];
      if (!isMixkit720(it) && !(it.social && /^http:\/\/127\.0\.0\.1:\d+\/stream\?id=/.test(it.videoUrl||''))) continue;
      var key = it.videoUrl || it.shareUrl || it.id;
      if (seen[key]) continue;
      seen[key] = true;
      items.push(it);
    }
    if (!items.length) {
      status.fallbackSamples = true;
      for (var j = 0; j < SAMPLE_ITEMS.length; j++) items.push(cleanItem(SAMPLE_ITEMS[j], 'sample'));
    }
    var cats = CATEGORIES.map(function (c) {
      var n = 0; for (var q = 0; q < items.length; q++) if (c.id === 'all' || items[q].category === c.id) n++;
      return { id: c.id, nameAr: c.nameAr, count: n };
    });
    var payload = { app: 'Ooka Feed', version: '1.2.0', generatedAt: new Date().toISOString(), sources: status, categories: cats, items: items };
    cache = { at: Date.now(), payload: payload };
    cb(null, payload);
  }

  fetchText(FEED_JSON_URL, MAX_REDIRECTS, function (err, text) {
    var doc = null;
    if (!err) { try { doc = JSON.parse(text); } catch (e) { err = e; } }
    if (err || !doc) {
      status.feedJson = 'error: ' + (err ? err.message : 'bad json');
      for (var i = 0; i < SAMPLE_ITEMS.length; i++) {
        var s = cleanItem(SAMPLE_ITEMS[i], 'sample'); if (s) collected.push(s);
      }
      status.fallbackSamples = true;
      return finish();
    }
    status.feedJson = 'ok';
    var rawItems = doc.items || [];
    for (var k = 0; k < rawItems.length; k++) {
      var it = cleanItem(rawItems[k], 'feed'); if (it) collected.push(it);
    }
    var sources = doc.sources || {};
    var jobs = [];

    var rssUrl = sources.youtubeRssUrl ||
      (sources.youtubeChannelId
        ? 'https://www.youtube.com/feeds/videos.xml?channel_id=' + encodeURIComponent(sources.youtubeChannelId)
        : '');
    if (rssUrl) {
      jobs.push(function (next) {
        fetchText(rssUrl, MAX_REDIRECTS, function (e2, xml) {
          if (e2) { status.youtubeRss = 'error: ' + e2.message; return next(); }
          var yt = parseYouTubeRss(xml);
          status.youtubeRss = 'ok (' + yt.length + ')';
          for (var n = 0; n < yt.length; n++) collected.push(yt[n]);
          next();
        });
      });
    }
    var extras = sources.extraFeedUrls || [];
    for (var m = 0; m < extras.length; m++) {
      (function (extraUrl) {
        jobs.push(function (next) {
          fetchText(extraUrl, MAX_REDIRECTS, function (e3, t3) {
            if (!e3) {
              try {
                var d3 = JSON.parse(t3), list = d3.items || [];
                status.extraFeeds++;
                for (var q = 0; q < list.length; q++) {
                  var x = cleanItem(list[q], 'extra'); if (x) collected.push(x);
                }
              } catch (e4) {}
            }
            next();
          });
        });
      })(extras[m]);
    }

    /* Live refresh jobs (also run on normal load; ?refresh=1 bypasses cache).
     * Curated feed.json items come first, so their categories win on dedupe. */
    var socialUrls = (sources.socialUrls || []).slice(0, 24);
    if (socialUrls.length) {
      jobs.push(function (next) {
        var ok = 0, fail = [], idx = 0;
        (function step() {
          if (idx >= socialUrls.length) { status.social = 'ok (' + ok + '/' + socialUrls.length + ')' + (fail.length ? ' fail: ' + fail.join(' | ') : ''); return next(); }
          var u = socialUrls[idx++];
          resolveSocial(u, function (e7, it) {
            if (e7 || !it || !it.videoUrl) { fail.push(u.split('/')[2] + ': ' + (e7 ? e7.message : 'no mp4')); return step(); }
            streamRegistry[it.id] = { url: it.videoUrl, referer: it.referer || it.shareUrl, cookie: it.cookie || '', at: Date.now() };
            it.videoUrl = 'http://127.0.0.1:' + PORT + '/stream?id=' + encodeURIComponent(it.id);
            it.social = true; it.categoryAr = {facebook:'فيسبوك',instagram:'إنستجرام',tiktok:'تيك توك',x:'إكس'}[it.source] || it.source;
            delete it.cookie; delete it.referer;
            collected.unshift(it); ok++; step();
          });
        })();
      });
    }
    var mixkitUrl = sources.mixkitVerticalUrl || 'https://mixkit.co/free-stock-video/vertical/';
    jobs.push(function (next) {
      fetchText(mixkitUrl, MAX_REDIRECTS, function (e6, htmlText) {
        if (e6) { status.mixkitLive = 'error: ' + e6.message; return next(); }
        var list = parseMixkitVertical(htmlText);
        status.mixkitLive = 'ok (' + list.length + ')';
        for (var q = 0; q < list.length; q++) { var x = cleanItem(list[q], 'mixkit'); if (x) collected.push(x); }
        next();
      });
    });
    (function run(idx) {
      if (idx >= jobs.length) return finish();
      jobs[idx](function () { run(idx + 1); });
    })(0);
  });
}

/* Stream a direct video URL through loopback (http mp4 / CORS workaround),
 * forwarding Range so seeking and progressive playback work. */
function proxyRequest(req, res, target, redirectsLeft, extraHeaders) {
  var parsed;
  try { parsed = url.parse(target); } catch (e) { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return sendJson(res, 400, { error: 'bad url' });
  }
  var headers = { 'User-Agent': 'OokaFeed/1.2.0 (Tizen TV)', 'Accept': '*/*' };
  if (req.headers.range) headers.Range = req.headers.range;
  if (extraHeaders) for (var hk in extraHeaders) if (extraHeaders[hk]) headers[hk] = extraHeaders[hk];
  var lib = parsed.protocol === 'https:' ? https : http;
  var upReq = lib.request({
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.path || '/',
    headers: headers
  }, function (up) {
    var status = up.statusCode || 502;
    if (status >= 300 && status < 400 && up.headers.location && redirectsLeft > 0) {
      up.resume();
      return proxyRequest(req, res, url.resolve(target, up.headers.location), redirectsLeft - 1, extraHeaders);
    }
    var out = corsHeaders({});
    ['content-type', 'content-length', 'content-range', 'accept-ranges'].forEach(function (h) {
      if (up.headers[h]) out[h.replace(/(^|-)([a-z])/g, function (m, a, b) { return a + b.toUpperCase(); })] = up.headers[h];
    });
    if (!out['Content-Type']) out['Content-Type'] = 'video/mp4';
    res.writeHead(status, out);
    if (req.method === 'HEAD') { up.resume(); return res.end(); }
    up.pipe(res);
    up.on('error', function () { try { res.end(); } catch (e) {} });
  });
  upReq.on('error', function () { sendJson(res, 502, { error: 'upstream error' }); });
  upReq.setTimeout(120000, function () { upReq.destroy(); });
  req.on('close', function () { try { upReq.destroy(); } catch (e) {} });
  upReq.end();
}

var server = http.createServer(function (req, res) {
  var parsed = url.parse(req.url || '/', true);
  var path = parsed.pathname || '/';
  if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders({})); return res.end(); }
  if (path === '/health') return sendJson(res, 200, { ok: true, app: 'Ooka Feed', version: '1.2.0' });
  if (path === '/feed') {
    return buildFeed(parsed.query.refresh === '1', function (err, payload) {
      if (err) return sendJson(res, 502, { error: err.message });
      sendJson(res, 200, payload);
    });
  }
  if (path === '/stream') {
    var entry = streamRegistry[parsed.query.id || ''];
    if (!entry) return sendJson(res, 404, { error: 'stream expired, refresh feed' });
    return proxyRequest(req, res, entry.url, MAX_REDIRECTS,
      { 'Referer': entry.referer, 'Cookie': entry.cookie, 'User-Agent': SOCIAL_UA });
  }
  if (path === '/proxy') {
    var target = parsed.query.url || '';
    if (!target) return sendJson(res, 400, { error: 'missing url' });
    return proxyRequest(req, res, target, MAX_REDIRECTS);
  }
  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, HOST, function () {
  console.log('Ooka Feed service on http://' + HOST + ':' + PORT);
});
