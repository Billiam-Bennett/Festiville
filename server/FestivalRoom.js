// One festival "instance". The server owns every player's position;
// clients only send what they WANT to do (inputs), never where they are.
import { Room, ServerError, ErrorCode } from "colyseus";
import { FestivalState, Player, Crew } from "./schema.js";
import { QuestSystem } from "./quests.js";
import { resolveAppearance, isPremiumMember, ownedCampItems, hasGolfCart } from "./entitlements.js";
import { vendorStore } from "./vendors.js";
import { ChatSystem } from "./chat.js";
import { accountStore } from "./accounts.js";
import { layoutStore } from "./layout.js";
import { moderationStore, ACTIONS, REASONS, untilText } from "./moderation.js";
import { buy, rewardQuest } from "./shop.js";
import { campStore, claimCamp, upgradeCamp } from "./camps.js";
import { campSolids } from "../shared/camps.js";
import { HUNT } from "../shared/economy.js";
import { huntDay, huntSpots, foundToday, collectToken, secondsToNextHunt } from "./hunt.js";
import { RideSystem } from "./rides.js";
import { wheelOf, onWheel, cartSolids } from "../shared/rides.js";
import { djStore, resolveSoundcloud } from "./dj.js";
import { parseMixLink } from "../shared/dj.js";
import { LAYOUT, stages } from "../shared/venue.js";

// Which room/connection each signed-in account is using, across all rooms in this server process.
// Signing in somewhere new closes the older connection (close code 4100) instead of letting one
// account appear twice.
const online = new Map();   // account id -> client
export const SIGNED_IN_ELSEWHERE = 4100;
export const KICKED = 4101;
export const BANNED = 4102;
const CHAT_EVIDENCE = 10;   // last few chat lines per player, attached to reports about them

// Tell every staff member online (in any room) how many reports are open, for the 🛡️ button.
let lastStaffCount = -1;
function notifyStaffCount() {
  const count = moderationStore().open().length;
  lastStaffCount = count;
  for (const [accountId, c] of online) if (accountStore().isStaff(accountStore().get(accountId))) c.send("modCount", { count });
}

// How hard the server is working, for /api/health and the once-a-minute log line (server/index.js).
// A tick has 50 ms (20 per second); if ticks regularly take more than ~25 ms, this process is full.
export const serverStats = { rooms: 0, players: 0, ticks: 0, tickMsTotal: 0, tickMsMax: 0 };
export function takeTickStats() {
  const out = { avgTickMs: serverStats.ticks ? +(serverStats.tickMsTotal / serverStats.ticks).toFixed(2) : 0, maxTickMs: +serverStats.tickMsMax.toFixed(2) };
  serverStats.ticks = 0; serverStats.tickMsTotal = 0; serverStats.tickMsMax = 0;
  return out;
}
import { TICK_RATE, sanitizeInput, applyInput, randomSpawn, separatePlayers, setSolids } from "../shared/sim.js";
import { newEmoteState, startEmote, updateEmote } from "../shared/emotes.js";
const HEX = /^#[0-9a-fA-F]{6}$/;
const cleanColor = (c, fallback) => (typeof c === "string" && HEX.test(c) ? c : fallback);

export class FestivalRoom extends Room {
  // Players per festival instance. When a room is full, joinOrCreate opens another copy of the festival.
  maxClients = Number(process.env.FV_ROOM_SIZE) || 100;

