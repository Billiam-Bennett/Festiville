// Player camps, saved in data/camps.json (FV_DATA_DIR to move it). Camps belong to accounts and stay
// up when their owner is offline; every festival room shows them all.
//
// The rules (where a spot may go, what fits in it) are in shared/camps.js; prices in shared/economy.js.
// This file keeps the records and tells the game rooms when one changes.
//
// Crew camps: an owner can share their camp with their crew. Campmates set up things THEY own in it
// (each item remembers who brought it); you pack away your own things, and the owner can pack away
// anything. Nobody pays for anyone else's things: credits never move between players.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSpot, cleanCampItems, snap, musicById, DEFAULT_MUSIC } from "../shared/camps.js";
import { plotById, plotRank, MEMBERSHIP, FREE_CAMP_ITEMS, PREMIUM_BUNDLE, cleanLedColor, campItemById } from "../shared/economy.js";
import { LAYOUT } from "../shared/venue.js";
import { CREW_MAX } from "../shared/quests-data.js";

export const MAX_MATES = CREW_MAX - 1;   // a crew camp holds a whole crew

// Why an item you own can't be set up: what it sits on isn't there, or there's no room.
const whyNot = (item) => item.on === "tent" ? "Set up a tent first." : item.on === "firepit" ? "Set up a fire pit first."
  : "No ground space left. Pack something away or upgrade the spot.";

const DEFAULT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");

export class CampStore {
  constructor({ dir = process.env.FV_DATA_DIR || DEFAULT_DIR, layoutItems = () => LAYOUT.items } = {}) {
    this.file = join(dir, "camps.json");
    this.layoutItems = layoutItems;
    this.listeners = new Set();
    this.load();
  }

  load() {
    let data = {};
    if (existsSync(this.file)) {
      try { data = JSON.parse(readFileSync(this.file, "utf8")); }
      catch (err) { console.error(`Couldn't read ${this.file}: ${err.message}`); }
    }
    // account id -> { owner, x, z, plot, items, music, mates: [account ids], mateNames: { id: name },
    //                by: { item id: account id of whoever set it up (missing = the owner) },
    //                led: LED tent color, cart: has a golf cart, updatedAt }
    this.camps = data.camps ?? {};
    this.seen = this.mtime();
  }
  mtime() { try { return statSync(this.file).mtimeMs; } catch { return 0; } }
  // Picks up `npm run account -- camp-release <user>` while the server runs.
  refresh() {
    if (this.mtime() === this.seen) return;
    const before = this.camps;
    this.load();
    for (const id of new Set([...Object.keys(before), ...Object.keys(this.camps)])) {
      if (JSON.stringify(before[id]) !== JSON.stringify(this.camps[id])) this.emit(id);
    }
  }

  // What everyone may see about a camp. The public id is the owner's name, and people are named, not
  // identified by account id. by: who set up each item ({ item id: name }).
  public(accountId) {
    const c = this.camps[accountId];
    if (!c) return null;
    const by = Object.fromEntries(c.items.map((i) => [i, this.nameIn(accountId, this.byOf(accountId, i))]));
    return {
      id: c.owner.toLowerCase(), owner: c.owner, x: c.x, z: c.z, plot: c.plot, items: [...c.items],
      music: c.music ?? DEFAULT_MUSIC, mates: (c.mates ?? []).map((m) => this.nameIn(accountId, m)), by,
      ...(c.led ? { led: c.led } : {}), ...(c.cart ? { cart: true } : {}),
    };
  }
  byOf(ownerId, item) { return this.camps[ownerId]?.by?.[item] ?? ownerId; }
  nameIn(ownerId, id) { const c = this.camps[ownerId]; return id === ownerId ? c.owner : c.mateNames?.[id] ?? "someone"; }
  // The owner of the crew camp this account is a campmate in, or null.
  mateOf(accountId) { this.refresh(); return Object.keys(this.camps).find((o) => (this.camps[o].mates ?? []).includes(accountId)) ?? null; }
  all() { this.refresh(); return Object.keys(this.camps).map((id) => this.public(id)); }
  of(accountId) { this.refresh(); return this.camps[accountId] ?? null; }

  // Would this spot work? "" if yes, else the reason.
  check(accountId, x, z, plot) {
    this.refresh();
    const others = Object.entries(this.camps).filter(([id]) => id !== accountId).map(([, c]) => ({ ...c, id: c.owner }));
    return checkSpot(this.layoutItems(), others, { x, z, plot });
  }

