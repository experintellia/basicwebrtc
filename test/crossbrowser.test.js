// Cross-browser calls: Chromium <-> Firefox (FIREFOX=1, Playwright's Firefox, not as root) and Chromium <-> real Safari (SAFARI=1, macOS).
// Safari is driven through safaridriver's WebDriver HTTP API with plain fetch, no extra dependency.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const zlib = require('node:zlib');
const { chromium, firefox } = require('playwright-core');

const PORT = 3100 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}/`;
const WD = `http://127.0.0.1:${PORT + 1000}`;
let chrome, fox, driver, session;

async function wd(method, path, body) {
  const res = await fetch(WD + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const { value } = await res.json();
  if (!res.ok) throw new Error(`webdriver ${path}: ${JSON.stringify(value)}`);
  return value;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    if ((last = await fn())) return last;
    await sleep(250);
  }
  assert.fail(`timed out waiting for ${what} (last=${last})`);
}

const CONNECTED = 'Object.values(pcs).filter(p => p.isConnected).length';
// Audio both ways, seen from Chromium's stats (engine-independent): RTP received, and the peer's receiver reports on what Chromium sent.
const AUDIO_BOTH_WAYS = async () => { let rx = 0, tx = 0; for (const p of __raw) (await p.getStats()).forEach(r => {
  if (r.kind == 'audio' && r.type == 'inbound-rtp') rx += r.packetsReceived;
  if (r.kind == 'audio' && r.type == 'remote-inbound-rtp') tx++;
}); return rx > 0 && tx > 0; };
// Every video tile is actually playing frames (own camera and the peer's), seen from inside the browser.
const VIDEOS_PLAYING = `(() => { const v = [...document.querySelectorAll('#mediaDiv video')]; return v.length == 2 && v.every(v => !v.paused && v.videoWidth > 0); })()`;
const REMOTE_VIDEO = () => [...document.querySelectorAll('#mediaDiv video')].some(v => v.srcObject && v.videoWidth > 0 && !v.classList.contains('mirror'));
// Init script (as in e2e.test.js): keeps the raw RTCPeerConnections in window.__raw.
const trackPcs = () => { const O = RTCPeerConnection; window.__raw = []; window.RTCPeerConnection = function (c) { const p = new O(c); __raw.push(p); return p; }; };
// Printed on failure: ICE and DTLS state, candidates and stats: RTP in/out (packets, frames and keyframes decoded), candidate pairs, data channel.
const STATE = `Promise.all((window.__raw || []).map(async p => ({ sig: p.signalingState, ice: p.iceConnectionState, conn: p.connectionState, gather: p.iceGatheringState,
  local: p.localDescription?.sdp.match(/a=candidate.*/g), remote: p.remoteDescription?.sdp.match(/a=candidate.*/g),
  stats: [...(await p.getStats().catch(() => [])).values()].filter(s => /^((in|out)bound-rtp|candidate-pair|transport|data-channel|(local|remote)-candidate)$/.test(s.type)) }))).then(JSON.stringify)`;
// The peer's ICE username once ICE is up and nothing is being negotiated: an ICE restart changes it.
const ICE_UP = `(p => p.signalingState == 'stable' && ['connected', 'completed'].includes(p.iceConnectionState) && p.remoteDescription.sdp.match(/a=ice-ufrag:(\\S+)/)[1])(__raw.at(-1))`;

