// The notice in index.html is visible by default; browsers that can't parse or run this script keep seeing it.
if (!window.RTCPeerConnection || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.crypto?.randomUUID) {
  throw new Error("WebRTC not supported (old browser or page not served over HTTPS)");
}
document.getElementById("unsupported").remove();

const $ = s => document.querySelector(s);
const icon = name => `<svg class="icon" aria-hidden="true"><use href="#${name}"/></svg>`; // from the sprite in index.html

let MY_UUID = crypto.randomUUID(); // a new one if the server refuses it, see "connect"
let MY_UUID_KEY = crypto.randomUUID();

const subdir = location.pathname.replace(/[^/]*$/, ""); // folder of the page: "/basicwebrtc/index.html" -> "/basicwebrtc/"

// The room is the only URL parameter: the link is what people share, so nothing personal goes in it.
// Last non-empty "roomname=" in query or hash wins. Not URLSearchParams: it turns "+" into a space and moves old links to another room.
const roomFromUrl = () => {
  const raw = [location.search, location.hash].flatMap(p => p.slice(1).split("&")).filter(p => p.length > 9 && p.startsWith("roomname=")).pop()?.slice(9);
  try { return raw && decodeURIComponent(raw) } catch { return raw } // a stray "%" (e.g. "100%") stays raw
};
const newRoom = () => "r" + Math.random().toString().replace(".", "");
const roomUrl = room => location.origin + location.pathname + "#roomname=" + encodeURIComponent(room);
let fresh = !roomFromUrl(); // a fresh visit, not an invite: the start page first, see landing()
const roomname = roomFromUrl() || newRoom();
addEventListener("hashchange", () => roomFromUrl() != (fresh ? undefined : roomname) && location.reload()); // a pasted link to another room, or Back to the start page, changes only the hash
// Per tab only: survives reloads and other rooms, never shared with other tabs or later visits.
const stored = k => { try { return sessionStorage[k] } catch { } }; // throws when storage is blocked
const store = (k, v) => { try { sessionStorage[k] = v } catch { } };
var username = stored("username") || "NA";
const knockId = stored("knockId") || crypto.randomUUID(); // a locked room's reject cooldown outlives a reload
store("knockId", knockId);

$("#screenGroup").hidden = !navigator.mediaDevices.getDisplayMedia; // phone browsers have none (Android Chrome 72-88 had one that always failed)

// Always the server that served this page: whoever runs signaling could sit in the middle of the call.
const socket = io({ path: subdir + "socket.io" }); // works on subpaths too

var webRTCConfig = {};

// Keyed by peer-chosen UUIDs: no prototype, so "__proto__" etc. are plain keys.
// A UUID is never an element id ("Streams" would be #audioStreams): each entry holds its .tile and .audio.
var allUserStreams = Object.create(null);
var pcs = Object.create(null); //Peer connections to all remotes
const volumes = Object.create(null); // UUID -> 0..1.5: outlives a rebuilt connection. ponytail: a peer's reload (new UUID) resets it
var micMuted = false;
var camActive = false;
var screenActive = false;
var selectedCameraId = stored("camera") || null;
const camOnAtStart = !!stored("camOn"); // camera on or off as last time in this tab
const MIC = { echoCancellation: true, noiseSuppression: true };
// The chosen device, or the browser's pick if it is gone: Chromium ignores a deviceId that is only "ideal"
const getDevice = (kind, c, id, more) => navigator.mediaDevices.getUserMedia({ ...more, [kind]: id ? { ...c, deviceId: { exact: id } } : c })
  .catch(e => id && ["OverconstrainedError", "NotFoundError"].includes(e.name) ? getDevice(kind, c, null, more) : Promise.reject(e)); // a "no" is not asked twice

async function updateDeviceLists() { //Show a picker only if there is more than one device
  const devices = await navigator.mediaDevices.enumerateDevices();
  const fill = (kind, label, select, btn, cur) => {
    const list = devices.filter(d => d.kind == kind);
    $(select).replaceChildren(...list.map((d, i) => new Option(d.label || label + " " + (i + 1), d.deviceId)));
    $(select).value = list.some(d => d.deviceId == cur) ? cur : list[0]?.deviceId;
    $(btn).style.display = list.length > 1 ? "" : "none";
  };
  fill("videoinput", "Camera", "#cameraSelect", "#selectCameraBtn", selectedCameraId);
  fill("audioinput", "Microphone", "#micSelect", "#selectMicBtn", webRTCConfig["stream"]?.getAudioTracks()[0].getSettings().deviceId);
  $("#lobbyMic").replaceChildren(...[...$("#micSelect").options].map(o => new Option(o.text, o.value)));
  $("#lobbyMic").value = $("#micSelect").value;
  $("#lobbyCamera").replaceChildren(new Option("Off", "off"), ...[...$("#cameraSelect").options].map(o => new Option(o.text, o.value)));
  $("#lobbyCamera").value = camActive ? $("#cameraSelect").value : "off"; // not "": a camera listed before permission has deviceId ""
}
// The lobby's dropdowns hand over to the call's pickers: one code path for switching devices,
// and their busy guard: a dispatched "change" reaches a disabled select too.
const pick = (select, value) => { $(select).value = value; $(select).dispatchEvent(new Event("change")); };
$("#lobbyMic").onchange = e => pick("#micSelect", e.target.value);
$("#lobbyCamera").onchange = e => e.target.value != "off" ? pick("#cameraSelect", e.target.value) : camActive && toggleCamera();
// Unplugged mic: the list drops it, switch to the one picked there. Also on devicechange: a mic plugged in after none was left.
async function checkMic() {
  await updateDeviceLists();
  if (webRTCConfig["stream"]?.getAudioTracks()[0].readyState == "ended") $("#micSelect").dispatchEvent(new Event("change"));
}
navigator.mediaDevices.addEventListener("devicechange", checkMic);