  // Put (or move/resize) a camp. Doesn't charge anything: the caller takes the credits first.
  // own: items that are the owner's from now on, whoever had one set up before (the premium bundle).
  // Returns { camp } or { error }.
  place(accountId, owner, { x, z, plot, items, own = [] }, owned) {
    x = snap(x); z = snap(z);
    const why = this.check(accountId, x, z, plot);
    if (why) return { error: why };
    const prev = this.camps[accountId];
    // Campmates' things stay (they were checked when they were set up); the owner's are checked again.
    const theirs = (prev?.items ?? []).filter((i) => this.byOf(accountId, i) !== accountId);
    const ownedHere = [...new Set([...owned, ...theirs])];
    this.camps[accountId] = {
      owner, x, z, plot,
      items: cleanCampItems(items ?? prev?.items ?? ["tent_basic"], ownedHere, plot),
      music: prev?.music ?? DEFAULT_MUSIC,
      mates: prev?.mates ?? [], mateNames: prev?.mateNames ?? {},
      by: Object.fromEntries(Object.entries(prev?.by ?? {}).filter(([i]) => !own.includes(i))),
      ...(prev?.led ? { led: prev.led } : {}),
      ...(prev?.cart ? { cart: true } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.tidy(accountId);
    this.save(accountId);
    return { camp: this.public(accountId) };
  }

  // The owner replaces their own set-up items in one go (campmates' things stay).
  setItems(accountId, items, owned) {
    const c = this.of(accountId);
    if (!c) return { error: "Claim a camp spot first." };
    const theirs = c.items.filter((i) => this.byOf(accountId, i) !== accountId);
    const mine = cleanCampItems(items, owned, c.plot).filter((i) => !theirs.includes(i));
    c.items = cleanCampItems([...mine, ...theirs], [...owned, ...theirs], c.plot);
    for (const i of mine) if (c.by) delete c.by[i];   // the owner's own (no entry = the owner)
    this.tidy(accountId);
    c.updatedAt = new Date().toISOString();
    this.save(accountId);
    return { camp: this.public(accountId) };
  }

  // Set up (on) or pack away (off) one item in the camp owned by `campOwnerId`, as `byId` (the owner
  // or a campmate). You can only set up things you own; you pack away your own things, and the owner
  // can pack away anything. Returns { camp } or { error }.
  setItem(campOwnerId, byId, itemId, on, owned) {
    const c = this.of(campOwnerId);
    if (!c) return { error: "That camp isn't there any more." };
    if (byId !== campOwnerId && !(c.mates ?? []).includes(byId)) return { error: "You're not part of that camp." };
    const item = campItemById(itemId);
    if (!item) return { error: "That's not a camp item." };
    const who = (id) => this.nameIn(campOwnerId, id);
    if (on) {
      if (!owned.includes(itemId)) return { error: `You don't own ${item.name} yet. It's in the shop.` };
      if (c.items.includes(itemId)) {
        const holder = this.byOf(campOwnerId, itemId);
        return holder === byId ? { camp: this.public(campOwnerId) } : { error: `${who(holder)} already set up their ${item.name} here.` };
      }
      let next = [...c.items];
      const same = item.group && next.find((i) => campItemById(i)?.group === item.group);
      if (same) {
        const holder = this.byOf(campOwnerId, same);
        if (holder !== byId && byId !== campOwnerId) return { error: `There's already a ${campItemById(same).name.toLowerCase()} here (${who(holder)}'s).` };
        next = next.filter((i) => i !== same);   // swap tents
      }
      next.push(itemId);
      const cleaned = cleanCampItems(next, next, c.plot);
      if (!cleaned.includes(itemId)) return { error: whyNot(item) };
      c.items = cleaned;
      c.by = { ...(c.by ?? {}), [itemId]: byId };
    } else {
      if (!c.items.includes(itemId)) return { camp: this.public(campOwnerId) };
      const holder = this.byOf(campOwnerId, itemId);
      if (holder !== byId && byId !== campOwnerId) return { error: holder === campOwnerId ? `Only ${c.owner} can pack that away.` : `Only ${who(holder)} or ${c.owner} can pack that away.` };
      this.keep(c, (i) => i !== itemId);
    }
    this.tidy(campOwnerId);
    c.updatedAt = new Date().toISOString();
    this.save(campOwnerId);
    return { camp: this.public(campOwnerId) };
  }

  // What the camp's PA system plays (shared/camps.js → MUSIC_STYLES). The owner picks, or whoever
  // brought the PA to a crew camp.
  setMusic(campOwnerId, style, byId = campOwnerId) {
    const c = this.of(campOwnerId);
    if (!c) return { error: "Claim a camp spot first." };
    if (byId !== campOwnerId && this.byOf(campOwnerId, "pa") !== byId) return { error: `Only ${c.owner} or whoever brought the PA picks the music.` };
    if (!musicById(style)) return { error: "Pick a music style." };
    c.music = style;
    c.updatedAt = new Date().toISOString();
    this.save(campOwnerId);
    return { camp: this.public(campOwnerId) };
  }

  // ---------- Crew camps ----------
  // Add people ([{ id, name }], e.g. the owner's crew) as campmates. Someone already in another crew
  // camp is skipped (one crew camp each), and a camp holds MAX_MATES campmates.
  // Returns { added: [names], skipped: [reasons] } or { error }.
  share(ownerId, people) {
    const c = this.of(ownerId);
    if (!c) return { error: "Claim a camp spot first." };
    c.mates ??= []; c.mateNames ??= {};
    const added = [], skipped = [];
    for (const p of people) {
      if (!p?.id || p.id === ownerId || c.mates.includes(p.id)) continue;
      const other = this.mateOf(p.id);
      if (other) { skipped.push(`${p.name} is already part of ${this.camps[other].owner}'s camp`); continue; }
      if (c.mates.length >= MAX_MATES) { skipped.push(`${p.name} didn't fit: a crew camp holds ${MAX_MATES + 1} people`); continue; }
      c.mates.push(p.id);
      c.mateNames[p.id] = p.name;
      added.push(p.name);
    }
    if (added.length) { c.updatedAt = new Date().toISOString(); this.save(ownerId); }
    return { added, skipped };
  }

  // The owner removes a campmate (by name); their things leave with them. Returns { id, name } or { error }.
  unshare(ownerId, mateName) {
    const c = this.of(ownerId);
    const id = Object.keys(c?.mateNames ?? {}).find((m) => (c.mates ?? []).includes(m) && c.mateNames[m].toLowerCase() === String(mateName).toLowerCase());
    if (!id) return { error: "They're not in your crew camp." };
    return this.removeMate(ownerId, id);
  }

  // A campmate leaves the crew camp they're in. Returns { ownerId, name } or { error }.
  leave(mateId) {
    const ownerId = this.mateOf(mateId);
    if (!ownerId) return { error: "You're not in a crew camp." };
    return { ownerId, ...this.removeMate(ownerId, mateId) };
  }

  removeMate(ownerId, mateId) {
    const c = this.camps[ownerId];
    const name = this.nameIn(ownerId, mateId);
    this.keep(c, (i) => this.byOf(ownerId, i) !== mateId);
    c.mates = (c.mates ?? []).filter((m) => m !== mateId);
    delete c.mateNames?.[mateId];
    this.tidy(ownerId);
    c.updatedAt = new Date().toISOString();
    this.save(ownerId);
    return { id: mateId, name };
  }

  // Keep only some of what's set up. Things that sat on something now gone (a pot over the fire pit, a
  // flag on the tent) are packed away with it, whoever brought them.
  keep(c, fn) {
    const left = c.items.filter(fn);
    c.items = cleanCampItems(left, left, c.plot);
  }

  // Drop "who brought it" entries for things no longer set up.
  tidy(ownerId) {
    const c = this.camps[ownerId];
    if (c?.by) c.by = Object.fromEntries(Object.entries(c.by).filter(([i, id]) => c.items.includes(i) && id !== ownerId));
  }

  // The colour of the LED tent (premium bundle). Any camp can store one; it only shows on an LED tent.
  // The owner picks, or whoever brought the tent to a crew camp.
  setLed(campOwnerId, color, byId = campOwnerId) {
    const c = this.of(campOwnerId);
    if (!c) return { error: "Claim a camp spot first." };
    if (byId !== campOwnerId && this.byOf(campOwnerId, "tent_led") !== byId) return { error: `Only ${c.owner} or whoever brought the LED tent picks its color.` };
    c.led = cleanLedColor(color);
    c.updatedAt = new Date().toISOString();
    this.save(campOwnerId);
    return { camp: this.public(campOwnerId) };
  }

  // Does the owner have a golf cart? It's shown parked at their camp while they aren't driving it.
  setCart(accountId, has) {
    const c = this.of(accountId);
    if (!c || !!c.cart === !!has) return;
    if (has) c.cart = true; else delete c.cart;
    this.save(accountId);
  }

  release(accountId) {
    this.refresh();
    if (!this.camps[accountId]) return false;
    const pub = this.public(accountId);
    delete this.camps[accountId];
    this.save(accountId, pub.id);
    return true;
  }

  // Keep names current (e.g. on join), so signs, the public id and campmate lists match.
  rename(accountId, name) {
    const c = this.of(accountId);
    if (c && c.owner !== name) { const old = c.owner.toLowerCase(); c.owner = name; this.save(accountId, old); }
    const ownerId = this.mateOf(accountId);
    const crew = ownerId && this.camps[ownerId];
    if (crew && crew.mateNames?.[accountId] !== name) { crew.mateNames = { ...(crew.mateNames ?? {}), [accountId]: name }; this.save(ownerId); }
  }

  save(accountId, removedPublicId = "") {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ camps: this.camps }, null, 1));
    renameSync(tmp, this.file);
    this.seen = this.mtime();
    this.emit(accountId, removedPublicId);
  }

  // Listeners get (publicCamp | null, publicId) for every change. Returns an unsubscribe function.
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(accountId, removedPublicId = "") {
    const pub = this.public(accountId);
    for (const fn of this.listeners) {
      try {
        if (removedPublicId && (!pub || pub.id !== removedPublicId)) fn(null, removedPublicId);
        if (pub) fn(pub, pub.id);
      } catch (err) { console.error(err); }
    }
  }
}

