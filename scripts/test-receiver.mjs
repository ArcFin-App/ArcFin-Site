// Tests for the Cast receiver's decisions (site/arcfin.psmattas.com/cast/receiver/receiver-logic.js).
// Run with Node 18 or later: node --test scripts/test-receiver.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const R = require("../site/arcfin.psmattas.com/cast/receiver/receiver-logic.js");

const details = (extra = {}) => JSON.stringify({
  v: 1, server: "https://jf.example.com/", token: "tok", userId: "u", item: { id: "ep1", mediaSourceId: "ms" }, ...extra,
});

test("details from the app are read; anything else is the plain receiver", () => {
  const parsed = R.parseDetails(details());
  assert.equal(parsed.server, "https://jf.example.com");
  assert.deepEqual(parsed.skip, {});
  for (const bad of [undefined, "", "not json", JSON.stringify({ v: 2, server: "s", token: "t", item: { id: "x" } }),
                     JSON.stringify({ v: 1, token: "t", item: { id: "x" } }), JSON.stringify({ v: 1, server: "s", token: "t" })]) {
    assert.equal(R.parseDetails(bad), null, String(bad));
  }
});

test("the sign-in goes in the Authorization header, with quotes taken out", () => {
  const header = R.authHeader({ token: 'a"b' });
  assert.match(header, /^MediaBrowser /);
  assert.match(header, /Token="ab"/);
});

test("a conversion plays from its own address; a file as it is, with the sign-in", () => {
  const d = R.parseDetails(details());
  assert.equal(R.streamURL(d, "x", { TranscodingUrl: "/videos/x/master.m3u8?a=1" }), "https://jf.example.com/videos/x/master.m3u8?a=1");
  assert.equal(R.streamURL(d, "x", { TranscodingUrl: "videos/x/master.m3u8" }), "https://jf.example.com/videos/x/master.m3u8");
  assert.equal(R.streamURL(d, "x", { Id: "ms", Container: "mp4,m4v" }),
               "https://jf.example.com/Videos/x/stream.mp4?static=true&mediaSourceId=ms&api_key=tok");
  assert.equal(R.contentType("https://a/b/master.m3u8?x=1"), "application/x-mpegurl");
  assert.equal(R.contentType("https://a/b/stream.mp4"), "video/mp4");
});

test("the play method is reported as the server names it", () => {
  assert.equal(R.playMethod({}), "DirectPlay");
  assert.equal(R.playMethod({ TranscodingUrl: "/x", TranscodeReasons: ["ContainerNotSupported"] }), "DirectStream");
  assert.equal(R.playMethod({ TranscodingUrl: "/x", TranscodeReasons: [] }), "DirectStream");
  assert.equal(R.playMethod({ TranscodingUrl: "/x", TranscodeReasons: ["VideoCodecNotSupported"] }), "Transcode");
});

const spans = R.segmentSpans({ Items: [
  { Type: "Recap", StartTicks: 0, EndTicks: 30e7 },
  { Type: "Intro", StartTicks: 30e7, EndTicks: 90e7 },
  { Type: "Intro", StartTicks: 500e7, EndTicks: 510e7 },
  { Type: "Outro", StartTicks: 1300e7, EndTicks: 1400e7 },
  { Type: "Commercial", StartTicks: 600e7, EndTicks: 630e7 },
  { Type: "Commercial", StartTicks: 900e7, EndTicks: 930e7 },
] });

test("segments: the first of each kind, and every ad break", () => {
  assert.deepEqual(spans.intro, [30, 90]);
  assert.equal(spans.commercials.length, 2);
  assert.equal(R.segmentAt(spans, 10).kind, "recap");
  assert.equal(R.segmentAt(spans, 30).kind, "recap", "recap comes first where they meet");
  assert.equal(R.segmentAt(spans, 60).kind, "intro");
  assert.equal(R.segmentAt(spans, 610).kind, "commercial");
  assert.equal(R.segmentAt(spans, 200), null);
  assert.equal(R.segmentAt(spans, 0.2), null);
  assert.equal(R.segmentAt(null, 60), null);
});

