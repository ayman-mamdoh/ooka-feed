'use strict';
/*
 * Ooka Feed - TizenBrew background service.
 *
 * Why a service: Facebook/Instagram/X refuse the TV's old browser, so the
 * app never opens their sites. Instead this service (running on the TV)
 * fetches a configurable list of DIRECT video URLs and hands them to the
 * app, which plays the mp4 itself. No site, no login, no old-browser page.
 *
 *   GET http://127.0.0.1:8140/health
 *   GET http://127.0.0.1:8140/feed            -> {items:[...], sources:{...}}
 *   GET http://127.0.0.1:8140/feed?refresh=1  -> bypass the 10-minute cache
 *   GET http://127.0.0.1:8140/proxy?url=<url-encoded mp4>  (Range forwarded)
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
/* v1.4.0: port moved to 8140. After module updates the OLD service
 * instance kept holding the old port and answered the new app with
 * stale items (no directUrl: TV showed direct=none, try 1/1). A fresh
 * port forces the new service; the app only probes 8140/8141. */
var PORT = parseInt(process.env.OOKA_FEED_PORT, 10) || 8140;
var FEED_JSON_URL = process.env.OOKA_FEED_URL ||
  'https://raw.githubusercontent.com/ayman-mamdoh/ooka-feed/main/feed.json?v=140' /* jsDelivr @main served stale v3 feed (0 social) on 2026-12-24 */;
var CACHE_MS = 10 * 60 * 1000;
var MAX_REDIRECTS = 5;
var MAX_JSON_BYTES = 4 * 1024 * 1024; /* feed.json cap */

function abortReq(r){try{if(r.destroy)r.destroy();else if(r.abort)r.abort();}catch(e){}}
process.on('uncaughtException',function(e){try{console.log('Ooka Feed uncaught: '+(e&&e.message));}catch(x){}});
var FALLBACK_SOCIAL_URLS = ["https://www.facebook.com/reel/1416897767020267/", "https://www.instagram.com/reel/DXsYn-ejWtZ/", "https://www.tiktok.com/@khaby.lame/video/6950627842518568197", "https://x.com/Barket/status/2131225077006168556", "https://www.facebook.com/reel/969250142613920/", "https://www.instagram.com/reel/DXKBRdPiIRr/", "https://www.tiktok.com/@khaby.lame/video/7043830473235205382", "https://x.com/SigmaMino/status/2129547287504326991", "https://www.facebook.com/reel/894434405957454/", "https://www.instagram.com/reel/DgHAJn_tm69/", "https://x.com/SpaceX/status/2115476295169814978", "https://www.facebook.com/reel/1908223760619100/", "https://www.instagram.com/reel/DdkJL4gR4Zv/", "https://www.tiktok.com/@seethehappening/video/7558181947047021879", "https://www.facebook.com/reel/2092463121323321/", "https://www.tiktok.com/@cuteandchubbycat/video/7611974682409061645", "https://www.facebook.com/reel/688594697490113/", "https://www.instagram.com/reel/DOrD8anCKNH/", "https://www.tiktok.com/@khaby.lame/video/7580406160730148118", "https://www.facebook.com/reel/1038885249177490/", "https://www.facebook.com/reel/2023463054906734/", "https://www.instagram.com/reel/DWtfiO0Diz5/", "https://www.facebook.com/reel/1035912325646872/", "https://www.facebook.com/reel/1332236995694572/", "https://www.facebook.com/reel/1107662662219489/", "https://www.instagram.com/reel/DfxavOtp3FA/", "https://www.facebook.com/reel/1179272811062417/"];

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
  var finished=false; function fin(e,t,u){if(!finished){finished=true;cb(e,t,u)}}
  var req = lib.get({
    hostname: parsed.hostname,
    port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
    path: parsed.path || '/',
    headers: { 'User-Agent': 'OokaFeed/1.4.0 (Tizen TV)', 'Accept': 'application/json, application/rss+xml, text/xml, */*' }
  }, function (up) {
    var status = up.statusCode || 0;
    if (status >= 300 && status < 400 && up.headers.location && redirectsLeft > 0) {
      up.resume();
      finished=true; return fetchText(url.resolve(target, up.headers.location), redirectsLeft - 1, cb);
    }
    if (status < 200 || status >= 300) {
      up.resume();
      return fin(new Error('http ' + status));
    }
    var chunks = [], total = 0, done = false;
    up.on('data', function (c) {
      total += c.length;
      if (total > MAX_JSON_BYTES && !done) { done = true; abortReq(req); fin(new Error('too large')); return; }
      chunks.push(c);
    });
    up.on('end', function () { if (!done) { done = true; fin(null, Buffer.concat(chunks).toString('utf8'), target); } });
    up.on('error', function (e) { if (!done) { done = true; fin(e); } });
  });
  req.on('error', function (e) { fin(e); });
  req.setTimeout(6000, function () { abortReq(req); fin(new Error('timeout')); });
}