// What upgrading from one spot size to another costs in credits (the difference), or null if it
// isn't bigger. The premium 20×20 is never sold for credits: it costs 0 here and the caller checks
// membership (claimCamp / upgradeCamp below).
export function upgradeCost(fromPlot, toPlot) {
  const a = plotById(fromPlot), b = plotById(toPlot);
  if (!a || !b || plotRank(toPlot) <= plotRank(fromPlot)) return null;
  return b.premium ? 0 : Math.max(0, b.price - a.price);
}

// ---------- Claiming and upgrading (the camp rule) ----------
// Every member gets one free 10×10. The 10×20 is a credit upgrade. The 20×20 is for premium members
// only and comes with the premium bundle set up. No networking here: the game room passes in the
// account store, the camp store, the account, whether they're a premium member, and what they own.
// Both return { ok, text } or { error }.

// A premium camp starts with the bundle set up: the LED tent instead of the plain one, plus the
// neon sign, string lights and flag.
function withBundle(items) {
  const rest = items.filter((id) => campItemById(id)?.group !== "tent" && !PREMIUM_BUNDLE.includes(id));
  return [...PREMIUM_BUNDLE, ...rest];
}

export function claimCamp(store, camps, account, { x, z, plot }, { premium = false, owned = FREE_CAMP_ITEMS } = {}) {
  if (camps.of(account.id)) return { error: "You already have a camp. Use Move or Upgrade instead." };
  const size = plotById(plot);
  if (!size) return { error: "Pick a spot size." };
  if (size.premium && !premium) return { error: `The ${size.name} comes with premium membership (${MEMBERSHIP.name}). Your free 10×10 is ready to claim.` };
  const why = camps.check(account.id, x, z, size.id);
  if (why) return { error: why };
  if (size.price > 0) {
    const paid = store.changeCredits(account.id, -size.price, `camp:${size.id}`);
    if (paid.error) return paid;
  }
  const out = camps.place(account.id, account.username, { x, z, plot: size.id, items: size.premium ? withBundle(["tent_basic"]) : ["tent_basic"] }, owned);
  if (out.error) {
    if (size.price > 0) store.changeCredits(account.id, size.price, `refund:camp:${size.id}`);
    return out;
  }
  return { ok: true, text: size.price > 0 || size.premium ? `Your ${size.name} is yours! Set up your camp from the Camp tab.` : `Your free ${size.name} is yours! Set up your camp from the Camp tab.` };
}