test("automatic skips: only the kinds turned on, each once, and credits left to Up Next", () => {
  const all = { intro: true, credits: true, recap: true, commercials: true };
  assert.deepEqual(R.autoSkip(spans, 60, all, new Set(), false), { mark: "intro@30", to: 90 });
  assert.equal(R.autoSkip(spans, 60, all, new Set(["intro@30"]), false), null);
  assert.equal(R.autoSkip(spans, 60, { credits: true }, new Set(), false), null);
  assert.deepEqual(R.autoSkip(spans, 1350, all, new Set(), false), { mark: "credits@1300", to: 1400 });
  assert.equal(R.autoSkip(spans, 1350, all, new Set(), true), null);
  assert.deepEqual(R.autoSkip(spans, 905, all, new Set(["commercial@600"]), false), { mark: "commercial@900", to: 930 });
});

test("every segment has the app's label for it", () => {
  const text = { skipIntro: "Skip Intro", skipCredits: "Skip Credits", skipRecap: "Skip Recap", skipPreview: "Skip Preview", skipAd: "Skip Ad" };
  for (const kind of ["intro", "credits", "recap", "preview", "commercial"]) assert.ok(R.skipLabel(kind, text), kind);
  assert.equal(R.skipLabel("other", text), "");
});

const episodes = [
  { Id: "s0e1", ParentIndexNumber: 0 }, { Id: "s1e1", ParentIndexNumber: 1 }, { Id: "s1e2", ParentIndexNumber: 1 },
  { Id: "s0e2", ParentIndexNumber: 0 }, { Id: "s2e1", ParentIndexNumber: 2 },
];

test("the next episode follows the show's order, with specials outside it unless one is playing", () => {
  assert.equal(R.nextEpisode(episodes, "s1e1").Id, "s1e2");
  assert.equal(R.nextEpisode(episodes, "s1e2").Id, "s2e1");
  assert.equal(R.nextEpisode(episodes, "s2e1"), null);
  assert.equal(R.nextEpisode(episodes, "s0e1").Id, "s1e1");
  assert.equal(R.nextEpisode(episodes, "missing"), null);
});

test("Up Next shows from the credits, or for the last 30 seconds", () => {
  assert.equal(R.showsUpNext(1290, 1400, 1300), false);
  assert.equal(R.showsUpNext(1300, 1400, 1300), true);
  assert.equal(R.showsUpNext(1369, 1400, null), false);
  assert.equal(R.showsUpNext(1371, 1400, null), true);
  assert.equal(R.showsUpNext(1400, 1400, null), false);
  assert.equal(R.showsUpNext(10, 0, null), false);
});

test("progress reports carry the stream's session, tracks and position in ticks", () => {
  const item = { id: "ep1", mediaSourceId: "ms", playSessionId: "ps", playMethod: "Transcode", audioStreamIndex: 1, subtitleStreamIndex: 3 };
  const report = R.progressReport({}, item, 12.5, true);
  assert.equal(report.PositionTicks, 125000000);
  assert.equal(report.IsPaused, true);
  assert.equal(report.PlaySessionId, "ps");
  assert.equal(report.SubtitleStreamIndex, 3);
  const plain = R.progressReport({}, { id: "ep1", mediaSourceId: "ms" }, 0, false);
  assert.equal(plain.PlayMethod, "DirectPlay");
  assert.equal("PlaySessionId" in plain, false);
});

test("lyrics: the last line that has started", () => {
  const lines = [{ Start: 0, Text: "a" }, { Start: 50e6, Text: "b" }, { Start: 100e6, Text: "c" }];
  assert.equal(R.lyricAt(lines, 0), "a");
  assert.equal(R.lyricAt(lines, 7), "b");
  assert.equal(R.lyricAt(lines, 99), "c");
  assert.equal(R.lyricAt([{ Text: "unsynced" }], 5), null);
  assert.equal(R.lyricAt(null, 5), null);
});

test("times read as the app shows them", () => {
  assert.equal(R.clock(5), "0:05");
  assert.equal(R.clock(605), "10:05");
  assert.equal(R.clock(3725), "1:02:05");
  assert.equal(R.clock(-3), "0:00");
});
