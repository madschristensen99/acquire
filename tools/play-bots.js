#!/usr/bin/env node
/*
 * Bot players for online Acquire games.
 *
 * setup: creates two bot Supabase users (admin API), gives them profiles,
 *        creates a 3-player game hosted by BotAlpha, joins BotBeta, prints the code.
 * play:  auto-starts the game once full, then plays both bots' turns until the game ends.
 *
 * Usage: node tools/play-bots.js setup|play
 * Config: .bot-game.json next to this script (created by setup).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const Engine = require(path.join(__dirname, '..', 'frontend', 'acquire-engine.js'));
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const STATE_FILE = path.join(__dirname, '..', '.bot-game.json');
const SUPABASE_URL = process.env.SUPABASE_URL;
const ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_URL = process.env.BOT_API_URL || 'https://acquire.wrapsynth.com';

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function supabaseAdminCreateUser(email, password) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`admin create user failed: ${res.status} ${JSON.stringify(body)}`);
  return body;
}

async function login(email, password) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(body)}`);
  return body.access_token;
}

function makeClient(bot) {
  return {
    bot,
    token: null,
    async relogin() {
      this.token = await login(bot.email, bot.password);
    },
    async api(method, apiPath, body) {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!this.token) await this.relogin();
        const res = await fetch(`${API_URL}${apiPath}`, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
        if (res.status === 401 && attempt === 0) { this.token = null; continue; }
        const data = await res.json().catch(() => ({}));
        return { status: res.status, data };
      }
      throw new Error('unreachable');
    }
  };
}

async function ensureBotUser(bot) {
  try {
    const token = await login(bot.email, bot.password);
    if (token) return;
  } catch (error) {
    log(`login for ${bot.email} failed (${error.message}); creating user`);
  }
  await supabaseAdminCreateUser(bot.email, bot.password);
}

async function ensureProfile(client, username) {
  const me = await client.api('GET', '/api/me');
  if (me.data && me.data.profile) { log(`${username}: profile exists`); return; }
  const res = await client.api('POST', '/api/me/profile', { username });
  if (!res.data.success) throw new Error(`profile creation failed for ${username}: ${JSON.stringify(res.data)}`);
  log(`${username}: profile created`);
}

function analyze(view, tile) {
  const chains = new Set();
  const placed = [];
  Engine.adjacent(tile).forEach(neighbor => {
    const value = view.board[neighbor];
    if (value === 'placed') placed.push(neighbor);
    else if (value && value !== 'placed' && view.ca[value]) chains.add(value);
  });
  return { chains: [...chains], placed };
}

function pickTile(view, seat) {
  const hand = view.pl[seat].hand.filter(tile => typeof tile === 'number');
  const stocks = view.pl[seat].stocks;
  let best = null;
  let bestScore = -Infinity;
  for (const tile of hand) {
    if (Engine.isDeadTile(view, tile)) continue;
    const n = analyze(view, tile);
    let score = Math.random() * 4;
    if (n.chains.length >= 2) {
      score += 10;
      if (n.chains.some(c => stocks[c] > 0)) score += 12;
    } else if (n.chains.length === 1) {
      score += 8;
      if (stocks[n.chains[0]] > 0) score += 10;
    } else if (n.placed.length > 0 && Engine.availableChains(view).length > 0) {
      score += 14;
    }
    if (score > bestScore) { bestScore = score; best = tile; }
  }
  return best;
}

function pickPurchases(view, seat) {
  const player = view.pl[seat];
  const active = Engine.activeChains(view)
    .map(chain => ({ chain, price: Engine.sharePrice(chain, Engine.chainSize(view, chain)) }))
    .filter(entry => entry.price > 0 && view.sb[entry.chain] > 0 && entry.price <= player.cash)
    .sort((a, b) => {
      const heldDiff = (player.stocks[b.chain] > 0 ? 1 : 0) - (player.stocks[a.chain] > 0 ? 1 : 0);
      if (heldDiff) return heldDiff;
      return a.price - b.price;
    });
  const purchases = {};
  let count = 0;
  let cash = player.cash;
  for (const entry of active) {
    while (count < 3 && cash >= entry.price && (purchases[entry.chain] || 0) < view.sb[entry.chain]) {
      purchases[entry.chain] = (purchases[entry.chain] || 0) + 1;
      cash -= entry.price;
      count++;
    }
    if (count >= 3) break;
  }
  return purchases;
}

function shouldDeclareEnd(view) {
  if (!Engine.canEndGame(view)) return false;
  const active = Engine.activeChains(view);
  if (active.some(chain => Engine.chainSize(view, chain) >= 41)) return true;
  const foundedCount = 7 - Engine.availableChains(view).length;
  return foundedCount >= 4;
}

async function act(client, view) {
  const seat = view.viewerSeat;
  const me = view.pl[seat];
  const code = view.code || '';
  const act = async (type, payload) => {
    const res = await client.api('POST', `/api/games/${client.gameCode}/actions`, { type, payload, clientVersion: view.version });
    if (!res.data.success) log(`${me.name}: action ${type} rejected: ${JSON.stringify(res.data)}`);
    else log(`${me.name}: ${type} ${JSON.stringify(payload)}`);
    return res.data.success;
  };

  if (view.phase === 'place' && view.cp === seat) {
    const tile = pickTile(view, seat);
    if (tile === null || tile === undefined) { log(`${me.name}: no playable tile found`); return false; }
    return act('place_tile', { tile });
  }
  if (view.phase === 'found' && view.cp === seat) {
    const available = Engine.availableChains(view);
    const chain = available[Math.floor(Math.random() * available.length)];
    return act('found_chain', { chain });
  }
  if (view.phase === 'mergeWin' && view.cp === seat && view.pm && view.pm.tw) {
    const chain = [...view.pm.tw].sort((a, b) => (me.stocks[b] || 0) - (me.stocks[a] || 0))[0];
    return act('merge_winner', { chain });
  }
  if (view.phase === 'dispose' && view.pm && view.pm.cd2 === seat) {
    const defunct = view.pm.df[view.pm.cd];
    const held = me.stocks[defunct] || 0;
    return act('dispose_shares', { sell: held, trade: 0 });
  }
  if (view.phase === 'buy' && view.cp === seat) {
    if (shouldDeclareEnd(view) && !view.endDeclared) {
      await act('end_game', {});
      return true;
    }
    const purchases = pickPurchases(view, seat);
    return act('buy_shares', { purchases });
  }
  return false;
}

async function cmdSetup() {
  const bots = [
    { name: 'BotAlpha', email: 'botalpha@acquire-bots.local', password: crypto.randomBytes(18).toString('hex') },
    { name: 'BotBeta', email: 'botbeta@acquire-bots.local', password: crypto.randomBytes(18).toString('hex') }
  ];
  if (fs.existsSync(STATE_FILE)) {
    const existing = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (existing.gameCode) {
      log(`state file already exists with game ${existing.gameCode}; delete ${STATE_FILE} to start fresh`);
      return;
    }
  }
  for (const bot of bots) await ensureBotUser(bot);
  const clients = bots.map(makeClient);
  for (const client of clients) {
    client.gameCode = null;
    await ensureProfile(client, client.bot.name);
  }
  const host = clients[0];
  const created = await host.api('POST', '/api/games', { maxPlayers: 3 });
  if (!created.data.success) throw new Error(`game creation failed: ${JSON.stringify(created.data)}`);
  const code = created.data.game.code;
  log(`game created with code ${code}`);
  const joined = await clients[1].api('POST', `/api/games/${code}/join`);
  if (!joined.data.success) throw new Error(`BotBeta join failed: ${JSON.stringify(joined.data)}`);
  log('BotBeta joined');
  clients.forEach(client => { client.gameCode = code; });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ gameCode: code, bots }, null, 2), { mode: 0o600 });
  log(`state written to ${STATE_FILE}`);
  console.log(`\nGAME CODE: ${code}\n`);
}

async function cmdPlay() {
  if (!fs.existsSync(STATE_FILE)) throw new Error('no .bot-game.json; run setup first');
  const { gameCode, bots } = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const clients = bots.map(makeClient);
  clients.forEach(client => { client.gameCode = gameCode; });
  log(`playing game ${gameCode} as ${bots.map(b => b.name).join(' and ')}`);

  let started = false;
  let lastLog = 0;
  for (;;) {
    try {
      const hostView = await clients[0].api('GET', `/api/games/${gameCode}`);
      if (!hostView.data.success) {
        log(`game poll failed: ${JSON.stringify(hostView.data)}`);
        await sleep(5000);
        continue;
      }
      const game = hostView.data.game;
      if (game.status === 'lobby') {
        if (game.host === clients[0].bot.name && game.players.length >= game.maxPlayers) {
          const res = await clients[0].api('POST', `/api/games/${gameCode}/start`);
          if (res.data.success) { log('all players present - game started'); started = true; }
          else log(`start failed: ${JSON.stringify(res.data)}`);
        } else if (Date.now() - lastLog > 30000) {
          log(`waiting for players (${game.players.length}/${game.maxPlayers}): ${game.players.join(', ')}`);
          lastLog = Date.now();
        }
        await sleep(4000);
        continue;
      }
      if (game.status === 'finished') {
        log('game is finished - bots exiting');
        return;
      }
      if (!started) { started = true; log('game active'); }

      for (const client of clients) {
        const res = await client.api('GET', `/api/games/${gameCode}/view`);
        if (!res.data.success) continue;
        const view = res.data.view;
        if (!view) continue;
        if (view.phase === 'over') { log('game over - bots exiting'); return; }
        view.version = res.data.version;
        const acted = await act(client, view);
        if (acted) await sleep(1200 + Math.random() * 2000);
      }
      await sleep(1500 + Math.random() * 1500);
    } catch (error) {
      log(`loop error: ${error.message}`);
      await sleep(5000);
    }
  }
}

async function cmdJoin(code) {
  if (!code) throw new Error('usage: node tools/play-bots.js join CODE');
  code = code.toUpperCase();
  let bots = [];
  if (fs.existsSync(STATE_FILE)) {
    bots = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).bots || [];
  }
  const roster = [
    { name: 'BotAlpha', email: 'botalpha@acquire-bots.local' },
    { name: 'BotBeta', email: 'botbeta@acquire-bots.local' },
    { name: 'BotGamma', email: 'botgamma@acquire-bots.local' }
  ];
  for (const entry of roster) {
    if (!bots.find(b => b.email === entry.email)) {
      bots.push({ ...entry, password: crypto.randomBytes(18).toString('hex') });
    }
  }
  for (const bot of bots) await ensureBotUser(bot);
  const clients = bots.map(makeClient);
  for (const client of clients) await ensureProfile(client, client.bot.name);
  for (const client of clients) {
    const res = await client.api('POST', `/api/games/${code}/join`);
    if (!res.data.success) throw new Error(`${client.bot.name} join failed: ${JSON.stringify(res.data)}`);
    log(`${client.bot.name} joined ${code}`);
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify({ gameCode: code, bots }, null, 2), { mode: 0o600 });
  log('state written, starting play loop');
  await cmdPlay();
}

const mode = process.argv[2];
if (mode === 'setup') cmdSetup().catch(error => { console.error(error); process.exit(1); });
else if (mode === 'play') cmdPlay().catch(error => { console.error(error); process.exit(1); });
else if (mode === 'join') cmdJoin(process.argv[3]).catch(error => { console.error(error); process.exit(1); });
else {
  console.log('usage: node tools/play-bots.js setup|play|join CODE');
  process.exit(1);
}
