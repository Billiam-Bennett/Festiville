// One mute and one volume for everything you hear: DJ sets on the stages (client/dj-ui.js) and the PA systems
// at camps (client/camp-music.js). The 🔊 button at the top is always there; the "now playing" card has a mute
// of its own and the volume slider. Both settings are remembered on this device.
const $ = (id) => document.getElementById(id);
const store = { get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

export function createSound() {
  const saved = Number(store.get("fv-volume", "0.8"));
  let volume = Number.isFinite(saved) ? Math.min(1, Math.max(0, saved)) : 0.8;
  let muted = store.get("fv-mute", "0") === "1";
  const listeners = new Set();
  const button = $("mute-btn");

  function changed() {
    const off = muted || volume === 0;
    button.textContent = off ? "🔇" : "🔊";
    button.title = off ? "Music is muted. Tap to hear the stages and camps." : "Mute the music";
    button.setAttribute("aria-label", off ? "Unmute the music" : "Mute the music");
    button.setAttribute("aria-pressed", String(off));
    $("np-mute").textContent = off ? "🔇 Unmute" : "🔊 Mute";
    $("np-vol").value = String(Math.round(volume * 100));
    for (const fn of listeners) fn();
  }
  function toggle() {
    muted = !(muted || volume === 0);
    if (!muted && volume === 0) { volume = 0.8; store.set("fv-volume", String(volume)); }   // unmuting always brings sound back
    store.set("fv-mute", muted ? "1" : "0");
    changed();
  }
  button.onclick = toggle;
  $("np-mute").onclick = toggle;
  $("np-vol").oninput = (e) => {
    volume = Number(e.target.value) / 100;
    if (volume > 0) muted = false;
    store.set("fv-volume", String(volume)); store.set("fv-mute", muted ? "1" : "0");
    changed();
  };
  changed();

  return {
    get level() { return muted ? 0 : volume; },   // 0..1: what everything should play at right now
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    show: () => { button.hidden = false; },
  };
}