  onCreate() {
    this.setState(new FestivalState());
    this.inputs = new Map();   // sessionId -> latest sanitized input
    this.quests = new QuestSystem();
    this.chat = new ChatSystem();
    this.accountOf = new Map();   // sessionId -> account id
    this.recentChat = new Map();  // sessionId -> that player's last few chat lines (evidence for reports)
    this.emotes = new Map();      // sessionId -> emote state (shared/emotes.js); emote + emoteSeq are copied into the schema
    this.rides = new RideSystem();   // who's on the Ferris wheel or driving a golf cart (server/rides.js)
    this.djKey = "";              // what's playing on each stage, to notice when a set starts or ends
    this.sinceBanCheck = 0;
    this.sinceHuntCheck = 0;
    this.huntFound = new Map();   // sessionId -> Set of token numbers that player found today
    this.refreshHunt();
    this.elapsed = 0;          // seconds since the room opened (NOT this.clock: Colyseus uses that name)

    // Crews and quests. Everything is re-checked on the server (distance, crew size, etc.).
    const str = (v) => (typeof v === "string" ? v.slice(0, 40) : "");
    this.onMessage("invite", (client, targetId) => this.quests.invite(client.sessionId, str(targetId), this.elapsed));
    this.onMessage("inviteReply", (client, accept) => this.quests.respond(client.sessionId, accept === true, this.elapsed));
    this.onMessage("leaveCrew", (client) => this.quests.leaveCrew(client.sessionId));
    // You can't talk to a quest giver or start a quest from a Ferris wheel gondola.
    const grounded = (client) => {
      if (!this.rides.onWheel(client.sessionId)) return true;
      client.send("toast", { text: "Get off the Ferris wheel first.", error: true });
      return false;
    };
    this.onMessage("talk", (client, giverId) => grounded(client) && this.quests.talk(client.sessionId, str(giverId), this.state.players.get(client.sessionId)));
    this.onMessage("startQuest", (client, giverId) => grounded(client) && this.quests.startQuest(client.sessionId, str(giverId), this.positions(), this.elapsed));
    this.onMessage("abandonQuest", (client) => this.quests.abandon(client.sessionId));
    this.onMessage("questTalk", (client) => this.quests.vendorTalk(client.sessionId, this.positions()));   // business quests: talk to the vendor at the stall

    // Clients send input ~20x/sec. We keep only the latest one per player,
    // so spamming messages can't make anyone move faster.
    this.onMessage("input", (client, raw) => {
      const input = sanitizeInput(raw);
      const prev = this.inputs.get(client.sessionId);
      if (prev && input.seq <= prev.seq) return;   // ignore old/out-of-order packets
      this.inputs.set(client.sessionId, input);
    });

    // Emotes (shared/emotes.js): "dance", "wave", "jump", … to start one, "" to stop. Moving ends most of
    // them, one-shots end on their own, and the server tells everyone (emote + emoteSeq in the schema).
    this.onMessage("emote", (client, name) => {
      if (this.rides.onWheel(client.sessionId)) return;   // no dancing in a gondola
      const input = this.inputs.get(client.sessionId);
      const moving = !!input && (input.x !== 0 || input.z !== 0);
      if (startEmote(this.emoteState(client.sessionId), name, { now: this.elapsed, moving })) this.syncEmote(client.sessionId);
    });

    // Change your character and accessories mid-game (the 👕 button). The browser sends a classic
    // { look } or a parts-based { recipe } (shared/parts.js), plus { accessories }. The server re-checks
    // entitlements (premium looks/parts/accessories need an unlock) and saves the result to the account.
    this.onMessage("appearance", (client, raw) => {
      const p = this.state.players.get(client.sessionId);
      const account = this.account(client.sessionId);
      if (!p || !account || !raw || typeof raw !== "object") return;
      this.applyAppearance(p, account, resolveAppearance(account, raw, { look: p.look, recipe: p.recipe, accessories: p.accessories }));
    });

    // Credits and the shop. Balances only ever change here on the server (server/shop.js has the rules).
    this.onMessage("wallet", (client) => this.sendWallet(client));
    this.onMessage("buy", (client, id) => {
      const account = this.account(client.sessionId);
      if (!account) return;
      const out = buy(accountStore(), account.id, typeof id === "string" ? id.slice(0, 40) : "", { premium: isPremiumMember(account) });
      client.send("toast", { text: out.error ?? out.text, error: !!out.error });
      this.sendWallet(client);
    });

    // Your camp in the Campground: claim a spot where you stand, upgrade, move, set up items, release.
    this.onMessage("camp", (client, raw) => this.handleCamp(client, raw && typeof raw === "object" ? raw : {}));
    this.onMessage("camps", (client) => client.send("camps", campStore().all()));
    // What's set up in a camp is solid (shared/sim.js), so keep the collision world in step with the camps.
    // A parked golf cart is solid too, at camp or in golf cart parking (shared/rides.js → CART_PARKING).
    this.solidCamps = () => {
      const away = new Set([...this.rides.carts, ...this.rides.parked.keys()].map((id) => this.state.players.get(id)?.name.toLowerCase()));
      setSolids("camps", campStore().all().flatMap((c) => campSolids(c, { cart: !!c.cart && !away.has(c.id) })));
      setSolids("parked carts", [...this.rides.parked.values()].flatMap(cartSolids));
    };
    this.solidCamps();
    this.stopCampUpdates = campStore().onChange((camp, id) => { this.solidCamps(); this.broadcast("camp", { id, camp }); });

    // Rides (server/rides.js). The Ferris wheel: { action: "board" | "off" }. The golf cart: true to drive, false to park.
    this.onMessage("ride", (client, raw) => {
      const id = client.sessionId, p = this.state.players.get(id);
      if (!p) return;
      const wheel = wheelOf(LAYOUT.items);
      if (raw?.action === "board") {
        this.rides.board(id, p, this.elapsed, wheel);
        if (this.rides.onWheel(id) && startEmote(this.emoteState(id), "", { now: this.elapsed, moving: false })) this.syncEmote(id);
      } else if (raw?.action === "off") {
        const at = this.rides.off(id, this.elapsed, wheel);
        if (at) { p.x = at.x; p.z = at.z; }
      }
      this.syncRide(id);
      this.solidCamps();   // getting on the wheel parks your cart back at your camp
      this.sendRideEvents();
    });
    // The shuttle: { to: stop id }. Free; not during a timed quest (shared/rides.js → SHUTTLE).
    this.onMessage("shuttle", (client, raw) => {
      const id = client.sessionId, p = this.state.players.get(id);
      if (!p) return;
      const crew = this.quests.crews.get(this.quests.players.get(id)?.crewId);
      const at = this.rides.shuttle(id, p, typeof raw?.to === "string" ? raw.to.slice(0, 40) : "", LAYOUT.items, { busy: !!crew?.quest?.endsAt });
      if (at) {
        p.x = at.x; p.z = at.z;
        if (startEmote(this.emoteState(id), "", { now: this.elapsed, moving: true })) this.syncEmote(id);
      }
      this.sendRideEvents();
    });
    // The golf cart: true / { on: true } to drive; false / { on: false } to step out and send it back to
    // camp; { on: false, stay: true } to leave it in the golf cart parking you're in.
    this.onMessage("cart", (client, raw) => {
      const a = this.account(client.sessionId), id = client.sessionId, p = this.state.players.get(id);
      if (!a || !p) return;
      const on = raw === true || raw?.on === true;
      const at = this.rides.cart(id, on, { owns: hasGolfCart(a), hasCamp: !!campStore().of(a.id), stay: raw?.stay === true, pos: p, items: LAYOUT.items, now: this.elapsed });
      if (at) { p.x = at.x; p.z = at.z; if (at.rotY !== undefined) p.rotY = at.rotY; }
      this.syncRide(client.sessionId);
      this.solidCamps();
      this.sendRideEvents();
    });

    // DJ sets on the stages (server/dj.js): the stages with what's playing, DJ signup, linking a mix,
    // ending your own set, and staff tools (stop a set, remove / restore / approve a DJ, put a waiting mix on).
    this.onMessage("dj", (client) => this.sendDj(client));
    this.onMessage("djSignup", (client, raw) => this.handleDj(client, "signup", raw));
    this.onMessage("djLink", (client, raw) => this.handleDj(client, "link", raw));
    this.onMessage("djEnd", (client, raw) => this.handleDj(client, "end", raw));
    this.onMessage("djMod", (client, raw) => this.handleDjMod(client, raw ?? {}));
    this.stopDjUpdates = djStore().onChange(() => this.broadcastDj());

    // Chat: the server decides who hears it (nearby players, or your crew) and enforces rate limits.
    this.onMessage("chat", (client, raw) => {
      const account = this.account(client.sessionId);
      const muted = accountStore().mutedMessage(account);
      if (muted) return client.send("toast", { text: muted, error: true });
      const out = this.chat.send(client.sessionId, raw, {
        now: this.elapsed,
        positions: this.positions(),
        crewOf: (id) => this.quests.crews.get(this.quests.players.get(id)?.crewId)?.members ?? [],
      });
      if (!out) return;
      if (out.error) return client.send("toast", { text: out.error, error: true });
      const name = this.state.players.get(client.sessionId)?.name ?? "Someone";
      const msg = { from: client.sessionId, name, text: out.text, channel: out.channel };
      const lines = this.recentChat.get(client.sessionId) ?? [];
      lines.push({ text: out.text, channel: out.channel, at: new Date().toISOString() });
      this.recentChat.set(client.sessionId, lines.slice(-CHAT_EVIDENCE));
      for (const id of out.to) this.clients.find((c) => c.sessionId === id)?.send("chat", msg);
    });

    // Moderation: anyone can report a player; staff can mute, kick or ban (checked here, not in the browser).
    this.onMessage("report", (client, raw) => this.handleReport(client, raw ?? {}));
    this.onMessage("mod", (client, raw) => this.handleModAction(client, raw ?? {}));
    // The staff Reports screen: the open-report count (for the button), the full list, and decisions.
    this.onMessage("modCount", (client) => { if (accountStore().isStaff(this.account(client.sessionId))) client.send("modCount", { count: moderationStore().open().length }); });
    this.onMessage("modQueue", (client) => this.sendQueue(client));
    this.onMessage("modDecide", (client, raw) => this.handleDecision(client, raw ?? {}));

    // Vendor listings: a player asks for the full set once their game is ready to show it,
    // then gets each edit as it's saved.
    this.onMessage("vendors", (client) => client.send("vendors", vendorStore().all()));
    this.stopVendorUpdates = vendorStore().onChange((listing) => this.broadcast("vendor", listing));
    // A new layout from the festival builder: tell everyone (they refresh to walk the new grounds).
    this.stopLayoutUpdates = layoutStore().onChange(() => { this.broadcast("layout", {}); this.refreshHunt(true); });

    // The daily scavenger hunt (server/hunt.js): ask for today's tokens; walking over one picks it up (tick).
    this.onMessage("hunt", (client) => this.sendHunt(client));

    const dt = 1 / TICK_RATE;
    serverStats.rooms++;
    this.setSimulationInterval(() => {
      const t0 = performance.now();
      this.tick(dt);
      const ms = performance.now() - t0;
      serverStats.ticks++; serverStats.tickMsTotal += ms;
      if (ms > serverStats.tickMsMax) serverStats.tickMsMax = ms;
    }, 1000 / TICK_RATE);
    this.setPatchRate(1000 / TICK_RATE);           // send state diffs at the same rate
  }