/* v1.4.0 social only. */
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
  return null; /* v1.4.0 social only: direct/general items dropped */
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .trim();
}

var CATEGORIES = [
  { id: 'all', nameAr: 'الكل' }, { id: 'facebook', nameAr: 'فيسبوك' },
  { id: 'instagram', nameAr: 'إنستجرام' }, { id: 'tiktok', nameAr: 'تيك توك' },
  { id: 'x', nameAr: 'إكس' }
];


/* ===== Social reels resolver v1.4.0 (prototype, live-tested 2026-12-24) ===== */
var SOCIAL_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 4.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/2.1 TV Safari/537.36 OokaFeed/1.4.0';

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
    up.on('data', function (c) { total += c.length; if (total > 6 * 1024 * 1024) { abortReq(req); fin(new Error('too large')); return; } chunks.push(c); });
    up.on('end', function () {
      var text = Buffer.concat(chunks).toString('utf8');
      if (st < 200 || st >= 300) return fin(new Error('http ' + st + ' ' + text.slice(0, 160).replace(/\s+/g, ' ')));
      fin(null, text, target, up.headers['set-cookie'] || []);
    });
    up.on('error', fin);
  });
  req.on('error', fin);
  req.setTimeout(8000, function () { abortReq(req); fin(new Error('timeout')); });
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
        /* v1.4.0: smallest rendition - Tizen 4 HTML5 gave MEDIA_ERR_DECODE
           (code 3) on 720p High-profile social files; SD decodes. */
        if (!best || (hgt > 0 && hgt < (best.height || 99999)))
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
      var play = '';
      /* v1.4.0: smallest bitrateInfo rendition if several are offered. */
      var bi = html.match(/"Bitrate":(\d+)[\s\S]{0,400}?"UrlList":\["([^"]+)"/g);
      if (bi && bi.length > 1) {
        var cands = bi.map(function (b) {
          var mm = b.match(/"Bitrate":(\d+)[\s\S]*?"UrlList":\["([^"]+)"/);
          return mm ? { br: parseInt(mm[1], 10), u: unescapeJson(mm[2]) } : null;
        }).filter(Boolean).sort(function (a, b) { return a.br - b.br; });
        if (cands.length) play = cands[0].u;
      }
      if (!play) play = firstMatch(html, [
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
    var v = '';
    /* v1.4.0: if video_versions are present pick the smallest width
       (SD decodes on Tizen 4; 720p High gave code 3). Embed pages
       currently expose only one 720p video_url - then that is used. */
    var vv = html.match(/"video_versions":\[([\s\S]*?)\]/);
    if (vv) {
      var entries = vv[1].match(/\{[^{}]*\}/g) || [];
      var parsed = entries.map(function (e) {
        var w = (e.match(/"width":(\d+)/) || [])[1];
        var u = (e.match(/"url":"([^"]+)"/) || [])[1];
        return u ? { w: parseInt(w, 10) || 99999, u: unescapeJson(u) } : null;
      }).filter(Boolean).sort(function (a, b) { return a.w - b.w; });
      if (parsed.length) v = parsed[0].u;
    }
    if (!v) v = firstMatch(html, [
      /video_url\\":\\"(https:[^"]+?)\\"/, /"video_url":"([^"]+)"/,
      /property="og:video" content="([^"]+)"/,
      /"contentUrl":"([^"]+\.mp4[^"]*)"/, /(https:(?:\\\/|\/)scontent[^" ]+\.mp4[^" ]*)/]);
    var poster = firstMatch(html, [/property="og:image" content="([^"]+)"/, /"display_url":"([^"]+)"/]);
    var author = firstMatch(html, [/"username":"([^"]+)"/]);
    if (!v) return cb(new Error('ig: embed page has no video_url (login wall?)'));
    cb(null, item('instagram', m[1], 'Instagram Reel', author, v, shareUrl, poster));
  });
}

