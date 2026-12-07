// Arcfin's Cast receiver: Google's receiver framework plays the stream; this adds what the app
// sends with it (receiver-logic.js parses it). With an app that sends nothing, it stays the
// plain receiver.
//
// With the app's details it talks to the user's own Jellyfin server, with the sign-in the
// app already puts in every stream address: it reports where playback is (so resume points
// and Watched work with the phone locked), reads the intro and credits markers, and fetches
// and plays the next episode. It reports to nobody else, and nothing goes through this
// website. A server on plain http can't be reached from this https page; the phone then keeps
// reporting and moving on, as before.
(function () {
  "use strict";
  const R = self.ArcfinReceiver;
  // Arcfin's extras must never stop a stream playing: each handler runs through this, and a
  // failure is logged and shown on the TV instead of breaking the load.
  const guard = (name, handler) => function (event) {
    try {
      const result = handler(event);
      if (result && typeof result.catch === "function") result.catch((error) => failed(name, error));
    } catch (error) {
      failed(name, error);
    }
  };
  const NAMESPACE = "urn:x-cast:com.psmattas.arcfin";
  const framework = cast.framework;
  const messages = framework.messages;
  const events = framework.events.EventType;
  const context = framework.CastReceiverContext.getInstance();
  const player = context.getPlayerManager();

  const $ = (id) => document.getElementById(id);
  const ui = {
    skip: $("skip"), skipLabel: $("skip-label"), skipHint: $("skip-hint"),
    upNext: $("up-next"), upNextImage: $("up-next-image"), upNextTitle: $("up-next-title"),
    upNextEpisode: $("up-next-episode"), upNextCount: $("up-next-count"), upNextLabel: $("up-next-label"),
    paused: $("paused"), pausedImage: $("paused-image"), pausedTitle: $("paused-title"), pausedSubtitle: $("paused-subtitle"),
    pausedBar: $("paused-bar"), pausedTime: $("paused-time"), pausedLabel: $("paused-label"),
    lyric: $("lyric"), notice: $("notice"),
  };

  function failed(name, error) {
    console.error("Arcfin: " + name, error);
    showNotice("Arcfin " + name + ": " + ((error && error.message) || error));
  }

  // A line along the bottom of the TV saying why something didn't play, with the receiver
  // framework's own code, so a report about it can say what happened.
  function showNotice(text) {
    ui.notice.textContent = text;
    show(ui.notice);
  }

  // What's playing now, from the app's details, and what's been done with it.
  let details = null;
  let item = null;
  let spans = null;
  let skipped = new Set();
  let next = null;
  let reported = false;
  let reachable = false;
  let lastReportAt = 0;
  let movingOn = false;
  let lyrics = null;

  async function server(path, options = {}) {
    const response = await fetch(details.server + path, {
      ...options,
      headers: { Authorization: R.authHeader(details), "Content-Type": "application/json", ...(options.headers || {}) },
    });
    if (!response.ok) throw new Error(path + " " + response.status);
    reachable = true;
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  // Tells the app what this receiver is doing, so it doesn't do the same.
  function sendStatus() {
    if (!details) return;
    context.sendCustomMessage(NAMESPACE, undefined, {
      type: "status", itemId: item && item.id,
      reports: reported, playsNext: !!details.playsNext && reachable,
    });
  }

  async function report(path, body) {
    if (!details || !details.reports || !item) return;
    try {
      await server(path, { method: "POST", body: JSON.stringify(body) });
      if (!reported) { reported = true; sendStatus(); }
    } catch (error) {
      console.warn("Arcfin: report failed", error);
    }
  }

  function position() { return player.getCurrentTimeSec() || 0; }

  function reportStopped() {
    if (!item || !reported) return;
    const stopping = item;
    report("/Sessions/Playing/Stopped", R.progressReport(details, stopping, position(), false));
  }

  // A new load from the app, or the next episode from here.
  player.setMessageInterceptor(messages.MessageType.LOAD, (request) => {
    try {
      if (item && !movingOn) reportStopped();
      details = R ? R.parseDetails(request.credentials) : null;
      item = details ? details.item : null;
      spans = null; skipped = new Set(); next = null; lyrics = null;
      reported = false; reachable = false; lastReportAt = 0; movingOn = false;
      hide(ui.skip); hide(ui.upNext); hide(ui.paused); hide(ui.lyric); hide(ui.notice);
    } catch (error) {
      details = null; item = null;
      failed("load", error);
    }
    return request;
  });

  player.addEventListener(events.PLAYER_LOAD_COMPLETE, guard("load complete", async () => {
    if (!details || !item) return;
    report("/Sessions/Playing", R.progressReport(details, item, position(), false));
    const isSong = item.type === "Audio";
    try {
      if (isSong) {
        lyrics = ((await server("/Audio/" + encodeURIComponent(item.id) + "/Lyrics")) || {}).Lyrics || null;
      } else {
        spans = R.segmentSpans(await server("/MediaSegments/" + encodeURIComponent(item.id)
          + "?includeSegmentTypes=Intro&includeSegmentTypes=Outro&includeSegmentTypes=Recap"
          + "&includeSegmentTypes=Preview&includeSegmentTypes=Commercial"));
      }
    } catch (error) {
      // No markers, no lyrics, or the server can't be reached from here.
    }
    if (details.playsNext && item.seriesId) {
      try {
        const page = await server("/Shows/" + encodeURIComponent(item.seriesId) + "/Episodes?userId="
          + encodeURIComponent(details.userId) + "&fields=ParentIndexNumber");
        next = R.nextEpisode((page && page.Items) || [], item.id);
      } catch (error) {
        next = null;
      }
    }
    sendStatus();
  }));

  player.addEventListener(events.TIME_UPDATE, guard("time", () => {
    if (!details || !item) return;
    const seconds = position();
    const duration = player.getDurationSec() || 0;

    if (Date.now() - lastReportAt > 10000) {
      lastReportAt = Date.now();
      report("/Sessions/Playing/Progress", R.progressReport(details, item, seconds, false));
    }

    const skip = R.autoSkip(spans, seconds, details.skip, skipped, !!next);
    if (skip) {
      skipped.add(skip.mark);
      player.seek(skip.to);
      return;
    }

    // The segment playing now: the app's Skip button does it; the TV says so.
    const segment = R.segmentAt(spans, seconds);
    if (segment && !(segment.kind === "credits" && next)) {
      ui.skipLabel.textContent = R.skipLabel(segment.kind, details.text);
      ui.skipHint.textContent = details.text.skipOnPhone || "";
      show(ui.skip);
    } else {
      hide(ui.skip);
    }

    if (next && R.showsUpNext(seconds, duration, spans && spans.credits ? spans.credits[0] : null)) {
      ui.upNextLabel.textContent = details.text.upNext || "Up Next";
      ui.upNextTitle.textContent = next.Name || "";
      ui.upNextEpisode.textContent = next.ParentIndexNumber != null && next.IndexNumber != null
        ? "S" + next.ParentIndexNumber + " · E" + next.IndexNumber : "";
      ui.upNextImage.src = details.server + "/Items/" + encodeURIComponent(next.Id) + "/Images/Primary?fillWidth=480";
      ui.upNextCount.textContent = String(Math.max(0, Math.ceil(duration - seconds)));
      show(ui.upNext);
    } else {
      hide(ui.upNext);
    }

    if (lyrics) {
      const line = R.lyricAt(lyrics, seconds);
      ui.lyric.textContent = line || "";
      if (line) show(ui.lyric); else hide(ui.lyric);
    }
  }));

  player.addEventListener(events.PAUSE, guard("pause", () => {
    if (!item) return;
    if (details) report("/Sessions/Playing/Progress", R.progressReport(details, item, position(), true));
    showPaused();
  }));

  player.addEventListener(events.PLAY, guard("play", () => {
    hide(ui.paused);
    if (details && item) report("/Sessions/Playing/Progress", R.progressReport(details, item, position(), false));
  }));

  player.addEventListener(events.SEEKED, guard("seek", () => {
    if (details && item) report("/Sessions/Playing/Progress", R.progressReport(details, item, position(), false));
  }));

  // Only the end of the stream counts as watched and plays the next episode. A stop is
  // reported by REQUEST_STOP and a new load by the interceptor; an error is reported where it
  // happened.
  player.addEventListener(events.MEDIA_FINISHED, guard("finished", (event) => {
    if (!details || !item) return;
    const reason = event && event.endedReason;
    if (reason === "END_OF_STREAM") {
      const duration = player.getDurationSec() || position();
      report("/Sessions/Playing/Stopped", R.progressReport(details, item, duration, false));
      if (next && details.playsNext) playNext(next);
    } else if (reason === "ERROR" && reported) {
      const at = event.currentMediaTime != null ? event.currentMediaTime : position();
      report("/Sessions/Playing/Stopped", R.progressReport(details, item, at, false));
    }
  }));

  player.addEventListener(events.REQUEST_STOP, guard("stop", () => reportStopped()));

  player.addEventListener(events.ERROR, (event) => {
    const code = event && (event.detailedErrorCode != null ? event.detailedErrorCode : event.reason);
    console.error("Arcfin: playback error", event);
    showNotice("Couldn’t play this (Cast error " + code + ")");
  });

  // The paused screen: the title, the show and episode, the poster and where it's up to.
  function showPaused() {
    const media = player.getMediaInformation();
    const metadata = (media && media.metadata) || {};
    ui.pausedLabel.textContent = (details && details.text.paused) || "Paused";
    ui.pausedTitle.textContent = metadata.title || "";
    ui.pausedSubtitle.textContent = metadata.subtitle || metadata.seriesTitle || metadata.artist || "";
    const image = metadata.images && metadata.images[0];
    if (image && image.url) { ui.pausedImage.src = image.url; show(ui.pausedImage); } else { hide(ui.pausedImage); }
    const duration = player.getDurationSec() || 0;
    const seconds = position();
    ui.pausedBar.style.width = duration > 0 ? Math.min(100, (seconds / duration) * 100) + "%" : "0";
    ui.pausedTime.textContent = duration > 0 ? R.clock(seconds) + " / " + R.clock(duration) : R.clock(seconds);
    show(ui.paused);
  }

  // The next episode, asked of the server the way the app asks for the first, with the same
  // subtitle language when one was on.
  async function playNext(episode) {
    movingOn = true;
    try {
      const info = await server("/Items/" + encodeURIComponent(episode.Id) + "/PlaybackInfo?userId="
        + encodeURIComponent(details.userId), {
        method: "POST",
        body: JSON.stringify({
          UserId: details.userId, DeviceProfile: details.deviceProfile, AutoOpenLiveStream: true,
          ...(details.maxBitrate ? { MaxStreamingBitrate: details.maxBitrate } : {}),
        }),
      });
      const source = info && info.MediaSources && info.MediaSources[0];
      if (!source) throw new Error("no media source");
      const url = R.streamURL(details, episode.Id, source);
      const subtitles = (source.MediaStreams || []).filter((stream) => stream.Type === "Subtitle" && stream.DeliveryUrl);
      const wanted = item.subtitleLanguage
        ? subtitles.find((stream) => stream.Language === item.subtitleLanguage) : null;

      const media = new messages.MediaInformation();
      media.contentId = url;
      media.contentUrl = url;
      media.contentType = R.contentType(url);
      media.streamType = messages.StreamType.BUFFERED;
      if (/\.m3u8(\?|$)/i.test(url)) {
        media.hlsSegmentFormat = messages.HlsSegmentFormat.TS_AAC;
        media.hlsVideoSegmentFormat = messages.HlsVideoSegmentFormat.MPEG2_TS;
      }
      const metadata = new messages.TvShowMediaMetadata();
      metadata.title = episode.Name;
      metadata.seriesTitle = episode.SeriesName;
      metadata.season = episode.ParentIndexNumber;
      metadata.episode = episode.IndexNumber;
      metadata.images = [new messages.Image(details.server + "/Items/" + encodeURIComponent(episode.Id)
        + "/Images/Primary?fillWidth=480")];
      media.metadata = metadata;
      media.customData = { arcfinItemId: episode.Id };
      media.tracks = subtitles.map((stream) => {
        const track = new messages.Track(stream.Index, messages.TrackType.TEXT);
        const delivery = stream.DeliveryUrl.startsWith("http") ? stream.DeliveryUrl : details.server + stream.DeliveryUrl;
        track.trackContentId = delivery + (delivery.includes("?") ? "&" : "?") + "api_key=" + encodeURIComponent(details.token);
        track.trackContentType = "text/vtt";
        track.subtype = messages.TextTrackType.SUBTITLES;
        track.name = stream.DisplayTitle || stream.Language || "";
        track.language = stream.Language || "";
        return track;
      });

      const nextItem = {
        id: episode.Id, type: "Episode", seriesId: episode.SeriesId || item.seriesId,
        mediaSourceId: source.Id, playSessionId: info.PlaySessionId, playMethod: R.playMethod(source),
        subtitleLanguage: item.subtitleLanguage,
      };
      if (wanted) nextItem.subtitleStreamIndex = wanted.Index;
      const request = new messages.LoadRequestData();
      request.media = media;
      request.autoplay = true;
      request.currentTime = 0;
      request.credentials = JSON.stringify({ ...details, item: nextItem });
      if (wanted) request.activeTrackIds = [wanted.Index];
      player.load(request);
    } catch (error) {
      console.warn("Arcfin: couldn't play the next episode", error);
      movingOn = false;
    }
  }

  function show(element) { element.hidden = false; }
  function hide(element) { element.hidden = true; }

  const options = new framework.CastReceiverOptions();
  // Stays connected through a long pause, so the phone's controls still work after it.
  options.maxInactivity = 3600;
  options.customNamespaces = { [NAMESPACE]: framework.system.MessageType.JSON };
  context.start(options);
})();