  tick(dt) {
    this.elapsed += dt;
    this.sinceBanCheck += dt;
    if (this.sinceBanCheck >= 5) { this.sinceBanCheck = 0; this.checkRestrictions(); }
    this.state.time = Math.round(this.elapsed * 10) / 10;
    this.state.players.forEach((player, sessionId) => {
      const input = this.inputs.get(sessionId);
      if (!input) return;
      if (!onWheel(player.ride)) applyInput(player, input, dt);   // collision is inside applyInput (shared/sim.js)
      player.lastSeq = input.seq;
    });
    // Ferris wheel: riders go where their gondola goes, and are set down when the turn is over.
    if (this.rides.wheel.size) {
      for (const r of this.rides.tick(this.elapsed, wheelOf(LAYOUT.items))) {
        const p = this.state.players.get(r.id);
        if (!p) continue;
        if (r.x !== undefined) { p.x = r.x; p.z = r.z; }
        if (r.off) this.syncRide(r.id);
      }
      this.sendRideEvents();
    }
    // Golf carts left in parking too long go back to their camps (checked once a second).
    if (this.rides.parked.size && Math.floor(this.elapsed) !== this.lastParkCheck) {
      this.lastParkCheck = Math.floor(this.elapsed);
      const gone = this.rides.expireParked(this.elapsed, LAYOUT.items);
      if (gone.length) { gone.forEach((id) => this.syncRide(id)); this.solidCamps(); this.sendRideEvents(); }
    }
    // Players standing inside each other drift apart (a soft push; nobody gets trapped).
    separatePlayers(this.state.players.values(), dt);
    // One-shot emotes end on time; walking off ends a dance (or stands you up).
    for (const [id, st] of this.emotes) {
      const input = this.inputs.get(id);
      if (updateEmote(st, { now: this.elapsed, moving: !!input && (input.x !== 0 || input.z !== 0) })) this.syncEmote(id);
    }
    this.sinceHuntCheck += dt;
    if (this.sinceHuntCheck >= 0.25) { this.sinceHuntCheck = 0; this.checkHunt(); }
    this.quests.tick(this.positions(), this.elapsed, dt);
    this.syncQuests();
  }