// The element's clock while it plays (a video: with frames), else -1.
const clock = sel => `(m => m && !m.paused && (m.tagName == 'AUDIO' || m.videoWidth > 0) ? m.currentTime : -1)(document.querySelector(${JSON.stringify(sel)}))`;
const plays = async (b, sel) => { const t = await b.evaluate(clock(sel)); await sleep(400); return t >= 0 && await b.evaluate(clock(sel)) > t; };
// Sound arrives: RTP packets with energy in them, not silence.
const AUDIO_IN = `Promise.all(__raw.map(p => p.getStats())).then(rs => { let n = 0, e = 0; for (const r of rs) r.forEach(s => { if (s.type == 'inbound-rtp' && s.kind == 'audio') n += s.packetsReceived, e += s.totalAudioEnergy || 0; }); return n > 0 && e > 0; })`;
const MEDIA = `Promise.all((window.__raw || []).map(p => p.getStats())).then(rs => JSON.stringify({
  els: [...document.querySelectorAll('video, audio')].map(m => ({ tag: m.tagName, id: m.id, cls: m.className, shown: !!m.offsetParent, paused: m.paused, muted: m.muted, vol: m.volume, w: m.videoWidth, ready: m.readyState, t: m.currentTime, err: m.error?.message,
    tracks: m.srcObject?.getTracks().map(t => [t.kind, t.readyState, t.muted ? 'muted' : '', t.enabled ? '' : 'disabled'].join(' ')) })),
  mic: webRTCConfig.stream?.getTracks().map(t => [t.label, t.readyState, t.muted ? 'muted' : '', t.enabled ? '' : 'disabled'].join(' ')),
  meter: document.getElementById('micMeter').value, chimeCtx: typeof audioOut == 'undefined' ? null : audioOut?.state, camActive,
  rtp: rs.flatMap(r => [...r.values()]).filter(s => /^(in|out)bound-rtp$|^media-source$/.test(s.type)).map(s => ({ type: s.type, kind: s.kind, mid: s.mid, sent: s.packetsSent, recv: s.packetsReceived, energy: s.totalAudioEnergy, level: s.audioLevel, frames: s.framesDecoded ?? s.framesEncoded, active: s.active })),
}))`;
before(async () => {
  if (!process.env.FIREFOX && !process.env.SAFARI) return;
  require('./boot')({ listen_port: PORT });
  chrome = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/opt/pw-browsers/chromium',
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  if (process.env.FIREFOX) fox = await firefox.launch({ firefoxUserPrefs: {
    'media.navigator.streams.fake': true,
    'media.navigator.permission.disabled': true,
    'media.peerconnection.ice.obfuscate_host_addresses': false, // plain host candidates, no mDNS
    'media.peerconnection.ice.loopback': true,
    'media.autoplay.default': 0,
  } });
  if (process.env.SAFARI) {
    driver = spawn('safaridriver', ['-p', String(PORT + 1000)], { stdio: 'inherit' });
    await waitFor(() => fetch(WD + '/status').then(r => r.ok, () => false), 'safaridriver');
    // Safari under automation uses mock capture devices; these drop the insecure-origin and host-candidate filters.
    const caps = { capabilities: { alwaysMatch: {
      browserName: 'safari',
      'webkit:WebRTC': { DisableInsecureMediaCapture: true, DisableICECandidateFiltering: true },
    } } };
    // ponytail: one retry of the session only (never of a test): on CI, launching Safari sometimes times out (#82)
    ({ sessionId: session } = await wd('POST', '/session', caps).catch(async e => {
      console.log('webdriver session failed, retrying once:', e.message);
      await sleep(2000);
      return wd('POST', '/session', caps);
    }));
  }
});

after(async () => {
  if (session) await wd('DELETE', `/session/${session}`).catch(() => { });
  driver?.kill();
  await fox?.close();
  await chrome?.close();
});

// A call between Chromium and the other browser. Who joins first decides who sends the offer, so both orders run.
// The other browser then turns its camera on: it sends on the video slot it answered (#57), no renegotiation.
async function call(other, otherFirst) {
  const room = 'x' + Date.now(), log = [];
  const page = await (await chrome.newContext()).newPage();
  page.on('console', m => log.push('[chromium] ' + m.text()));
  await page.addInitScript(trackPcs);
  const joinChromium = () => page.goto(`${BASE}#roomname=${room}`).then(() => page.click('#joinBtn'));
  const joinOther = async () => { // through the lobby: it shows once the mic is there
    await other.go(`${BASE}#roomname=${room}`);
    await waitFor(() => other.evaluate("!document.getElementById('lobby').hidden"), 'other browser in the lobby');
    if (other == safari) await other.evaluate(`(${trackPcs})()`); // no init scripts over WebDriver: before the join is soon enough
    await other.evaluate("document.getElementById('joinBtn').click()");
  };
  if (otherFirst) { await joinOther(); await joinChromium(); } else { await joinChromium(); await joinOther(); }
  try {
    await waitFor(() => page.evaluate(CONNECTED), 'chromium connected');
    await waitFor(() => other.evaluate(CONNECTED), 'other browser connected');
    await waitFor(() => page.evaluate(AUDIO_BOTH_WAYS), 'audio both ways');
    await other.evaluate("camActive || document.getElementById('addRemoveCameraBtn').click()"); // on, not toggled: the last call's camera state is remembered
    await waitFor(() => page.evaluate(REMOTE_VIDEO), 'video from the other browser');
    const ufrags = [await page.evaluate(ICE_UP), await other.evaluate(ICE_UP)]; // #88: the initiator restarts ICE, as after an outage
    await (otherFirst ? other : page).evaluate('__raw.at(-1).restartIce()');
    await waitFor(async () => [await page.evaluate(ICE_UP), await other.evaluate(ICE_UP)].every((u, i) => u && u != ufrags[i]), 'ICE restarted and up on both sides');
    const OWN_CLOCK = "document.querySelector('.selfPreview video').currentTime"; // loaded again, it would start over at 0: let it run for longer than the wait below takes
    const before = await waitFor(async () => { const t = await other.evaluate(OWN_CLOCK); return t > 3 && t; }, 'own camera playing for 3s');
    await page.click('#addRemoveCameraBtn');
    await waitFor(() => other.evaluate(VIDEOS_PLAYING), 'other browser shows both videos');
    assert.ok(await other.evaluate(OWN_CLOCK) > before, 'own camera played on through the new layout, not loaded again');
  } catch (e) {
    console.log(log.concat(other.log || []).join('\n'));
    console.log('[chromium state]', await page.evaluate(STATE).catch(String));
    console.log('[other state]', await other.evaluate(STATE).catch(String));
    console.log('[other media]', await other.evaluate(MEDIA).catch(String)); // elements, mic track and RTP counters (#118)
    throw e;
  } finally {
    await page.context().close();
    await other.leave();
  }
}