export function upgradeCamp(store, camps, account, plot, { premium = false, owned = FREE_CAMP_ITEMS } = {}) {
  const mine = camps.of(account.id);
  if (!mine) return { error: "Claim a camp spot first." };
  const size = plotById(plot);
  const cost = upgradeCost(mine.plot, plot);
  if (cost == null) return { error: "Pick a bigger spot size." };
  if (size.premium && !premium) return { error: `The ${size.name} comes with premium membership (${MEMBERSHIP.name}). It can't be bought with credits.` };
  const why = camps.check(account.id, mine.x, mine.z, plot);
  if (why) return { error: `There isn't room to grow here (${why}) Move somewhere roomier first.` };
  if (cost > 0) {
    const paid = store.changeCredits(account.id, -cost, `camp:upgrade:${plot}`);
    if (paid.error) return paid;
  }
  const out = camps.place(account.id, account.username, { x: mine.x, z: mine.z, plot, items: size.premium ? withBundle(mine.items) : mine.items, own: size.premium ? PREMIUM_BUNDLE : [] }, owned);
  if (out.error) {
    if (cost > 0) store.changeCredits(account.id, cost, `refund:camp:upgrade:${plot}`);
    return out;
  }
  return { ok: true, text: `Upgraded to a ${size.name}!` };
}

let shared = null;
export const campStore = () => (shared ??= new CampStore());