const chatLog = []; // [name, message], for the end page
function showMsg(name, msg) {
  chatLog.push([name, msg]);
  $("#chatText").append(chatLine(name, msg));
  $("#chatText").scrollTop = $("#chatText").scrollHeight;
  if ($("#chatDiv").hidden) {
    for (const b of [$("#moreBtn"), $("#addRemoveChatBtn")]) b.dataset.unread = (+b.dataset.unread || 0) + 1;
  }
}

socket.on("currentIceServers", function (newIceServers) { // on every join in our room and when asked: TURN credentials last 1h (#28)
  webRTCConfig["iceServers"] = newIceServers;
  for (const id in pcs) pcs[id].setIceServers(newIceServers); // for their next ICE restart
})

socket.on("signaling", function (data) {
  var fromUUID = data.fromUUID;
  if (data.signalingData == "reset") return pcs[fromUUID]?.offering() && MY_UUID > fromUUID || removePeer(fromUUID); // both started a call: the larger UUID keeps its own (#97)
  if (!pcs[fromUUID]) {
    if (data.signalingData == "renegotiate") return createRemoteSocket(true, fromUUID); // only an answerer asks: it still has the call we dropped (#97)
    if (data.signalingData?.type != "offer") return; // only an offer starts a call: late candidates of a removed peer would leave a ghost
    createRemoteSocket(false, fromUUID)
  }
  pcs[fromUUID].signaling(data.signalingData).catch(e => console.log("signaling error", e));
})

// MY_UUID is new per page load and after a refused registration: a known UUID means that page's socket
// reconnected. It already dropped peers whose ICE is down and lists the rest in keep; keep the call only if both sides still have it.
socket.on("userJoined", function (content) {
  const UUID = content["UUID"] || null;
  if (pcs[UUID]?.iceUp() && content.keep?.includes(MY_UUID)) return pcs[UUID].left = false;
  createRemoteSocket(true, UUID);
})

const sendToPeers = obj => { for (var i in pcs) pcs[i].send(obj) };
window.addEventListener("pagehide", () => sendToPeers({ bye: true })); // hang up, tab closed or reload
const realName = n => n && n != "NA" ? n : ""; // "NA": no name set
var callStart = 0; // first join, for the end screen. ponytail: an own reload starts it, and the names, over
const met = new Map(); // everyone the call reached: UUID -> name, for the end screen
const nameOf = UUID => realName(allUserStreams[UUID]?.username);

let audioOut; // one AudioContext for chimes and boosted peers: browsers cap how many a page may open
const audioCtx = () => audioOut ||= Object.assign(new AudioContext(), { onstatechange: () => { for (const id in allUserStreams) setVolume(id); } });
function chime(...hz) { // short notes, made here: no sound files
  const ctx = audioCtx();
  ctx.resume().catch(() => { }); // Safari suspends it after a phone call or Siri
  hz.forEach((f, i) => {
    const o = new OscillatorNode(ctx, { frequency: f }), g = new GainNode(ctx, { gain: 0 }), t = ctx.currentTime + i * .12;
    g.gain.setValueAtTime(0, t); // else the fade-in starts now, and a later note starts loud: a click
    g.gain.linearRampToValueAtTime(.15, t + .01);
    g.gain.exponentialRampToValueAtTime(.001, t + .25);
    o.connect(g).connect(ctx.destination);
    o.start(t);
    o.stop(t + .25);
  });
}
const present = new Set(); // peers we chimed in: a rebuild of their connection is no new join

function setAudioLevel(UUID, level) {
  if (allUserStreams[UUID]) allUserStreams[UUID].muted = level < 0; // re-shown by updateUserLayout
  const tile = allUserStreams[UUID]?.tile;
  if (!tile) return;
  tile.querySelector(".audioMuted")?.remove();
  tile.querySelector(".userPlaceholder").style.setProperty("--level", Math.max(level, 0)); // the speaking ring; muted: none
  if (level < 0) (tile.querySelector(".userCont") || tile).insertAdjacentHTML("beforeend", '<div class="audioMuted">' + icon("microphone-alt-slash") + '</div>'); // with video: on its frame
}

// Peer left the server: keep the call while ICE is up, drop it once ICE goes down (crash, lost network).
socket.on("userDiscconected", function (UUID) {
  if (!pcs[UUID]) return;
  if (pcs[UUID].iceUp()) pcs[UUID].left = true;
  else removePeer(UUID);
})

// Every (re)connect registers and joins again; peers with live ICE are kept, the rest rebuilt by the rejoin.
socket.on("connect", function register() {
  socket.emit("registerUUID", { "UUID": MY_UUID, "UUID_KEY": MY_UUID_KEY }, async function (err) {
    if (err) { // UUID taken, e.g. offline longer than the server keeps it: join as a new user, peers handle that
      const me = allUserStreams[MY_UUID];
      delete allUserStreams[MY_UUID];
      allUserStreams[MY_UUID = crypto.randomUUID()] = me;
      MY_UUID_KEY = crypto.randomUUID();
      return register(); // ponytail: no backoff, a server refusing every UUID gets asked again right away
    }
    await mediaReady;
    for (const id in pcs) if (!pcs[id].iceUp()) removePeer(id);
    joinRoom(members => { // userJoined/userDiscconected missed while offline: resync who left the server
      for (const id in pcs) if ((pcs[id].left = !members.includes(id)) && !pcs[id].iceUp()) removePeer(id);
      setStatus(MY_UUID, "");
    });
  })
});
socket.on("disconnect", () => setStatus(MY_UUID, "reconnecting…"));