async function firefoxPage() {
  const page = await (await fox.newContext()).newPage(), log = [];
  page.on('console', m => log.push('[firefox] ' + m.text()));
  await page.addInitScript(trackPcs);
  return { log, go: url => page.goto(url), evaluate: expr => page.evaluate(expr), leave: () => page.context().close() };
}
const safari = {
  go: url => wd('POST', `/session/${session}/url`, { url }),
  evaluate: expr => wd('POST', `/session/${session}/execute/sync`, { script: `return ${expr}`, args: [] }),
  leave: () => wd('POST', `/session/${session}/url`, { url: 'about:blank' }), // hang up before the next call
};

// What is on screen in the middle half of an element's screenshot (clear of the name tag and buttons): the brightest and the mean channel value, 0 is black,
// and how far apart the channels of its most colourful pixel are: a grey box has 0.
// A video can play (clock running, frames decoded) and still be painted black, or not at all: only a screenshot sees that.
function pngStats(png) {
  let w, h, bpp, idat = []; // 8-bit RGB or RGBA, not interlaced
  for (let p = 8; p < png.length;) {
    const len = png.readUInt32BE(p), type = png.toString('latin1', p + 4, p + 8), d = png.subarray(p + 8, p + 8 + len);
    if (type == 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bpp = d[9] == 6 ? 4 : 3; }
    if (type == 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), n = w * bpp, px = Buffer.alloc(n * h);
  for (let y = 0; y < h; y++) for (let x = 0, f = raw[y * (n + 1)]; x < n; x++) { // undo the PNG row filters
    const a = x >= bpp ? px[y * n + x - bpp] : 0, b = y ? px[(y - 1) * n + x] : 0, c = x >= bpp && y ? px[(y - 1) * n + x - bpp] : 0, pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
    px[y * n + x] = raw[y * (n + 1) + 1 + x] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
  }
  let max = 0, sum = 0, count = 0, color = 0;
  for (let y = h >> 2; y < h - (h >> 2); y++) for (let x = w >> 2; x < w - (w >> 2); x++) {
    const rgb = px.subarray(y * n + x * bpp, y * n + x * bpp + 3);
    for (const v of rgb) { max = Math.max(max, v); sum += v; count++; }
    color = Math.max(color, Math.max(...rgb) - Math.min(...rgb));
  }
  return { w, h, max, mean: Math.round(sum / count), color };
}
const painted = async sel => pngStats(Buffer.from(await wd('GET', `/session/${session}/element/${Object.values(await wd('POST', `/session/${session}/element`, { using: 'css selector', value: sel }))[0]}/screenshot`), 'base64')); // Safari
// What a Safari user sees and hears, as reported from real calls: the own camera in the lobby and in the call, the peer's voice, and the peer hears Safari.
// Every step is checked even after one failed, so a single (expensive) macOS run names all of them.
async function safariCall(camAtStart) {
  const room = 'y' + Date.now(), log = [], failed = [];
  const page = await (await chrome.newContext()).newPage();
  page.on('console', m => log.push('[chromium] ' + m.text()));
  await page.addInitScript(trackPcs);
  const check = async (what, fn, ms = 10000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn().catch(e => (log.push(`[${what}] ${e.message}`), false))) return; await sleep(250); }
    failed.push(what);
    console.log(`FAILED: ${what}\n[safari media]`, await safari.evaluate(MEDIA).catch(String));
  };
  try {
    await safari.go(BASE + 'endcall.html'); // same origin, no call: set what the tab remembers
    await safari.evaluate(`(sessionStorage.clear(), sessionStorage.camOn = '${camAtStart ? 1 : ''}')`);
    await safari.go(`${BASE}#roomname=${room}`);
    await waitFor(() => safari.evaluate("!document.getElementById('lobby').hidden"), 'safari in the lobby');
    await safari.evaluate(`(${trackPcs})()`);
    if (!camAtStart) await safari.evaluate("pick('#lobbyCamera', document.getElementById('lobbyCamera').options[1].value)");
    await check('own camera in the lobby', () => plays(safari, '#lobbyVideo'));
    await check('mic meter moves in the lobby', () => safari.evaluate("document.getElementById('micMeter').value > 0"));
    await safari.evaluate("document.getElementById('joinBtn').click()");
    await check('own camera in the call, alone', () => plays(safari, '#mediaDiv video'));
    await page.goto(`${BASE}#roomname=${room}`);
    await page.click('#joinBtn');
    await check('chromium connected', () => page.evaluate(CONNECTED), 30000);
    await check('safari connected', () => safari.evaluate(CONNECTED), 30000);
    await check("safari plays the peer's audio", () => plays(safari, '#audioStreams audio'));
    await check('safari receives sound', () => safari.evaluate(AUDIO_IN));
    await check('chromium receives sound', () => page.evaluate(AUDIO_IN));
    await check('own camera in the call, with a peer', () => plays(safari, '.selfPreview video'));
    await check("chromium shows safari's camera", () => plays(page, '.videoplaceholder:not(.selfPreview) video'));
    await page.click('#addRemoveCameraBtn');
    await check("safari shows the peer's camera", () => plays(safari, '.videoplaceholder:not(.selfPreview) video'));
    await check("own camera beside the peer's", () => plays(safari, '.selfPreview video'));
    for (const [what, sel] of [["the peer's camera", '.videoplaceholder:not(.selfPreview) video'], ['own camera', '.selfPreview video']]) await check(what + ' is painted, not black',
      async () => { const p = await painted(sel); console.log('[painted]', what, JSON.stringify(p)); return p.max > 80; }, 3000);
    await check("safari still plays the peer's audio", () => plays(safari, '#audioStreams audio'));
    if (failed.length) console.log(log.join('\n'));
    assert.deepEqual(failed, []);
  } finally {
    await page.context().close();
    await safari.leave();
  }
}
for (const otherFirst of [false, true]) {
  const order = otherFirst ? ' (joins first)' : ' (joins second)';
  test('Firefox calls Chromium' + order, { skip: !process.env.FIREFOX && 'set FIREFOX=1 (npx playwright-core install firefox; not as root)' },
    async () => call(await firefoxPage(), otherFirst));
  test('Safari calls Chromium' + order, { skip: !process.env.SAFARI && 'set SAFARI=1 (macOS)' },
    () => call(safari, otherFirst));
}
// As reported from a real call in Firefox: after a screen share the own video played (it showed in picture-in-picture), but its tile in the page stayed grey.
// Seen from inside (it plays, and Gecko's own count of painted frames rises) and from outside (a screenshot of it shows colour, not a grey box).
test('Firefox: the own video is painted through camera, screen share and camera again, also back from picture-in-picture', { skip: !process.env.FIREFOX && 'set FIREFOX=1' }, async () => {
  const room = 'z' + Date.now(), page = await (await fox.newContext()).newPage(), [peer, third] = [await (await chrome.newContext()).newPage(), await (await chrome.newContext()).newPage()];
  await page.addInitScript(() => { // headless Firefox has no screen to share: a canvas that changes colour
    navigator.mediaDevices.getDisplayMedia = async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), g = c.getContext('2d');
      setInterval(() => { g.fillStyle = `hsl(${Date.now() / 20 % 360} 90% 50%)`; g.fillRect(0, 0, 640, 360); }, 100);
      return c.captureStream();
    };
  });
  const OWN = "allUserStreams[MY_UUID].tile.querySelector('video')";
  const state = () => page.evaluate(`(async v => { if (!v) return null; const t = v.currentTime, n = v.mozPaintedFrames; await new Promise(r => setTimeout(r, 400));
    return { paused: v.paused, ended: v.ended, ready: v.readyState, w: v.videoWidth, h: v.videoHeight, current: v.srcObject == allUserStreams[MY_UUID].videostream, clock: v.currentTime > t, paints: v.mozPaintedFrames - n, box: v.getBoundingClientRect().toJSON() }; })(${OWN})`);
  const shown = what => {
    let last;
    return waitFor(async () => {
      const s = await state(), png = s && s.box.width && await page.evaluateHandle(OWN).then(v => v.screenshot()).then(pngStats, e => ({ error: e.message })); // replaced meanwhile: next round
      last = [s, png];
      return s && !s.paused && s.current && s.w > 0 && s.clock && !(s.paints <= 0) && png.color > 60; // paints: NaN where Gecko has no counter
    }, 'own video painted: ' + what, 10000).catch(e => assert.fail(`${e.message} ${JSON.stringify(last)}`));
  };
  const pip = async (yes, what) => { // the own tile's button: into picture-in-picture, or back
    await page.click('#mediaDiv .videoplaceholder:not([tabindex]) .pipBtn'); // the own tile: only the peers' can be focused
    await waitFor(() => page.evaluate(`!!document.pictureInPictureElement == ${yes}`), what, 10000);
  };
  const on = async (btn, flag, what) => { await page.click(btn); await waitFor(() => page.evaluate(flag), what + ' on'); await shown(what); };
  const sequence = async where => {
    await on('#addRemoveCameraBtn', 'camActive', 'camera' + where);
    await on('#addRemoveScreenBtn', 'screenActive', 'screen share' + where);
    await on('#addRemoveCameraBtn', 'camActive', 'camera, clicked during the share' + where);
    await on('#addRemoveScreenBtn', 'screenActive', 'second screen share' + where);
    await page.click('#addRemoveScreenBtn'); // the share stopped first
    await on('#addRemoveCameraBtn', 'camActive', 'camera after the share was stopped' + where);
  };
  try {
    await page.goto(`${BASE}#roomname=${room}`);
    await page.click('#joinBtn');
    await sequence(', alone');
    await page.click('#addRemoveCameraBtn'); // off
    await peer.goto(`${BASE}#roomname=${room}`);
    await peer.click('#joinBtn');
    await waitFor(() => page.evaluate(CONNECTED), 'firefox connected');
    await sequence(', in a call');
    await peer.click('#addRemoveCameraBtn'); // a new layout around it
    await waitFor(() => page.evaluate(VIDEOS_PLAYING), 'both videos');
    await shown('camera, in a new layout');
    await page.evaluate("window.__track = allUserStreams[MY_UUID].videostream.getVideoTracks()[0]; $('#cameraSelect').dispatchEvent(new Event('change'))"); // the picker swaps the track in place: the element's only track ends
    await waitFor(() => page.evaluate("!$('#cameraSelect').disabled && allUserStreams[MY_UUID].videostream.getVideoTracks()[0] != __track"), 'camera track swapped');
    await shown('camera, after the picker swapped its track');
    // The report's own steps: the share's tile has the picture-in-picture button. While popped out, Firefox covers the tile with a grey placeholder
    await on('#addRemoveScreenBtn', 'screenActive', 'screen share, next to the peer\'s camera');
    await pip(true, 'own share in picture-in-picture');
    await pip(false, 'picture-in-picture left');
    await shown('screen share, back from picture-in-picture');
    await pip(true, 'own share in picture-in-picture again');
    await peer.click('#addRemoveCameraBtn'); // off: a new layout while it is popped out
    await waitFor(() => page.evaluate("document.querySelectorAll('#mediaDiv video').length == 1"), 'the peer\'s video gone');
    await third.goto(`${BASE}#roomname=${room}`); // and a third person: the own tile is no longer the small preview
    await third.click('#joinBtn');
    await waitFor(() => page.evaluate("!allUserStreams[MY_UUID].tile.matches('.selfPreview')"), 'three tiles');
    assert.ok(await page.evaluate(`document.pictureInPictureElement == ${OWN}`), 'the page still knows it is popped out'); // taken out of the page and put back, it did not: the placeholder stayed and the button popped it out again
    await pip(false, 'picture-in-picture left after the layouts');
    await shown('screen share, back from picture-in-picture after the layouts');
    await pip(true, 'own share popped out before the camera');
    await on('#addRemoveCameraBtn', 'camActive', 'camera, clicked while the share was popped out');
  } finally {
    await page.context().close();
    await peer.context().close();
    await third.context().close();
  }
});
// After the calls above: these leave the camera on in Safari's one tab, and the first call there turns it on in a running call (#57).
for (const camAtStart of [false, true]) test('Safari: own camera and sound, camera ' + (camAtStart ? 'on from the last call' : 'picked in the lobby'),
  { skip: !process.env.SAFARI && 'set SAFARI=1 (macOS)' }, () => safariCall(camAtStart));
