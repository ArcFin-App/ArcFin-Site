// The decisions Arcfin's Cast receiver makes, kept apart from Google's receiver framework so
// they can be tested on their own (scripts/test-receiver.mjs). Nothing here talks to a
// server or to the TV; receiver.js does that.
(function (root) {
  "use strict";

  // What the app sends with a load (its credentials field). Anything else, or an older app
  // that sends nothing, gets the plain receiver: it plays what it's given and nothing more.
  function parseDetails(credentials) {
    if (typeof credentials !== "string" || credentials === "") return null;
    let details;
    try { details = JSON.parse(credentials); } catch (error) { return null; }
    if (!details || details.v !== 1 || typeof details.server !== "string" || typeof details.token !== "string"
        || !details.item || typeof details.item.id !== "string") return null;
    details.server = details.server.replace(/\/+$/, "");
    details.skip = details.skip || {};
    details.text = details.text || {};
    return details;
  }

  // The header the server knows the app by, with the profile's own sign-in.
  function authHeader(details) {
    return 'MediaBrowser Client="Arcfin", Device="Chromecast", DeviceId="arcfin-cast", Version="1", Token="'
      + details.token.replace(/"/g, "") + '"';
  }

  // The address to play from the server's PlaybackInfo answer for one media source: its
  // conversion when it has one, or the file itself.
  function streamURL(details, itemId, source) {
    if (source.TranscodingUrl) {
      const path = source.TranscodingUrl.startsWith("/") ? source.TranscodingUrl : "/" + source.TranscodingUrl;
      return details.server + path;
    }
    const container = (source.Container || "mp4").split(",")[0];
    return details.server + "/Videos/" + encodeURIComponent(itemId) + "/stream." + container
      + "?static=true&mediaSourceId=" + encodeURIComponent(source.Id)
      + "&api_key=" + encodeURIComponent(details.token);
  }

  function playMethod(source) {
    if (!source.TranscodingUrl) return "DirectPlay";
    const reasons = (source.TranscodeReasons || []).filter(Boolean);
    return reasons.length === 0 || (reasons.length === 1 && reasons[0] === "ContainerNotSupported")
      ? "DirectStream" : "Transcode";
  }

  function contentType(url) {
    return /\.m3u8(\?|$)/i.test(url) ? "application/x-mpegurl" : "video/mp4";
  }

  // The server's Media Segments, as spans in seconds. The first of each kind is the one to
  // skip; every ad break is kept.
  function segmentSpans(page) {
    const spans = { commercials: [] };
    for (const segment of (page && page.Items) || []) {
      const span = [segment.StartTicks / 1e7, Math.max(segment.EndTicks, segment.StartTicks) / 1e7];
      const kind = { Intro: "intro", Recap: "recap", Outro: "credits", Preview: "preview" }[segment.Type];
      if (kind && !spans[kind]) spans[kind] = span;
      if (segment.Type === "Commercial") spans.commercials.push(span);
    }
    return spans;
  }

  const inside = (span, seconds) => span && seconds >= span[0] && seconds <= span[1];

  // The segment playing now, recap first since it comes before the intro.
  function segmentAt(spans, seconds) {
    if (!spans || seconds <= 0.5) return null;
    for (const kind of ["recap", "intro", "credits", "preview"]) {
      if (inside(spans[kind], seconds)) return { kind, span: spans[kind] };
    }
    const ad = (spans.commercials || []).find((span) => inside(span, seconds));
    return ad ? { kind: "commercial", span: ad } : null;
  }

  // What to skip by itself at `seconds`, as the app does: each segment once, only the kinds
  // turned on. Credits are left to Up Next when the next episode follows.
  function autoSkip(spans, seconds, skip, skipped, playsNext) {
    const segment = segmentAt(spans, seconds);
    if (!segment) return null;
    const mark = segment.kind + "@" + segment.span[0];
    if (skipped.has(mark)) return null;
    const on = { commercial: skip.commercials, recap: skip.recap, intro: skip.intro, credits: skip.credits }[segment.kind];
    if (!on || (segment.kind === "credits" && playsNext)) return null;
    return { mark, to: segment.span[1] };
  }

  function skipLabel(kind, text) {
    return { intro: text.skipIntro, credits: text.skipCredits, recap: text.skipRecap,
             preview: text.skipPreview, commercial: text.skipAd }[kind] || "";
  }

  // The episode after this one in the show, in order. Specials sit outside the run of the
  // show unless one is what's playing, as in the app.
  function nextEpisode(episodes, currentId) {
    const current = episodes.find((episode) => episode.Id === currentId);
    if (!current) return null;
    const run = current.ParentIndexNumber === 0 ? episodes : episodes.filter((episode) => episode.ParentIndexNumber !== 0);
    const index = run.findIndex((episode) => episode.Id === currentId);
    return index >= 0 && index + 1 < run.length ? run[index + 1] : null;
  }

  // Up Next shows from the credits, or for the last 30 seconds when the server marks none.
  function showsUpNext(seconds, duration, creditsStart) {
    if (!duration) return false;
    const from = creditsStart != null && creditsStart < duration ? creditsStart : duration - 30;
    return seconds >= from && seconds < duration;
  }

  function progressReport(details, item, seconds, isPaused) {
    const report = {
      ItemId: item.id, MediaSourceId: item.mediaSourceId, PositionTicks: Math.round(seconds * 1e7),
      IsPaused: !!isPaused, PlayMethod: item.playMethod || "DirectPlay", CanSeek: true,
    };
    if (item.playSessionId) report.PlaySessionId = item.playSessionId;
    if (item.audioStreamIndex != null) report.AudioStreamIndex = item.audioStreamIndex;
    if (item.subtitleStreamIndex != null) report.SubtitleStreamIndex = item.subtitleStreamIndex;
    return report;
  }

  // The line of synced lyrics for `seconds`: the last one that has started.
  function lyricAt(lines, seconds) {
    let current = null;
    for (const line of lines || []) {
      if (line.Start != null && line.Start / 1e7 <= seconds) current = line;
    }
    return current ? current.Text : null;
  }

  function clock(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? h + ":" + pad(m) + ":" + pad(s) : m + ":" + pad(s);
  }

  const api = { parseDetails, authHeader, streamURL, playMethod, contentType, segmentSpans, segmentAt, autoSkip,
                skipLabel, nextEpisode, showsUpNext, progressReport, lyricAt, clock };
  // Always on the page's global too: a script that defines `module` there mustn't hide it.
  if (root) root.ArcfinReceiver = api;
  if (typeof module !== "undefined" && module && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : this);