  positions() {
    const m = new Map();
    this.state.players.forEach((p, id) => m.set(id, { x: p.x, z: p.z }));
    return m;
  }

  // Copy crew/quest state into the synced schema (only fields that changed get sent),
  // and deliver one-off events (invites, toasts, quest offers) to specific players.
  syncQuests() {
    const qs = this.quests;
    for (const [id, crew] of qs.crews) {
      let c = this.state.crews.get(id);
      if (!c) { c = new Crew(); this.state.crews.set(id, c); }
      const members = crew.members.join(",");
      const quest = qs.publicQuest(crew);
      if (c.leader !== crew.leader) c.leader = crew.leader;
      if (c.members !== members) c.members = members;
      if (c.quest !== quest) c.quest = quest;
    }
    for (const id of [...this.state.crews.keys()]) if (!qs.crews.has(id)) this.state.crews.delete(id);
    this.state.players.forEach((p, id) => {
      const qp = qs.players.get(id);
      if (!qp) return;
      const badges = [...qp.badges].join(",");
      if (p.crewId !== qp.crewId) p.crewId = qp.crewId;
      if (p.badges !== badges) {
        p.badges = badges;
        const accountId = this.accountOf.get(id);
        if (accountId) accountStore().setBadges(accountId, [...qp.badges]);   // badges survive restarts
      }
    });
    for (const ev of qs.drainEvents()) {
      const { to, type, ...msg } = ev;
      const client = this.clients.find((c) => c.sessionId === to);
      // Finished a quest: pay credits (server/shop.js decides how many) and tell them their new balance.
      const accountId = type === "questDone" && msg.success ? this.accountOf.get(to) : null;
      if (accountId) msg.credits = rewardQuest(accountStore(), accountId, msg.questId);
      client?.send(type, msg);
      if (accountId && client) this.sendWallet(client);
    }
  }

  // ---------- Rides ----------
  syncRide(sessionId) {
    const p = this.state.players.get(sessionId);
    const ride = this.rides.rideOf(sessionId), parked = this.rides.parkedOf(sessionId);
    if (p && p.ride !== ride) p.ride = ride;
    if (p && p.parked !== parked) p.parked = parked;
  }
  sendRideEvents() {
    for (const { to, type, ...msg } of this.rides.drainEvents()) this.clients.find((c) => c.sessionId === to)?.send(type, msg);
  }