function setStatus(UUID, text) { // status line on a tile, e.g. "connecting…"; "" hides it
  allUserStreams[UUID]["status"] = text;
  const el = allUserStreams[UUID].tile?.querySelector(".peerStatus");
  if (el) el.textContent = text;
}

var mediaReady = (async function () {
  allUserStreams[MY_UUID] = { username: username };
  updateUserLayout();
  if (fresh) await landing();
  // Lobby: own preview, name, mic and camera. Join only after it. Shown while the mic prompt is open: Join waits for the mic.
  $("#nameInput").value = username == "NA" ? "" : username;
  showLobby(true);
  socket.emit("roomInfo", roomname, r => $("#closedLabel").hidden = !r.empty); // first one in: open or closed
  if (!matchMedia("(pointer: coarse)").matches) $("#nameInput").focus();
  try {
    // Camera on last time: ask for both permissions at once, and keep that mic: stopped and opened again right away, Safari's can stay silent (#118)
    var stream = camOnAtStart && await getDevice("audio", MIC, stored("mic"), { video: true }).catch(() => null) || await getDevice("audio", MIC, stored("mic")); // no camera: still join with the mic
    stream.getVideoTracks().forEach(t => { t.stop(); stream.removeTrack(t); });
  } catch (error) {
    $("#micError").hidden = false;
    console.log('getUserMedia error! Got this error: ', error);
    return new Promise(() => { }); // never join without a mic
  }
  webRTCConfig["stream"] = stream;
  allUserStreams[MY_UUID]["audiostream"] = stream;
  stream.getAudioTracks()[0].onended = checkMic;
  startMicMeter();
  updateDeviceLists(); //Labels are only available after permission is granted
  updateUserLayout();
  if (camOnAtStart) { //enable cam on start if set
    setTimeout(() => camActive || toggleCamera(), 1000) // not if picked in the lobby meanwhile
  }
  $("#lobbyMsg").textContent = "Speak to check your mic: the bar moves.";
  $("#joinBtn").disabled = false;
  $("#lobby").classList.remove("noMic");
  await new Promise(r => $("#lobby").onsubmit = e => { e.preventDefault(); r(); });
  showLobby(false);
  setName($("#nameInput").value);
  setStatus(MY_UUID, "connecting…"); // own tile shows join progress
})();