/* ---- Facebook: plugins/video.php sd_src first (v1.4.0) ---- */
function resolveFacebook(shareUrl, cb) {
  var plugin = 'https://www.facebook.com/plugins/video.php?href=' + encodeURIComponent(shareUrl) + '&show_text=0';
  socialFetch(plugin, { 'Referer': 'https://www.facebook.com/' }, 5, function (err, html) {
    if (err) return cb(new Error('fb plugin: ' + err.message));
    /* v1.4.0: SD first. Live probe 2026-12-24: hd_src = 720x1280
       H.264 High (TV HTML5 code 3 decode error), sd_src = 360x640
       H.264 Main - the rendition Tizen 4 can actually decode.
       No transcode possible (no ffmpeg on TV), so pick SD at source. */
    var v = firstMatch(html, [
      /"sd_src":"([^"]+)"/, /"browser_native_sd_url":"([^"]+)"/,
      /"playable_url":"([^"]+)"/,
      /"hd_src":"([^"]+)"/, /"browser_native_hd_url":"([^"]+)"/,
      /property="og:video" content="([^"]+)"/,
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

var cacheByLimit = {};

function buildFeed(force, limit, cb) {
  limit = Math.max(1, Math.min(36, parseInt(limit,10) || 36));
  var cached = cacheByLimit[limit];
  if (!force && cached && (Date.now() - cached.at) < CACHE_MS) return cb(null, cached.payload);
  var startedAt = Date.now();
  var status = { feedJson: 'pending', fallbackSocial: false, social: 'pending', autoRefreshMinutes: 10, limit: limit, ms: 0 };
  var collected = [];

  function finish() {
    var seen = {}, items = [];
    for (var i = 0; i < collected.length; i++) {
      var it = collected[i];
      if (!(it.social && /^http:\/\/127\.0\.0\.1:\d+\/stream\?id=/.test(it.videoUrl||''))) continue;
      var key = it.videoUrl || it.shareUrl || it.id;
      if (seen[key]) continue;
      seen[key] = true;
      items.push(it);
    }
    var cats = CATEGORIES.map(function (c) {
      var n = 0; for (var q = 0; q < items.length; q++) if (c.id === 'all' || items[q].category === c.id) n++;
      return { id: c.id, nameAr: c.nameAr, count: n };
    });
    status.ms = Date.now() - startedAt;
    var payload = { app: 'Ooka Feed', version: '1.4.0', generatedAt: new Date().toISOString(), sources: status, categories: cats, items: items };
    cacheByLimit[limit] = { at: Date.now(), payload: payload };
    cb(null, payload);
  }

  fetchText(FEED_JSON_URL, MAX_REDIRECTS, function (err, text) {
    var doc = null;
    if (!err) { try { doc = JSON.parse(text); } catch (e) { err = e; } }
    if (err || !doc) {
      status.feedJson = 'error: ' + (err ? err.message : 'bad json');
      status.fallbackSocial = true;
      doc = { items: [], sources: { socialUrls: FALLBACK_SOCIAL_URLS } };
    } else status.feedJson = 'ok';
    var rawItems = doc.items || [];
    for (var k = 0; k < rawItems.length; k++) {
      var it = cleanItem(rawItems[k], 'feed'); if (it) collected.push(it);
    }
    var sources = doc.sources || {};
    var jobs = [];

    /* Live social refresh jobs (also run on normal load; ?refresh=1 bypasses cache).
     * Curated feed.json items come first, so their categories win on dedupe. */
    var socialUrls = (sources.socialUrls || []).slice(0, limit);
    if (!socialUrls.length) { socialUrls = FALLBACK_SOCIAL_URLS.slice(0, limit); status.fallbackSocial = true; }
    if (socialUrls.length) {
      jobs.push(function (next) {
        var ok = 0, fail = [], idx = 0, active = 0, results = new Array(socialUrls.length);
        function doneAll() {
          status.social = 'ok (' + ok + '/' + socialUrls.length + ')' + (fail.length ? ' fail: ' + fail.join(' | ') : '');
          for (var r = 0; r < results.length; r++) if (results[r]) collected.push(results[r]);
          next();
        }
        function step() {
          while (active < 4 && idx < socialUrls.length) {
            (function (myIdx) {
              active++;
              var u = socialUrls[myIdx];
              resolveSocial(u, function retry(e7, it) {
                if ((e7 || !it || !it.videoUrl) && !retry.done) { retry.done = true;
                  return setTimeout(function(){ resolveSocial(u, retry); }, 500); }
                active--;
                if (e7 || !it || !it.videoUrl) { fail.push(u.split('/')[2] + ': ' + (e7 ? e7.message : 'no mp4')); }
                else {
                  streamRegistry[it.id] = { url: it.videoUrl, referer: it.referer || it.shareUrl, cookie: it.cookie || '', at: Date.now() };
                  /* v1.4.0: keep direct CDN url too. TV playback via /stream
                     failed for every social item though stream returned 206
                     locally, so the app now tries HTML5/AVPlay DIRECT first
                     and only falls back to the loopback stream (needed for
                     TikTok's anonymous-cookie CDN). */
                  it.directUrl = it.videoUrl;
                  it.videoUrl = 'http://127.0.0.1:' + PORT + '/stream?id=' + encodeURIComponent(it.id);
                  it.social = true; it.category = it.source;
                  it.categoryAr = {facebook:'فيسبوك',instagram:'إنستجرام',tiktok:'تيك توك',x:'إكس'}[it.source] || it.source;
                  delete it.cookie; delete it.referer;
                  results[myIdx] = it; ok++;
                }
                if (idx >= socialUrls.length && active === 0) doneAll(); else step();
              });
            })(idx++);
          }
        }
        step();
      });
    }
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
  var headers = { 'User-Agent': 'OokaFeed/1.4.0 (Tizen TV)', 'Accept': '*/*' };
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
  upReq.setTimeout(120000, function () { abortReq(upReq); });
  req.on('close', function () { try { abortReq(upReq); } catch (e) {} });
  upReq.end();
}

var server = http.createServer(function (req, res) {
  var parsed = url.parse(req.url || '/', true);
  var path = parsed.pathname || '/';
  if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders({})); return res.end(); }
  if (path === '/health') return sendJson(res, 200, { ok: true, app: 'Ooka Feed', version: '1.4.0', port: PORT });
  if (path === '/feed') {
    return buildFeed(parsed.query.refresh === '1', parsed.query.limit, function (err, payload) {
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

server.on('error', function (err) {
  if (err && err.code === 'EADDRINUSE' && PORT === 8140) {
    /* Something already holds 8140: fall back to 8141 (app probes both,
       and the app accepts any service version). */
    PORT = 8141;
    try { server.listen(PORT, HOST); } catch (e) {}
    return;
  }
  try { console.log('Ooka Feed service error: ' + (err && err.code || 'unknown')); } catch (e) {}
});
server.listen(PORT, HOST, function () {
  try { console.log('Ooka Feed service on http://' + HOST + ':' + PORT); } catch (e) {}
});
module.exports = server;