  // ---------- DJ sets ----------
  // The stages as the layout has them now: id, name and genre are all layout data.
  djStages() { return stages().map((s) => ({ id: s.id, label: s.label, genre: s.genre ?? "" })); }
  // Everyone gets the stages and what's playing; you also get your own DJ side; staff get the staff view.
  sendDj(client) {
    const a = this.account(client.sessionId);
    const staff = accountStore().isStaff(a);
    client.send("dj", { ...djStore().public(this.djStages()), me: a ? djStore().mine(a.id, { staff }) : null, staff: staff ? djStore().staffView() : null });
  }
  broadcastDj() {
    this.djKey = djStore().playingKey(this.djStages());
    for (const c of this.clients) this.sendDj(c);
  }
  async handleDj(client, what, raw) {
    const a = this.account(client.sessionId);
    if (!a || !raw || typeof raw !== "object") return;
    const who = { id: a.id, name: a.username };
    // A private SoundCloud link: ask SoundCloud for its player address first.
    let resolved = null;
    if (what === "link") {
      const mix = parseMixLink(raw.url);
      if (mix.secret && !mix.id) resolved = await resolveSoundcloud(mix.url);
      if (!this.account(client.sessionId)) return;   // left while we waited
    }
    const out = what === "signup" ? djStore().signup(who, raw)
      : what === "link" ? djStore().link(who, raw, { stages: this.djStages(), staff: accountStore().isStaff(a), resolved })
      : djStore().end(who, typeof raw.set === "string" ? raw.set : "");
    const text = out.error ?? out.text ?? (what === "signup"
      ? (out.approved ? "You're signed up as a DJ. Link a mix to a stage to play." : "You're signed up! Festival staff approve DJs before they go on; you'll be able to link a mix once you're approved.")
      : "Your set is over. Thanks for playing!");
    client.send("toast", { text, error: !!out.error });
    if (what === "link" && out.ok) console.log(`[dj] ${a.username} linked ${out.set.url} to ${out.set.stage} (${out.set.status})`);
    if (out.error) this.sendDj(client);   // nothing changed, but put their form back in step
  }
  handleDjMod(client, { action, target, reason }) {
    const me = this.account(client.sessionId);
    if (!accountStore().isStaff(me)) return client.send("toast", { text: "Only festival staff can do that.", error: true });
    if (typeof target !== "string") return;
    const dj = djStore();
    const why = typeof reason === "string" ? reason : "";
    const tell = (accountId, text) => online.get(accountId)?.send("toast", { text, error: true });
    let out, done = "";
    if (action === "stop") {
      out = dj.stop(target, me.username, why);
      if (out.ok) { done = `Stopped ${out.set.djName}'s set.`; tell(out.set.dj, "Festival staff stopped your set."); }
    } else if (action === "remove") {
      out = dj.removeDj(target, me.username, why);
      if (out.ok) { done = "DJ removed. Their sets were stopped and they can't link mixes."; tell(target, "Festival staff removed you as a DJ."); }
    } else if (action === "restore") { out = dj.restoreDj(target, me.username); done = "DJ restored."; }
    else if (action === "approve") { out = dj.approveDj(target, me.username); done = "DJ approved. They can link mixes now."; if (out.ok) online.get(target)?.send("toast", { text: "You're approved as a DJ! Link a mix to a stage from 🎧." }); }
    else if (action === "approveSet") { out = dj.approveSet(target, me.username); done = "That mix is on."; }
    else return;
    client.send("toast", { text: out.error ?? done, error: !!out.error });
    if (out.ok) console.log(`[staff] ${me.username}: dj ${action} ${target}${why ? ` (${why})` : ""}`);
  }

  // Put a resolved appearance on a player (only changed fields are synced) and save it as their default.
  applyAppearance(p, account, { look, recipe, accessories }) {
    if (p.look !== look) p.look = look;
    if (p.recipe !== recipe) p.recipe = recipe;
    const acc = accessories.join(",");
    if (p.accessories !== acc) p.accessories = acc;
    accountStore().setLook(account.id, look);
    accountStore().setRecipe(account.id, recipe);
    accountStore().setAccessories(account.id, accessories);
  }

  // The player's own credits, what they own, and their camp (private: only sent to them).
  sendWallet(client) {
    const a = this.account(client.sessionId);
    if (!a) return;
    const store = accountStore();
    campStore().setCart(a.id, hasGolfCart(a));   // their cart is shown parked at their camp
    const crewOwner = campStore().mateOf(a.id);
    client.send("wallet", {
      credits: store.balance(a), unlocks: [...a.unlocks], campItems: ownedCampItems(store, a),
      premium: isPremiumMember(a), cart: hasGolfCart(a),
      camp: campStore().public(a.id),                                   // the camp you own
      crewCamp: crewOwner ? campStore().public(crewOwner) : null,       // a crew camp you're part of
    });
  }

  // A signed-in player in this room, by account id (for telling campmates about changes).
  clientOfAccount(accountId) {
    for (const [sid, id] of this.accountOf) if (id === accountId) return this.clients.find((c) => c.sessionId === sid) ?? null;
    return null;
  }

