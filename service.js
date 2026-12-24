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
var MAX_JSON_BYTES = 9 * 1024 * 1024; /* Coverr vertical page is ~6.4MB HTML */

var SAMPLE_ITEMS = [
  {"id": "sample-audio-5s", "title": "عينة بصوت 1 (5 ثواني)", "author": "samplelib", "source": "sample", "videoUrl": "https://download.samplelib.com/mp4/sample-5s.mp4", "shareUrl": "https://www.youtube.com/@AMinuteOfEnglishWithMrAyman/shorts"},
  {"id": "sample-audio-10s", "title": "عينة بصوت 2 (10 ثواني)", "author": "samplelib", "source": "sample", "videoUrl": "https://download.samplelib.com/mp4/sample-10s.mp4", "shareUrl": "https://www.youtube.com/@AMinuteOfEnglishWithMrAyman/shorts"},
  {"id": "sample-audio-15s", "title": "عينة بصوت 3 (15 ثانية)", "author": "samplelib", "source": "sample", "videoUrl": "https://download.samplelib.com/mp4/sample-15s.mp4", "shareUrl": "https://www.youtube.com/@AMinuteOfEnglishWithMrAyman/shorts"}
];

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
    headers: { 'User-Agent': 'OokaFeed/1.1 (Tizen TV)', 'Accept': 'application/json, application/rss+xml, text/xml, */*' }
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

function cleanItem(raw, sourceName) {
  if (!raw || typeof raw !== 'object') return null;
  var videoUrl = typeof raw.videoUrl === 'string' ? raw.videoUrl : '';
  var shareUrl = typeof raw.shareUrl === 'string' ? raw.shareUrl : '';
  if (videoUrl && !/^https?:\/\//i.test(videoUrl)) videoUrl = '';
  if (shareUrl && !/^https?:\/\//i.test(shareUrl)) shareUrl = '';
  if (!videoUrl && !shareUrl) return null;
  return {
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


/* Live public-reels refresh, no API key: Coverr + Mixkit vertical pages.
 * Pexels/Pixabay APIs need a key and their pages are bot-walled (tested
 * 2026-12-24: 403), Coverr/Mixkit pages fetch fine. Parsed items merge with
 * feed.json; on any failure the curated feed.json items still play. */
function parseCoverrVertical(htmlText) {
  var items = [], re = /alt="([^"]+)" src="https:\/\/cdn\.coverr\.co\/videos\/(coverr-[^"/]+)\/thumbnail/g, m;
  while ((m = re.exec(htmlText))) {
    items.push({ id: 'coverr-' + m[2], title: decodeEntities(m[1]), author: 'Coverr', source: 'coverr',
      category: 'general', categoryAr: 'عام',
      videoUrl: 'https://cdn.coverr.co/videos/' + m[2] + '/360p.mp4',
      shareUrl: 'https://coverr.co/stock-video-footage/vertical',
      poster: 'https://cdn.coverr.co/videos/' + m[2] + '/thumbnail?width=480', width: 640, height: 1136 });
  }
  return items;
}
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
  { id: 'general', nameAr: 'عام' }
];

var cache = { at: 0, payload: null };

function buildFeed(force, cb) {
  if (!force && cache.payload && (Date.now() - cache.at) < CACHE_MS) return cb(null, cache.payload);
  var status = { feedJson: 'pending', youtubeRss: 'not-configured', extraFeeds: 0, fallbackSamples: false, coverrLive: 'pending', mixkitLive: 'pending' };
  var collected = [];

  function finish() {
    var seen = {}, items = [];
    for (var i = 0; i < collected.length; i++) {
      var it = collected[i];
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
    var payload = { app: 'Ooka Feed', version: '1.1.1', generatedAt: new Date().toISOString(), sources: status, categories: cats, items: items };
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
    var coverrUrl = sources.coverrVerticalUrl || 'https://coverr.co/stock-video-footage/vertical';
    var mixkitUrl = sources.mixkitVerticalUrl || 'https://mixkit.co/free-stock-video/vertical/';
    jobs.push(function (next) {
      fetchText(coverrUrl, MAX_REDIRECTS, function (e5, htmlText) {
        if (e5) { status.coverrLive = 'error: ' + e5.message; return next(); }
        var list = parseCoverrVertical(htmlText);
        status.coverrLive = 'ok (' + list.length + ')';
        for (var q = 0; q < list.length; q++) { var x = cleanItem(list[q], 'coverr'); if (x) collected.push(x); }
        next();
      });
    });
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
function proxyRequest(req, res, target, redirectsLeft) {
  var parsed;
  try { parsed = url.parse(target); } catch (e) { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return sendJson(res, 400, { error: 'bad url' });
  }
  var headers = { 'User-Agent': 'OokaFeed/1.1 (Tizen TV)', 'Accept': '*/*' };
  if (req.headers.range) headers.Range = req.headers.range;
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
      return proxyRequest(req, res, url.resolve(target, up.headers.location), redirectsLeft - 1);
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
  upReq.setTimeout(60000, function () { upReq.destroy(); });
  req.on('close', function () { try { upReq.destroy(); } catch (e) {} });
  upReq.end();
}

var server = http.createServer(function (req, res) {
  var parsed = url.parse(req.url || '/', true);
  var path = parsed.pathname || '/';
  if (req.method === 'OPTIONS') { res.writeHead(204, corsHeaders({})); return res.end(); }
  if (path === '/health') return sendJson(res, 200, { ok: true, app: 'Ooka Feed', version: '1.1.1' });
  if (path === '/feed') {
    return buildFeed(parsed.query.refresh === '1', function (err, payload) {
      if (err) return sendJson(res, 502, { error: err.message });
      sendJson(res, 200, payload);
    });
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