// Start page: what this is, "New call", or an invitation for later. No mic prompt and no room in the URL before "New call".
function landing() {
  const room = newRoom(), utc = d => d.toISOString().replace(/[-:]|\.\d+/g, ""), esc = s => s.replace(/[\\;,]/g, "\\$&"); // iCalendar: 20300115T133000Z, "\;"
  const d = new Date();
  d.setHours(d.getHours() + 1, 0, 0, 0); // the next full hour, as local time for the input
  $("#whenInput").value = new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  ($("#topicInput").oninput = $("#whenInput").oninput = () => {
    const start = new Date($("#whenInput").value), topic = $("#topicInput").value.trim() || "Call", url = roomUrl(room);
    if (isNaN(start)) return; // date field cleared: keep the last invitation
    const when = start.toLocaleString([], { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
    $("#inviteText").value = `${topic}\n${when}\nJoin: ${url}`;
    // ponytail: always 30 minutes, lines not folded at 75 bytes (calendars take long lines). A duration field if people ask.
    $("#icsLink").href = "data:text/calendar;charset=utf-8," + encodeURIComponent(["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//basicwebrtc//EN", "BEGIN:VEVENT",
      `UID:${room}@${location.host}`, `DTSTAMP:${utc(new Date())}`, `DTSTART:${utc(start)}`, `DTEND:${utc(new Date(+start + 30 * 60000))}`,
      `SUMMARY:${esc(topic)}`, `DESCRIPTION:${esc("Join: " + url)}`, `URL:${url}`, `LOCATION:${esc(url)}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n"));
    $("#copyInviteBtn").innerHTML = icon("copy") + " Copy";
  })();
  $("#landing").hidden = false;
  return new Promise(r => $("#newCallBtn").onclick = () => {
    $("#landing").hidden = true;
    fresh = false;
    history.pushState(null, "", "#roomname=" + roomname); // no hashchange: no reload. Back: the start page again
    r();
  });
}

function showLobby(on) {
  $("#lobby").hidden = !on;
  document.body.classList.toggle("inLobby", on);
  showPreview();
  if (!on) updateUserLayout(); // starts the videos now the call is visible
}

function showPreview() { // own camera in the lobby; let go of it while the lobby is hidden
  const v = $("#lobbyVideo");
  v.srcObject = $("#lobby").hidden ? null : allUserStreams[MY_UUID]?.videostream || null;
  v.hidden = !v.srcObject;
}

var stopMicMeter;
function startMicMeter() { // the meter reads the track it started with: restart it after a mic switch
  stopMicMeter?.();
  stopMicMeter = calcCurrentVolumeLevel(webRTCConfig["stream"], function (currentAudioLvl) {
    $("#micMeter").value = currentAudioLvl;
    if (!micMuted) {
      sendToPeers({ audioLvl: currentAudioLvl });
      setAudioLevel(MY_UUID, currentAudioLvl);
    }
  });
}

$("#micSelect").onchange = async function () { //Swap the mic track in place, so peers don't need to renegotiate
  if (this.disabled) return updateDeviceLists(); //No overlapping switches
  this.disabled = true;
  const stream = webRTCConfig["stream"], oldTrack = stream.getAudioTracks()[0];
  try {
    const newTrack = (await navigator.mediaDevices.getUserMedia({ audio: { ...MIC, deviceId: { exact: this.value } } })).getAudioTracks()[0];
    newTrack.enabled = !micMuted;
    newTrack.onended = oldTrack.onended;
    for (var i in pcs) pcs[i].replaceTrack(oldTrack, newTrack);
    stream.removeTrack(oldTrack); // same stream object: new peers and the mute button get the new track
    stream.addTrack(newTrack);
    oldTrack.stop(); // only now: a failed switch keeps the old mic
    store("mic", newTrack.getSettings().deviceId);
    startMicMeter();
  } catch (error) {
    alert("Could not switch microphone!")
    console.log('getUserMedia error! Got this error: ', error);
  } finally {
    this.disabled = false;
    updateDeviceLists();
  }
}

$("#muteUnmuteMicBtn").onclick = function () {
  micMuted = !micMuted;
  this.querySelector("use").setAttribute("href", micMuted ? "#microphone-alt-slash" : "#microphone-alt"); // the label stays
  this.setAttribute("aria-pressed", !micMuted);
  if (allUserStreams[MY_UUID] && allUserStreams[MY_UUID]["audiostream"]) {
    allUserStreams[MY_UUID]["audiostream"].getAudioTracks()[0].enabled = !micMuted;
  }
  const l = micMuted ? -1 : 0; // the meter sends only changes: unmuted in silence it would send nothing
  sendToPeers({ audioLvl: l }); setAudioLevel(MY_UUID, l);
}

$("#addRemoveChatBtn").onclick = function () {
  const open = $("#chatDiv").hidden;
  $("#chatDiv").hidden = !open;
  if (open) for (const b of [$("#moreBtn"), this]) delete b.dataset.unread;
  if (open && !matchMedia("(pointer: coarse)").matches) $("#chatInputText").focus(); // no keyboard covering the chat on phones
}
const moreMenu = open => { $("#moreMenu").hidden = !open; $("#moreBtn").setAttribute("aria-expanded", open); };
$("#moreBtn").onclick = () => moreMenu($("#moreMenu").hidden);
$("#moreMenu").onclick = () => moreMenu(false); // picking an item closes it
addEventListener("click", e => $("#moreGroup").contains(e.target) || moreMenu(false));
$("#moreGroup").onkeydown = e => { if (e.key == "Escape" && !$("#moreMenu").hidden) { moreMenu(false); $("#moreBtn").focus(); } };
$("#moreGroup").addEventListener("focusout", e => e.relatedTarget && !$("#moreGroup").contains(e.relatedTarget) && moreMenu(false)); // Tabbed past it
for (const e of ["keydown", "pointerdown"]) addEventListener(e, () => document.body.classList.toggle("keyboard", e == "keydown"), true); // last input: focus rings on the device tabs
$("#chatCloseBtn").onclick = () => $("#addRemoveChatBtn").click();

$("#chatSendBtn").onclick = sendMsg;
$("#chatInputText").onkeydown = e => { if (e.key == "Enter") sendMsg() };

function sendMsg() {
  const chat = $("#chatInputText").value.trim();
  $("#chatInputText").value = "";
  if (!chat) return;
  sendToPeers({ chat: chat });
  showMsg(nameOf(MY_UUID), chat);
}

var mediaBusy = false; // one camera/screen change at a time: an overlapping one would leak a live stream
async function exclusive(fn) {
  if (mediaBusy) return;
  mediaBusy = true;
  try { await fn(); } finally { mediaBusy = false; }
}

$("#addRemoveScreenBtn").onclick = () => exclusive(async function () {
  if (screenActive) return stopVideo();
  try {
    var stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
  } catch (e) {
    console.log('getDisplayMedia error! Got this error: ', e);
    if (e.name != "NotAllowedError") alert("Could not get your Screen!"); // NotAllowedError = picker cancelled
    return;
  }
  if (camActive) stopVideo(); // only now: a cancelled picker keeps the camera
  screenActive = true;
  startVideo(stream, $("#addRemoveScreenBtn"));
  applyScreenMode();
  $("#selectScreenModeBtn").style.display = "";
});

$("#screenModeSelect").onchange = applyScreenMode;

function applyScreenMode() { //contentHint is the main effect, degradationPreference makes it explicit for the encoder
  if (!screenActive) return; // a dropdown left open past the share must not touch the camera
  const track = allUserStreams[MY_UUID]["videostream"].getVideoTracks()[0];
  const motion = $("#screenModeSelect").value == "motion";
  track.contentHint = motion ? "motion" : "detail";
  for (var i in pcs) pcs[i].setDegradation(motion ? "maintain-framerate" : "maintain-resolution");
}

$("#addRemoveCameraBtn").onclick = toggleCamera;

$("#cameraSelect").onchange = async function () {
  if (this.disabled) return updateDeviceLists(); //No overlapping switches
  selectedCameraId = this.value;
  if (!camActive) return toggleCamera();
  //Swap the video track in place, so peers don't need to renegotiate
  this.disabled = true; //No overlapping switches
  var stream = allUserStreams[MY_UUID]["videostream"];
  var oldTrack = stream.getVideoTracks()[0];
  oldTrack.stop(); //Stop first, many phones can't open two cameras at once
  try {
    var newTrack = (await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: selectedCameraId } } })).getVideoTracks()[0];
    if (allUserStreams[MY_UUID].videostream !== stream) return newTrack.stop(); //camera turned off (and on again) or replaced by a screen share meanwhile
    newTrack.onended = oldTrack.onended;
    store("camera", selectedCameraId);
    for (var i in pcs) pcs[i].setVideo(newTrack);
    stream.removeTrack(oldTrack);
    stream.addTrack(newTrack);
    updateUserLayout();
  } catch (error) {
    alert("Could not switch camera!")
    console.log('getUserMedia error! Got this error: ', error);
    if (allUserStreams[MY_UUID].videostream === stream) stopVideo(); //Turn the dead camera off (not via toggleCamera: its busy guard could skip it; skip if turned off, on again or replaced by a screen share meanwhile)
    if (!camActive) selectedCameraId = null; //A camera turned on again meanwhile keeps its pick
    updateDeviceLists();
  } finally {
    this.disabled = false;
  }
}

function toggleCamera() {
  return exclusive(async function () {
    if (screenActive) stopVideo();
    if (camActive) return stopVideo();
    try {
      var stream = await getDevice("video", { facingMode: "user" }, selectedCameraId);
    } catch (error) {
      store("camOn", "");
      updateDeviceLists(); // lobby dropdown back to "Off"
      alert("Could not get your Camera! Be sure you have one connected and it is not used by any other process!")
      console.log('getUserMedia error! Got this error: ', error);
      return;
    }
    selectedCameraId = stream.getVideoTracks()[0].getSettings().deviceId || selectedCameraId;
    store("camera", selectedCameraId);
    store("camOn", "1");
    camActive = true;
    updateDeviceLists(); //Labels are only available after permission is granted
    startVideo(stream, $("#addRemoveCameraBtn"));
  });
}

function startVideo(stream, btn) {
  btn.setAttribute("aria-pressed", true);
  stream.getVideoTracks()[0].onended = () => allUserStreams[MY_UUID]["videostream"] == stream && stopVideo(); // unplugged camera, browser's "Stop sharing" bar
  for (var i in pcs) pcs[i].setVideo(stream.getVideoTracks()[0]);
  sendToPeers({ video: true });
  allUserStreams[MY_UUID]["videostream"] = stream;
  showPreview();
  updateUserLayout();
}

function stopVideo() { // camera and screen share use the same slot
  const stream = allUserStreams[MY_UUID]["videostream"];
  for (var i in pcs) pcs[i].setVideo(null), pcs[i].setDegradation(null); // the slot outlives the share: the camera gets the default again
  sendToPeers({ video: false });
  stream.getTracks().forEach(track => track.stop());
  delete allUserStreams[MY_UUID]["videostream"];
  for (const b of [$("#addRemoveCameraBtn"), $("#addRemoveScreenBtn")]) b.setAttribute("aria-pressed", false);
  camActive = screenActive = false;
  $("#selectScreenModeBtn").style.display = "none";
  store("camOn", ""); // also when unplugged or replaced by a screen share
  showPreview();
  updateDeviceLists(); // lobby camera: "Off"
  updateUserLayout();
}

$("#changeNameBtn").onclick = function () {
  const name = prompt("Your name:", username == "NA" ? "" : username);
  if (name !== null) setName(name);
}

function setName(name) {
  username = name.trim().slice(0, 64) || "NA";
  store("username", username); // survives reloads
  if (allUserStreams[MY_UUID]) allUserStreams[MY_UUID].username = username;
  sendToPeers({ username });
  updateUserLayout();
}

$("#shareBtn").onclick = function () {
  const url = roomUrl(roomname);
  const copy = () => { $("#shareLink").value = url; $("#shareDialog").showModal(); $("#shareLink").select(); };
  if (!navigator.share) return copy();
  navigator.share({ title: "Join my call", url }).catch(e => e.name != "AbortError" && copy()); // AbortError = user cancelled
}

for (const [btn, field] of [["#copyLinkBtn", "#shareLink"], ["#copyInviteBtn", "#inviteText"]]) $(btn).onclick = function () {
  if (!navigator.clipboard) return $(field).select();
  navigator.clipboard.writeText($(field).value).then(() => this.innerHTML = icon("check") + " Copied!", () => $(field).select());
}
$("#shareDialog").onclose = () => $("#copyLinkBtn").innerHTML = icon("copy") + " Copy";

$("#cancelCallBtn").onclick = function () { // TV switch-off effect, then end screen
  this.onclick = null;
  const summary = callSummary(); // while the peer connections are still up
  for (const s of [webRTCConfig["stream"], allUserStreams[MY_UUID]["videostream"]]) s?.getTracks().forEach(t => t.stop());
  socket.disconnect();
  document.body.insertAdjacentHTML("beforeend", '<div id="topDiv"></div><div id="bottomDiv"></div>');
  setTimeout(() => document.body.insertAdjacentHTML("beforeend", '<div id="centerDiv"></div>'), 500);
  setTimeout(() => {
    store("lastCall", ""); // a write over the quota fails silently: never show the previous call instead
    store("lastCall", JSON.stringify(summary)); // for endcall.html, this tab only
    location = "./endcall.html";
  }, 1400);
}

function callSummary() { // for endcall.html: how long, with whom, the chat; how it was connected follows from getStats in milliseconds
  const s = { ms: callStart && performance.now() - callStart, names: [...new Set(met.values())], chat: chatLog, colors: [...personColors], relay: null, rtt: null }; // a reloaded peer comes back with a new UUID. ponytail: two peers with the same name count once
  Promise.all(Object.values(pcs).map(pc => pc.route().catch(() => null))).then(rs => { // ponytail: only peers still in the call at hang-up
    const routes = rs.filter(Boolean), rtts = routes.map(r => r.rtt).filter(t => t >= 0);
    if (routes.length) s.relay = routes.some(r => r.relay);
    if (rtts.length) s.rtt = Math.max(...rtts);
  });
  return s;
}

//This is where the WEBRTC Magic happens!!!
function createRemoteSocket(initiator, UUID) {
  if (initiator) socket.emit("signaling", { destUUID: UUID, signalingData: "reset" }); // peer drops any old pc before our offer
  if (pcs[UUID]) removePeer(UUID); // same user rejoined: start over
  var pc = pcs[UUID] = new initEzWebRTC(initiator, webRTCConfig);
  pc.setVideo(allUserStreams[MY_UUID]["videostream"]?.getVideoTracks()[0] || null);
  if (screenActive) applyScreenMode(); //late joiner gets the current mode
  pc.on("signaling", function (data) {
    // Socket first: one ordered path, and a data channel can read "open" while nothing gets through. Channel only without a server.
    if (socket.connected) socket.emit("signaling", { destUUID: UUID, signalingData: data });
    else pc.send({ signaling: data });
  })
  allUserStreams[UUID] = allUserStreams[UUID] || {}; // show the tile right away, with its status
  allUserStreams[UUID]["status"] = "connecting…";
  updateUserLayout();
  pc.on("icestate", function (state) {
    if (pcs[UUID] !== pc) return; // already removed
    if (["disconnected", "failed"].includes(state)) socket.emit("getIceServers"); // fresh TURN credentials before the ICE restart (#28)
    // Gone from the server and from ICE. ponytail: a short ICE blip while the peer is off the server also drops it; accepted for fast crash cleanup.
    if (pc.left && !pc.iceUp()) return removePeer(UUID);
    pc.timedOut ||= ["disconnected", "failed"].includes(state); // checks timed out (Chromium: "disconnected" after ~15s); kept through the restart's "checking"
    const relay = webRTCConfig["iceServers"]?.some(s => [].concat(s.urls).some(u => /^turns?:/.test(u)));
    setStatus(UUID, ["connected", "completed"].includes(state) ? "" : pc.isConnected ? "reconnecting…" : pc.timedOut && !relay ? "no relay configured: some networks can't connect" : "connecting…");
  });
  // Off the server, or ICE still up (the peer closed it on purpose; its bye/reset/offer follows): gone.
  // Else SCTP gave up in a long outage (#58), so the initiator rebuilds; its reset replaces the answerer's pc.
  pc.on("close", () => pcs[UUID] === pc && (pc.left || pc.iceUp() ? removePeer(UUID) : initiator && createRemoteSocket(true, UUID)));
  pc.on("rebuild", () => pcs[UUID] === pc && createRemoteSocket(true, UUID));
  pc.on("open", () => pc.send({ username: username, audioLvl: micMuted ? -1 : 0, video: !!allUserStreams[MY_UUID]["videostream"] }));
  pc.on("open", () => present.has(UUID) || (present.add(UUID), chime(660, 880))); // after the hello: a chime that throws must not stop it
  pc.on("message", function (msg) { // from the peer: untrusted
    if (typeof msg.username == "string") {
      allUserStreams[UUID] = allUserStreams[UUID] || {};
      allUserStreams[UUID]["username"] = msg.username.slice(0, 64);
      met.set(UUID, nameOf(UUID)); // sent once the data channel is open: a real connection
      updateUserLayout();
    }
    if (typeof msg.audioLvl == "number") setAudioLevel(UUID, msg.audioLvl);
    if (typeof msg.chat == "string") showMsg(nameOf(UUID), msg.chat.slice(0, 2000));
    if (typeof msg.video == "boolean") { // camera or screen share on/off: the tile shows the peer's video slot
      const u = allUserStreams[UUID] ||= {};
      if (msg.video && pc.remoteVideo) u["videostream"] = pc.remoteVideo;
      else delete u["videostream"];
      updateUserLayout();
    }
    if (msg.bye) removePeer(UUID);
    if (msg.signaling) pc.signaling(msg.signaling).catch(e => console.log("signaling error", e));
  });
  pc.on("stream", function (stream) { // the peer's mic
    gotRemoteStream(stream, UUID)
  });
}

function removePeer(UUID) {
  if (pcs[UUID]) pcs[UUID].destroy();
  delete pcs[UUID];
  allUserStreams[UUID]?.audio?.remove();
  allUserStreams[UUID]?.boost?.src.disconnect(); // else it stays alive, connected to the gain
  allUserStreams[UUID]?.boost?.disconnect();
  delete allUserStreams[UUID];
  updateUserLayout();
  if (UUID == volumeFor) $("#volumeMenu").hidden = true; // ponytail: a rebuild closes it too
  setTimeout(() => !pcs[UUID] && present.delete(UUID) && chime(880, 660), 2000); // a rebuilt connection is back by then: no leave
}

function gotRemoteStream(stream, UUID) {
  allUserStreams[UUID] = allUserStreams[UUID] || {};
  allUserStreams[UUID]["audiostream"] = stream;
  if (!allUserStreams[UUID].audio) { // not in updateUserLayout: that skips while fullscreen
    const audio = allUserStreams[UUID].audio = fromHTML('<audio autoplay hidden></audio>');
    $("#audioStreams").append(audio);
    audio.srcObject = stream;
    audio.play().catch(() => { }); // Safari does not autoplay a hidden element by itself
    setVolume(UUID);
  }
  updateUserLayout();
}

function fromHTML(html) { // made in this page's document, not in a <template>'s: Safari never paints a <video> born there, whenever its stream is set
  const d = document.createElement("div");
  d.innerHTML = html.trim();
  return d.firstChild;
}

function updateUserLayout() {
  if (document.fullscreenElement) { //Dont do things on fullscreen
    return;
  }
  const tiles = [], count = Object.keys(allUserStreams).length;
  for (var i in allUserStreams) {
    var userStream = allUserStreams[i];
    var name = userStream["username"] && userStream["username"] != "NA" ? userStream["username"] : "";

    var userDiv = fromHTML(`<div class="videoplaceholder">
      <div class="userPlaceholderContainer">
        <div class="userPlaceholder"></div>
        <div class="discName"></div>
      </div>
    </div>`);
    userStream.tile = userDiv;
    if (name) userDiv.style.setProperty("--person", personColor(name)); // circle and name tag, like the chat name. Not before the name is known: a UUID would take a color
    if (count == 2 && i == MY_UUID) userDiv.classList.add("selfPreview"); // 1:1 call: the other one fills the screen
    userDiv.querySelector(".userPlaceholder").textContent = [...(name || i)].slice(0, 2).join("").toUpperCase();
    userDiv.querySelector(".discName").textContent = name; // unnamed: empty
    userDiv.append(Object.assign(document.createElement("div"), { className: "peerStatus", textContent: userStream["status"] || "" }));

    if (userStream["videostream"]) {
      var mirror = i == MY_UUID && !screenActive && userStream["videostream"].getVideoTracks()[0].getSettings().facingMode != "environment"; //Don't mirror rear cameras
      userDiv.append(fromHTML(`<div class="userCont">
          <div class="userName"></div>
          <video autoplay muted playsinline></video>
          <button title="Enable Picture in Picture" class="pipBtn">${icon("pip")}</button>
        </div>`));
      userDiv.querySelector(".userName").textContent = name || i.substr(0, 2).toUpperCase();
      let video = userDiv.querySelector("video");
      const old = [...document.querySelectorAll("#mediaDiv video")].find(v => v.srcObject == userStream["videostream"]);
      if (old) { // reuse the element: replacing it would close picture-in-picture
        video.replaceWith(old);
        video = old;
      }
      video.classList.toggle("mirror", mirror);
      if (video.srcObject != userStream["videostream"] || video.ended) video.srcObject = userStream["videostream"]; // not again while it plays: that loads it anew, black until a frame comes. Ended: a camera switch stopped its track
      video.onresize = () => video.videoHeight && video.parentElement.style.setProperty("--ar", video.videoWidth / video.videoHeight); // the frame's shape: main.css fits it in the tile
      video.onresize();
      userDiv.querySelector(".userPlaceholderContainer").hidden = true;

      const pipBtn = userDiv.querySelector(".pipBtn");
      pipBtn.hidden = mirror || !document.pictureInPictureEnabled;
      pipBtn.onclick = () => document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture();

      if (i != MY_UUID) {
        video.style.cursor = "pointer";
        video.onclick = () => video.requestFullscreen();
      }
    }

    if (i != MY_UUID) { // the context menu key works too: focusable, for tiles without video
      userDiv.tabIndex = 0;
      userDiv.oncontextmenu = e => { if (!document.fullscreenElement) e.preventDefault(), volumeMenu(i, e); }; // fullscreen: the menu would open behind it
    }
    if (volumes[i] != null && volumes[i] != 1) { // set by us: a badge, its tooltip says why
      const badge = fromHTML(`<div class="volumeSet" role="img">${icon(volumes[i] > 1 ? "volume-up" : "volume-down")}</div>`);
      badge.title = `You set ${name ? name + "'s" : "their"} volume to ${Math.round(volumes[i] * 100)}%: only you hear them that way. Right-click to change it.`;
      (userDiv.querySelector(".userCont") || userDiv).append(badge);
    }

    tiles.push(userDiv);
  }

  const mediaDiv = $("#mediaDiv"), inGrid = count == 2 ? 1 : count, rows = Math.round(Math.sqrt(inGrid)); // main.css sizes the tiles
  mediaDiv.style.setProperty("--rows", rows);
  mediaDiv.style.setProperty("--cols", Math.ceil(inGrid / rows));
  mediaDiv.replaceChildren(...tiles);
  for (const video of mediaDiv.querySelectorAll("video")) {
    if (!video.readyState) video.srcObject = video.srcObject; // Safari doesn't reload a stream after the element was moved: start it again in place
    video.play().catch(() => { });
  }
  for (const i in allUserStreams) if (allUserStreams[i].muted) setAudioLevel(i, -1);
}
document.addEventListener("fullscreenchange", updateUserLayout); // redo what was skipped while fullscreen

// Right-click a peer: their volume, for us only. ponytail: below 100% audio.volume, so not on iOS (read-only there); the gain could do that too
function setVolume(UUID) {
  const u = allUserStreams[UUID], v = volumes[UUID] ?? 1;
  if (!u?.audio) return;
  if (v > 1 && !u.boost) { // above 100%: a gain, the element stops at 1. The stream stays on the element, muted: Chromium only hands it to Web Audio then
    const ctx = audioCtx();
    const src = ctx.createMediaStreamSource(u.audiostream);
    u.boost = Object.assign(src.connect(new GainNode(ctx)), { src }); // ponytail: no limiter, 150% can clip a loud talker; a DynamicsCompressorNode before destination if it does
    u.boost.connect(ctx.destination);
  }
  if (v > 1) audioOut.resume().catch(() => { }); // Safari suspends it after a phone call or Siri
  u.audio.muted = v > 1 && audioOut.state == "running"; // not running: the element at 100%, not silence
  u.audio.volume = Math.min(v, 1);
  if (u.boost) u.boost.gain.value = v > 1 ? v : 0;
}
let volumeFor;
function volumeMenu(UUID, e) {
  const m = $("#volumeMenu");
  volumeFor = UUID;
  $("#volumeRange").value = (volumes[UUID] ?? 1) * 100; // in %: a screen reader says "40", not "0.4"
  showVolume();
  m.hidden = false;
  m.style.left = m.style.top = 0; // measured where it has the most room: a long name wraps less
  m.style.left = Math.max(0, Math.min(e.clientX, innerWidth - m.offsetWidth - 16)) + "px";
  m.style.top = Math.max(0, Math.min(e.clientY, innerHeight - m.offsetHeight - 16)) + "px";
  $("#volumeRange").focus();
}
function showVolume() {
  $("#volumeMenu span").textContent = `Volume${nameOf(volumeFor) ? " of " + nameOf(volumeFor) : ""}: ${$("#volumeRange").value}%`;
  $("#volumeReset").hidden = $("#volumeRange").value == 100;
}
$("#volumeRange").oninput = function () {
  volumes[volumeFor] = this.value / 100;
  setVolume(volumeFor);
  showVolume();
};
$("#volumeReset").onclick = () => { $("#volumeRange").value = 100; $("#volumeRange").oninput(); updateUserLayout(); $("#volumeRange").focus(); }; // it hides itself: focus stays in the menu, for Escape
$("#volumeRange").onchange = updateUserLayout; // the badge, once let go: not every tile rebuilt while dragging
// Not a popover: its light dismiss closes it again on the pointerup after a right-click (Linux, macOS open the menu on pointerdown)
addEventListener("pointerdown", e => $("#volumeMenu").contains(e.target) || ($("#volumeMenu").hidden = true));
$("#volumeMenu").onkeydown = e => { if (e.key == "Escape") $("#volumeMenu").hidden = true; }; // not a returned false: that cancels every other key

var retryJoin = null; // at a locked room's door: joins again once let in
function joinRoom(onJoined) {
  const lock = !$("#closedLabel").hidden && $("#closedInput").checked; // only a pick on screen: Firefox restores a hidden tick on reload
  socket.emit("joinRoom", { roomname, keep: Object.keys(pcs), name: username, knockId, lock }, function (res) {
    if (!Array.isArray(res)) return retryJoin = () => joinRoom(onJoined), atTheDoor(res.wait, res.full);
    callStart ||= performance.now(); // not Date.now(): a clock set back mid-call would give a negative duration
    showLobby(false);
    if (lock && res.length) showMsg("", "Someone was in first: the room is open. Use Lock room to close it.");
    $("#closedInput").checked = false; // picked once: a later rejoin keeps what the members set since
    $("#knocks").replaceChildren(); // the server sends the open ones again
    showLock(false); // and the lock, if set
    onJoined(res);
  });
}

var doorTimer;
function atTheDoor(wait, full) { // locked room: back to the lobby until a member lets us in; full room: until a retry finds a seat
  setStatus(MY_UUID, "");
  showLobby(true);
  $("#closedLabel").hidden = true; // a locked room is not ours to open or close
  $("#closedInput").checked = false;
  clearInterval(doorTimer);
  const tick = () => { // denied: count the cooldown down, then allow knocking again
    $("#joinBtn").disabled = wait > 0;
    $("#lobbyMsg").textContent = wait ? `You were not let in. You can ask again in ${wait--}s.` : (clearInterval(doorTimer), "You were not let in. You can ask again.");
  };
  $("#joinBtn").disabled = !full;
  $("#lobbyMsg").textContent = full ? "The room is full. You can try again later." : "The room is locked. Waiting for someone in the call to let you in…";
  if (wait) tick(), doorTimer = setInterval(tick, 1000);
  $("#lobby").onsubmit = e => {
    e.preventDefault();
    setName($("#nameInput").value);
    setStatus(MY_UUID, "connecting…");
    retryJoin();
  };
}
socket.on("knockAnswer", res => res.accept ? retryJoin?.() : atTheDoor(res.wait));

const knockRows = Object.create(null); // by knocker UUID, not element ids
socket.on("knock", function ({ UUID, name }) { // someone at the door: any member decides
  knockRows[UUID]?.remove();
  const row = knockRows[UUID] = fromHTML('<div class="knock"><span></span><button>Let in</button><button>Deny</button></div>');
  row.firstChild.textContent = (name && name != "NA" ? name : "Someone") + " wants to join";
  row.querySelectorAll("button").forEach((btn, i) => btn.onclick = () => socket.emit("answerKnock", { UUID, accept: !i }));
  $("#knocks").append(row);
});
socket.on("knockDone", UUID => { knockRows[UUID]?.remove(); delete knockRows[UUID]; });

var roomLocked = false;
function showLock(locked) {
  roomLocked = locked;
  $("#lockBtn").innerHTML = locked ? icon("lock-open") + " Unlock room" : icon("lock") + " Lock room";
}
socket.on("locked", function ({ locked, by, name }) {
  showLock(locked);
  if (by && by != MY_UUID) showMsg("", `${nameOf(by) || realName(name) || "Someone"} ${locked ? "locked the room: newcomers have to be let in" : "unlocked the room"}`);
});
$("#lockBtn").onclick = () => socket.emit("setLocked", !roomLocked, username);

// iOS Safari can block autoplay of remote audio: any tap retries it
addEventListener("click", () => document.querySelectorAll("#audioStreams audio").forEach(a => a.paused && a.play().catch(() => { })), true);