  // The camp rule itself (free 10×10, credit 10×20, premium 20×20 + bundle) is in server/camps.js.
  handleCamp(client, { action, plot, items, style, color, item, on, camp: which, name }) {
    const a = this.account(client.sessionId);
    const p = this.state.players.get(client.sessionId);
    if (!a || !p) return;
    const store = accountStore(), camps = campStore();
    const say = (text, error = false) => client.send("toast", { text, error });
    const mine = camps.of(a.id);
    const premium = isPremiumMember(a);
    const owned = ownedCampItems(store, a);
    if (action === "claim") {
      const out = claimCamp(store, camps, a, { x: p.x, z: p.z, plot }, { premium, owned });
      say(out.error ?? out.text, !!out.error);
    } else if (action === "upgrade") {
      const out = upgradeCamp(store, camps, a, plot, { premium, owned });
      say(out.error ?? out.text, !!out.error);
    } else if (action === "move") {
      if (!mine) return say("Claim a camp spot first.", true);
      const out = camps.place(a.id, a.username, { x: p.x, z: p.z, plot: mine.plot, items: mine.items }, owned);
      if (out.error) return say(out.error, true);
      say("Camp moved here.");
    } else if (action === "setup") {
      const out = camps.setItems(a.id, items, owned);
      if (out.error) return say(out.error, true);
    } else if (action === "item" || action === "music" || action === "led") {
      // In your own camp, or (camp: "crew") the crew camp you're part of.
      const target = which === "crew" ? camps.mateOf(a.id) : a.id;
      if (!target || !camps.of(target)) return say(which === "crew" ? "You're not in a crew camp." : "Claim a camp spot first.", true);
      const out = action === "item"
        ? camps.setItem(target, a.id, typeof item === "string" ? item : "", on !== false, owned)
        : action === "music" ? camps.setMusic(target, typeof style === "string" ? style : "", a.id)
        : camps.setLed(target, color, a.id);
      if (out.error) return say(out.error, true);
    } else if (action === "share") {
      // Everyone in your crew (in this festival room) becomes a campmate.
      if (!mine) return say("Claim a camp spot first, then share it with your crew.", true);
      const crew = this.quests.crews.get(this.quests.players.get(client.sessionId)?.crewId);
      const people = (crew?.members ?? []).filter((id) => id !== client.sessionId)
        .map((id) => ({ id: this.accountOf.get(id), name: this.state.players.get(id)?.name })).filter((x) => x.id && x.name);
      if (!people.length) return say("Start a crew first: tap a player to invite them, then share your camp.", true);
      const out = camps.share(a.id, people);
      if (out.error) return say(out.error, true);
      if (out.added.length) say(`Shared your camp with ${out.added.join(", ")}. They can set up their things in it from the Camp tab.`);
      if (out.skipped.length) say(`${out.skipped.join(". ")}.`, true);
      for (const n of out.added) {
        const c = this.clients.find((x) => this.state.players.get(x.sessionId)?.name === n);
        if (!c) continue;
        c.send("toast", { text: `${a.username} shared their camp with you! Set up your things in it from 🪙 Shop → Camp.` });
        this.sendWallet(c);
      }
    } else if (action === "unshare") {
      const out = camps.unshare(a.id, typeof name === "string" ? name : "");
      if (out.error) return say(out.error, true);
      say(`${out.name} isn't part of your camp any more. Their things went with them.`);
      const c = this.clientOfAccount(out.id);
      if (c) { c.send("toast", { text: `${a.username} took you off their crew camp.` }); this.sendWallet(c); }
    } else if (action === "leave") {
      const out = camps.leave(a.id);
      if (out.error) return say(out.error, true);
      say("You left the crew camp. Your things came with you.");
      const c = this.clientOfAccount(out.ownerId);
      if (c) { c.send("toast", { text: `${a.username} left your crew camp.` }); this.sendWallet(c); }
    } else if (action === "release") {
      const mates = camps.of(a.id)?.mates ?? [];
      if (!camps.release(a.id)) return say("You don't have a camp.", true);
      say("You packed up and gave back your spot. You can claim a free one again any time.");
      for (const id of mates) this.clientOfAccount(id)?.send("toast", { text: `${a.username} gave back their camp spot, so your crew camp is gone. Your things are still yours.` });
    }
    this.sendWallet(client);
  }

  emoteState(sessionId) {
    let st = this.emotes.get(sessionId);
    if (!st) { st = newEmoteState(); this.emotes.set(sessionId, st); }
    return st;
  }

  syncEmote(sessionId) {
    const p = this.state.players.get(sessionId), st = this.emotes.get(sessionId);
    if (!p || !st) return;
    if (p.emote !== st.emote) p.emote = st.emote;
    if (p.emoteSeq !== st.emoteSeq) p.emoteSeq = st.emoteSeq;
  }

  account(sessionId) {
    const id = this.accountOf.get(sessionId);
    return id ? accountStore().get(id) : null;
  }

  handleReport(client, { target, reason, note }) {
    const me = this.account(client.sessionId);
    const them = typeof target === "string" ? this.account(target) : null;
    if (!me || !them) return client.send("toast", { text: "That player isn't here anymore.", error: true });
    const out = moderationStore().report({
      reporter: { id: me.id, name: me.username },
      target: { id: them.id, name: them.username },
      reason, note, chat: this.recentChat.get(target) ?? [],
    });
    if (out.error) return client.send("toast", { text: out.error, error: true });
    client.send("toast", { text: out.duplicate ? `You already reported ${them.username}. Staff will look at it.` : `Thanks. Your report about ${them.username} was sent to festival staff.` });
    if (out.duplicate) return;
    console.log(`[report] ${me.username} reported ${them.username}: ${reason}${note ? ` (${note})` : ""}`);
    // Let any staff who are online right now know (in any room).
    for (const [accountId, c] of online) {
      if (accountStore().isStaff(accountStore().get(accountId))) c.send("toast", { text: `Report: ${me.username} reported ${them.username} (${REASONS[reason]})`, error: true });
    }
    notifyStaffCount();
  }

  handleModAction(client, { target, action, reason }) {
    const me = this.account(client.sessionId);
    if (!accountStore().isStaff(me) || !ACTIONS[action]) return client.send("toast", { text: "Only festival staff can do that.", error: true });
    const them = typeof target === "string" ? this.account(target) : null;
    if (!them) return client.send("toast", { text: "That player isn't here anymore.", error: true });
    this.applyAction(client, me, them, action, reason);
  }

  // Mute / kick / ban one account, from the player card or the Reports screen. Works on players who
  // are offline or in another room too (except kick, which needs them online). Returns true if done.
  applyAction(client, me, them, action, reason) {
    const act = ACTIONS[action];
    if (!act) return false;
    const fail = (text) => { client.send("toast", { text, error: true }); return false; };
    if (them.id === me.id) return fail("You can't do that to yourself.");
    if (accountStore().isStaff(them)) return fail("Staff can't act on other staff. Use the command line.");
    const why = typeof reason === "string" ? reason.slice(0, 200) : "";
    const theirClient = online.get(them.id);
    if (act.kind === "kick" && !theirClient) return fail(`${them.username} isn't online, so there's nothing to kick. Mute or ban instead.`);

    if (act.kind === "mute") {
      const until = accountStore().restrict(them.id, "mute", act.minutes, why);
      theirClient?.send("toast", { text: `Festival staff muted your chat ${untilText(until)}.`, error: true });
    } else if (act.kind === "ban") {
      accountStore().restrict(them.id, "ban", act.minutes, why);
      this.remove(theirClient, BANNED, accountStore().bannedMessage(accountStore().get(them.id)));
    } else {
      this.remove(theirClient, KICKED, "Festival staff removed you from the festival. You can rejoin, but please follow the festival rules.");
    }
    moderationStore().record({ by: me.username, target: { id: them.id, name: them.username }, action: act.kind, minutes: act.minutes ?? 0, reason: why });
    console.log(`[staff] ${me.username}: ${act.label} ${them.username}${why ? ` (${why})` : ""}`);
    client.send("toast", { text: `${act.label}: ${them.username}. Done.` });
    notifyStaffCount();
    return true;
  }

  // Reports screen: send this staff member the open reports, marking who's online right now.
  sendQueue(client) {
    if (!accountStore().isStaff(this.account(client.sessionId))) return;
    accountStore().refresh();
    const groups = moderationStore().queue().map((g) => {
      const a = accountStore().get(g.target.id);
      return {
        ...g,
        online: online.has(g.target.id),
        staff: accountStore().isStaff(a),
        mutedUntil: accountStore().isMuted(a) ? a.mutedUntil : 0,
        bannedUntil: accountStore().isBanned(a) ? a.bannedUntil : 0,
      };
    });
    client.send("modQueue", { groups, count: moderationStore().open().length });
  }

  // Reports screen decision on one reported player: "dismiss" (nothing to do), or a staff action.
  handleDecision(client, { target, action, reason }) {
    const me = this.account(client.sessionId);
    if (!accountStore().isStaff(me)) return client.send("toast", { text: "Only festival staff can do that.", error: true });
    if (typeof target !== "string") return;
    if (action === "dismiss") {
      const n = moderationStore().dismiss(target, me.username, typeof reason === "string" ? reason : "");
      if (n) {
        console.log(`[staff] ${me.username}: dismissed ${n} report${n === 1 ? "" : "s"}`);
        client.send("toast", { text: `Dismissed ${n} report${n === 1 ? "" : "s"}.` });
        notifyStaffCount();
      }
    } else {
      accountStore().refresh();
      const them = accountStore().get(target);
      if (!them) client.send("toast", { text: "That account doesn't exist anymore.", error: true });
      else if (!ACTIONS[action]) client.send("toast", { text: "Unknown action.", error: true });
      else this.applyAction(client, me, them, action, reason);
    }
    this.sendQueue(client);
  }

  // Tell a player why, then disconnect them (works for any room, via the online map).
  remove(client, code, text) {
    if (!client) return;
    client.send("removed", { code, text });
    setTimeout(() => client.leave(code, text.slice(0, 100)), 100);
  }

  // ---------- Daily scavenger hunt ----------
  // Today's tokens (the same in every room). On a new day or a new layout, everyone gets the new set.
  refreshHunt(force = false) {
    const day = huntDay();
    if (!force && this.hunt?.day === day) return;
    const newDay = this.hunt?.day !== day;
    this.hunt = { day, spots: huntSpots(day) };
    if (newDay) for (const set of this.huntFound.values()) set.clear();
    for (const c of this.clients ?? []) this.sendHunt(c);
  }

  sendHunt(client) {
    const found = this.huntFound.get(client.sessionId) ?? new Set();
    client.send("hunt", {
      day: this.hunt.day,
      spots: this.hunt.spots.map((s) => ({ ...s, found: found.has(s.i) })),
      perToken: HUNT.perToken, bonus: HUNT.bonus, resetsIn: secondsToNextHunt(),
    });
  }

  // Anyone standing on a token they haven't found today picks it up.
  checkHunt() {
    const { day, spots } = this.hunt;
    this.state.players.forEach((p, sessionId) => {
      const found = this.huntFound.get(sessionId);
      const accountId = this.accountOf.get(sessionId);
      if (!found || !accountId || onWheel(p.ride)) return;   // no picking up tokens from a gondola overhead
      for (const s of spots) {
        if (found.has(s.i) || Math.abs(p.x - s.x) > HUNT.range || Math.abs(p.z - s.z) > HUNT.range) continue;
        const out = collectToken(accountStore(), accountId, { day, spots, i: s.i, pos: p });
        if (out.error) continue;
        found.add(s.i);
        const client = this.clients.find((c) => c.sessionId === sessionId);
        client?.send("huntFound", { i: s.i, credits: out.credits, bonus: out.bonus, found: out.found.length, total: spots.length, complete: out.complete });
        if (client) this.sendWallet(client);
      }
    });
  }

  // Bans and staff changes made from the command line reach players who are already in the game.
  checkRestrictions() {
    accountStore().refresh();
    layoutStore().refresh();      // picks up `npm run layout -- restore` while running
    this.refreshHunt();           // a new day brings a new hunt
    campStore().refresh();        // picks up `npm run account -- camp-release` while running
    djStore().refresh();          // picks up `npm run account -- dj-…` while running
    if (djStore().playingKey(this.djStages()) !== this.djKey) this.broadcastDj();   // a set started or ran out
    if (moderationStore().open().length !== lastStaffCount) notifyStaffCount();   // e.g. `npm run account -- close-report`
    this.state.players.forEach((p, sessionId) => {
      const a = this.account(sessionId);
      if (!a) return;
      if (accountStore().isBanned(a)) this.remove(this.clients.find((c) => c.sessionId === sessionId), BANNED, accountStore().bannedMessage(a));
      const staff = accountStore().isStaff(a);
      if (p.staff !== staff) p.staff = staff;
    });
  }

  // Every player must be signed in: the page sends the session token it got from /api/login or /api/signup.
  onAuth(client, options = {}) {
    const account = accountStore().accountForToken(options.token);
    if (!account) throw new ServerError(ErrorCode.AUTH_FAILED, "Please sign in again.");
    const ban = accountStore().bannedMessage(account);
    if (ban) throw new ServerError(ErrorCode.AUTH_FAILED, ban);
    return account;
  }

  onJoin(client, options = {}, account) {
    const older = online.get(account.id);
    if (older && older !== client) older.leave(SIGNED_IN_ELSEWHERE, "Signed in somewhere else");
    online.set(account.id, client);
    this.accountOf.set(client.sessionId, account.id);

    const p = new Player();
    const spawn = randomSpawn();
    p.x = spawn.x;
    p.z = spawn.z;
    p.name = account.username;
    p.staff = accountStore().isStaff(account);
    // What they asked for on the join screen, else what they wore last time (saved on the account).
    this.applyAppearance(p, account, resolveAppearance(account, options, { look: account.look, recipe: account.recipe ?? "", accessories: account.accessories }));
    p.skinTone = cleanColor(options.skinTone, p.skinTone);
    p.shirtColor = cleanColor(options.shirtColor, p.shirtColor);
    this.state.players.set(client.sessionId, p);
    serverStats.players++;
    this.quests.join(client.sessionId, p.name);
    this.quests.players.get(client.sessionId).badges = new Set(account.badges);   // saved progress
    p.badges = [...account.badges].join(",");
    campStore().rename(account.id, account.username);
    this.refreshHunt();
    this.huntFound.set(client.sessionId, new Set(foundToday(account, this.hunt.day)));   // today's hunt progress
    console.log(`[festival ${this.roomId}] ${p.name} joined (${this.clients.length} online)`);
  }

  onDispose() {
    serverStats.rooms--;
    this.stopVendorUpdates?.();
    this.stopLayoutUpdates?.();
    this.stopCampUpdates?.();
    this.stopDjUpdates?.();
  }

  onLeave(client) {
    const p = this.state.players.get(client.sessionId);
    if (this.state.players.has(client.sessionId)) serverStats.players--;
    this.state.players.delete(client.sessionId);
    this.inputs.delete(client.sessionId);
    this.emotes.delete(client.sessionId);
    this.quests.leave(client.sessionId);
    const hadCartOut = this.rides.carts.has(client.sessionId) || this.rides.parked.has(client.sessionId);
    this.rides.leave(client.sessionId);
    if (hadCartOut) this.solidCamps();   // their cart is back at their camp
    this.chat.leave(client.sessionId);
    this.recentChat.delete(client.sessionId);
    this.huntFound.delete(client.sessionId);
    const accountId = this.accountOf.get(client.sessionId);
    this.accountOf.delete(client.sessionId);
    if (accountId && online.get(accountId) === client) online.delete(accountId);
    console.log(`[festival ${this.roomId}] ${p?.name ?? client.sessionId} left (${this.clients.length} online)`);
  }
}
