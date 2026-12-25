const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const webpush = require('web-push');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const Engine = require('../frontend/acquire-engine.js');

const PORT = Number(process.env.PORT || process.env.NOTIFICATION_PORT || 3001);
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY. Copy .env.example to .env and configure Supabase.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

function loadVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY,
      privateKey: process.env.VAPID_PRIVATE_KEY,
      source: 'environment'
    };
  }

  const keyPath = path.join(__dirname, '..', '.vapid-keys.json');
  try {
    const saved = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
    if (saved.publicKey && saved.privateKey) return { ...saved, source: 'file' };
  } catch (error) {
    // Missing or unreadable keys are generated below.
  }

  const generated = webpush.generateVAPIDKeys();
  try {
    fs.writeFileSync(keyPath, JSON.stringify({
      publicKey: generated.publicKey,
      privateKey: generated.privateKey
    }, null, 2), { mode: 0o600 });
    return { ...generated, source: 'generated' };
  } catch (error) {
    console.warn('Could not persist .vapid-keys.json; push subscriptions will break when the server restarts.');
    return { ...generated, source: 'ephemeral' };
  }
}

const vapidKeys = loadVapidKeys();
webpush.setVapidDetails(
  process.env.VAPID_EMAIL || 'mailto:admin@example.com',
  vapidKeys.publicKey,
  vapidKeys.privateKey
);
if (vapidKeys.source === 'generated') console.log('Generated persistent development Web Push keys in .vapid-keys.json');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function publicProfile(profile) {
  return profile && {
    id: profile.id,
    username: profile.username,
    displayName: profile.display_name || profile.username
  };
}

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ success: false, error: 'missing_auth_token' });

    // The JWT subject is decoded unverified only to parallelize the profile
    // fetch; auth is still enforced by the GoTrue validation below.
    let subject = null;
    try {
      subject = JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8')).sub || null;
    } catch (decodeError) {
      subject = null;
    }
    const profileQuery = subject
      ? supabase.from('profiles').select('*').eq('id', subject).maybeSingle()
      : Promise.resolve(null);

    const [{ data, error }, profileResult] = await Promise.all([supabase.auth.getUser(token), profileQuery]);
    if (error || !data || !data.user) return res.status(401).json({ success: false, error: 'invalid_auth_token' });

    let profile = null;
    if (profileResult) {
      if (profileResult.error) throw profileResult.error;
      profile = profileResult.data;
    } else {
      const fallback = await supabase
        .from('profiles')
        .select('*')
        .eq('id', data.user.id)
        .maybeSingle();
      if (fallback.error) throw fallback.error;
      profile = fallback.data;
    }

    req.user = data.user;
    req.profile = profile;
    next();
  } catch (error) {
    next(error);
  }
}

function requireProfile(req, res, next) {
  if (!req.profile) {
    return res.status(428).json({ success: false, error: 'profile_required', message: 'Choose a username before playing online.' });
  }
  next();
}

function generateGameCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

async function getGameByCode(code) {
  const { data, error } = await supabase
    .from('games')
    .select('*')
    .eq('code', String(code || '').toUpperCase())
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function getGamePlayers(gameId) {
  const { data: memberships, error } = await supabase
    .from('game_players')
    .select('game_id,user_id,seat_index,joined_at,profiles(id,username,display_name)')
    .eq('game_id', gameId)
    .order('seat_index', { ascending: true });
  if (error) throw error;

  return memberships.map(member => ({
    game_id: member.game_id,
    user_id: member.user_id,
    seat_index: member.seat_index,
    joined_at: member.joined_at,
    username: member.profiles?.username || 'Unknown',
    displayName: member.profiles?.display_name || member.profiles?.username || 'Unknown'
  }));
}

async function gamePayload(game) {
  const players = await getGamePlayers(game.id);
  return {
    id: game.id,
    code: game.code,
    host: players.find(player => player.user_id === game.host_id)?.username || players[0]?.username || null,
    hostId: game.host_id,
    status: game.status,
    maxPlayers: game.max_players,
    max_players: game.max_players,
    currentPlayerIndex: game.current_player_index,
    current_player: game.current_player_index,
    version: game.version,
    created_at: game.created_at,
    started_at: game.started_at,
    ended_at: game.ended_at,
    players: players.map(player => player.username),
    playerDetails: players.map(player => ({
      id: player.user_id,
      username: player.username,
      displayName: player.displayName,
      seatIndex: player.seat_index
    }))
  };
}

async function requireGameMembership(req, res, next) {
  try {
    const game = await getGameByCode(req.params.code);
    if (!game) return res.status(404).json({ success: false, error: 'game_not_found' });
    const players = await getGamePlayers(game.id);
    const membership = players.find(player => player.user_id === req.user.id);
    if (!membership) return res.status(403).json({ success: false, error: 'not_game_member' });
    req.game = game;
    req.membership = membership;
    req.gamePlayers = players;
    next();
  } catch (error) {
    next(error);
  }
}

function attentionTarget(state) {
  if (!state) return null;
  if (state.phase === 'dispose' && state.pm) return state.pm.cd2;
  return state.cp;
}

async function sendTurnNotification(state, gameCode) {
  if (!vapidKeys.publicKey || !vapidKeys.privateKey || !state || state.phase === 'over') return;

  const targetSeat = attentionTarget(state);
  const player = state.pl[targetSeat];
  if (!player || !player.id) return;

  const { data: subscriptions, error } = await supabase
    .from('push_subscriptions')
    .select('*')
    .eq('user_id', player.id);
  if (error) {
    console.warn(`Push lookup error for ${player.name}:`, error.message);
    return;
  }
  if (!subscriptions || !subscriptions.length) {
    console.log(`Push: turn passed to ${player.name} but they have no subscriptions`);
    return;
  }
  console.log(`Push: notifying ${player.name} (${subscriptions.length} subscription(s), game ${gameCode})`);

  const payload = JSON.stringify({
    title: state.phase === 'dispose' ? 'Acquire - Merger Decision' : 'Acquire - Your Turn!',
    body: state.phase === 'dispose' ? 'A merger needs your share disposal decision.' : 'It is your turn to play.',
    icon: '/icons/icon-192x192.png',
    badge: '/icons/icon-72x72.png',
    tag: 'turn-notification',
    data: { url: gameCode ? `/?join=${gameCode}` : '/' }
  });

  const results = await Promise.allSettled(subscriptions.map(subscription => webpush.sendNotification({
    endpoint: subscription.endpoint,
    keys: subscription.keys
  }, payload)));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn(`Push send failed for ${player.name} sub ${index + 1}:`, result.reason && (result.reason.statusCode + ' ' + result.reason.message));
    } else {
      console.log(`Push sent to ${player.name} sub ${index + 1}: status ${result.value && result.value.statusCode}`);
    }
  });
}

app.get('/api/public-config', (req, res) => {
  res.json({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY || null,
    vapidPublicKey: vapidKeys.publicKey || null
  });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'acquire-server' });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({
    success: true,
    user: { id: req.user.id, email: req.user.email },
    profile: publicProfile(req.profile)
  });
});

app.post('/api/me/profile', requireAuth, asyncRoute(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const displayName = String(req.body.displayName || username).trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_ -]{1,29}$/.test(username)) {
    return res.status(400).json({ success: false, error: 'invalid_username', message: 'Use 2-30 letters, numbers, spaces, underscores, or hyphens.' });
  }

  const row = { id: req.user.id, username, display_name: displayName, updated_at: new Date().toISOString() };
  const { data, error } = await supabase
    .from('profiles')
    .upsert(row, { onConflict: 'id' })
    .select('*')
    .single();

  if (error) {
    if (error.code === '23505') return res.status(409).json({ success: false, error: 'username_taken' });
    throw error;
  }
  res.json({ success: true, profile: publicProfile(data) });
}));

app.get('/api/players', requireAuth, requireProfile, asyncRoute(async (req, res) => {
  const { data, error } = await supabase
    .from('profiles')
    .select('id,username,display_name')
    .order('username', { ascending: true })
    .limit(200);
  if (error) throw error;
  res.json({ success: true, players: data.map(profile => profile.username), profiles: data.map(publicProfile) });
}));

app.get('/api/me/games', requireAuth, requireProfile, asyncRoute(async (req, res) => {
  const { data: memberships, error } = await supabase
    .from('game_players')
    .select('game_id')
    .eq('user_id', req.user.id);
  if (error) throw error;
  if (!memberships.length) return res.json({ success: true, games: [] });

  const ids = memberships.map(member => member.game_id);
  const { data: games, error: gamesError } = await supabase
    .from('games')
    .select('*')
    .in('id', ids)
    .order('updated_at', { ascending: false })
    .limit(20);
  if (gamesError) throw gamesError;

  res.json({ success: true, games: await Promise.all(games.map(gamePayload)) });
}));

app.post('/api/games', requireAuth, requireProfile, asyncRoute(async (req, res) => {
  const maxPlayers = Number(req.body.maxPlayers || req.body.max_players || 6);
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 6) {
    return res.status(400).json({ success: false, error: 'invalid_max_players' });
  }

  let created = null;
  let lastError = null;
  for (let attempt = 0; attempt < 8 && !created; attempt++) {
    const code = generateGameCode();
    const { data, error } = await supabase
      .from('games')
      .insert({ code, host_id: req.user.id, max_players: maxPlayers })
      .select('*')
      .single();
    if (!error) created = data;
    else if (error.code !== '23505') throw error;
    else lastError = error;
  }
  if (!created) throw lastError || new Error('Could not allocate game code');

  const { error: membershipError } = await supabase
    .from('game_players')
    .insert({ game_id: created.id, user_id: req.user.id, seat_index: 0 });
  if (membershipError) throw membershipError;

  res.status(201).json({ success: true, game: await gamePayload(created) });
}));

// Create a fresh lobby with the same roster as a finished game. The
// requester becomes the host and starts the rematch when ready.
app.post('/api/games/:code/rematch', requireAuth, requireProfile, requireGameMembership, asyncRoute(async (req, res) => {
  const game = req.game;
  if (game.status !== 'finished') return res.status(409).json({ success: false, error: 'game_not_finished' });

  let created = null;
  let lastError = null;
  for (let attempt = 0; attempt < 8 && !created; attempt++) {
    const code = generateGameCode();
    const { data, error } = await supabase
      .from('games')
      .insert({ code, host_id: req.user.id, max_players: game.max_players })
      .select('*')
      .single();
    if (!error) created = data;
    else if (error.code !== '23505') throw error;
    else lastError = error;
  }
  if (!created) throw lastError || new Error('Could not allocate game code');

  // Requester first so they land on seat 0; everyone else keeps the roster.
  const ordered = [...req.gamePlayers].sort((a, b) => {
    if (a.user_id === req.user.id) return -1;
    if (b.user_id === req.user.id) return 1;
    return 0;
  });
  const rows = ordered.map((player, index) => ({ game_id: created.id, user_id: player.user_id, seat_index: index }));
  const { error: membershipError } = await supabase.from('game_players').insert(rows);
  if (membershipError) throw membershipError;

  res.status(201).json({ success: true, game: await gamePayload(created) });
}));

app.post('/api/games/:code/join', requireAuth, requireProfile, asyncRoute(async (req, res) => {
  const game = await getGameByCode(req.params.code);
  if (!game) return res.status(404).json({ success: false, error: 'game_not_found' });
  if (game.status !== 'lobby') return res.status(409).json({ success: false, error: 'game_already_started' });

  const players = await getGamePlayers(game.id);
  if (players.some(player => player.user_id === req.user.id)) {
    return res.json({ success: true, game: await gamePayload(game), alreadyJoined: true });
  }
  if (players.length >= game.max_players) return res.status(409).json({ success: false, error: 'game_full' });

  const usedSeats = new Set(players.map(player => player.seat_index));
  let seat = 0;
  while (usedSeats.has(seat)) seat++;

  const { error } = await supabase
    .from('game_players')
    .insert({ game_id: game.id, user_id: req.user.id, seat_index: seat });
  if (error) {
    if (error.code === '23505') return res.status(409).json({ success: false, error: 'game_join_race' });
    throw error;
  }

  await supabase.from('games').update({ updated_at: new Date().toISOString() }).eq('id', game.id);
  res.json({ success: true, game: await gamePayload(game) });
}));

app.get('/api/games/:code', requireAuth, requireProfile, asyncRoute(async (req, res) => {
  const game = await getGameByCode(req.params.code);
  if (!game) return res.status(404).json({ success: false, error: 'game_not_found' });
  const players = await getGamePlayers(game.id);
  const isMember = players.some(player => player.user_id === req.user.id);
  if (!isMember && game.status !== 'lobby') return res.status(403).json({ success: false, error: 'not_game_member' });
  res.json({ success: true, game: await gamePayload(game), isMember });
}));

app.post('/api/games/:code/start', requireAuth, requireProfile, requireGameMembership, asyncRoute(async (req, res) => {
  const game = req.game;
  if (game.host_id !== req.user.id) return res.status(403).json({ success: false, error: 'host_required' });
  if (game.status !== 'lobby') return res.status(409).json({ success: false, error: 'game_already_started' });
  if (req.gamePlayers.length < 2) return res.status(409).json({ success: false, error: 'not_enough_players' });

  // Randomize seating so turn order isn't just join order. The shuffled
  // order lives in state.pl; seats are resolved from player ids in state.
  const shuffled = [...req.gamePlayers];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const state = Engine.createGame(shuffled.map(player => ({ id: player.user_id, name: player.username })));
  const version = game.version + 1;
  state.version = version;

  const { error: stateError } = await supabase
    .from('game_states')
    .upsert({ game_id: game.id, state, version, updated_by: req.user.id }, { onConflict: 'game_id' });
  if (stateError) throw stateError;

  const { error: gameError } = await supabase
    .from('games')
    .update({
      status: 'active',
      version,
      current_player_index: state.cp,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    })
    .eq('id', game.id);
  if (gameError) throw gameError;

  const updated = await getGameByCode(game.code);
  sendTurnNotification(state, game.code).catch(error => console.warn('Push notification failed:', error.message));

  const hostSeat = shuffled.findIndex(player => player.user_id === req.user.id);
  res.json({ success: true, game: await gamePayload(updated), view: Engine.viewerState(state, hostSeat), version });
}));

async function loadAuthoritativeState(gameId) {
  const { data, error } = await supabase
    .from('game_states')
    .select('*')
    .eq('game_id', gameId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

// A player's seat is their position in state.pl, which is shuffled at game
// start. game_players.seat_index only reflects lobby join order, so always
// resolve seats from the state itself.
function seatForUser(state, userId) {
  return (state.pl || []).findIndex(player => player.id === userId);
}

app.get('/api/games/:code/view', requireAuth, requireProfile, requireGameMembership, asyncRoute(async (req, res) => {
  const row = await loadAuthoritativeState(req.game.id);
  if (!row) return res.status(409).json({ success: false, error: 'game_not_started' });
  const state = Engine.normalizeState(row.state);
  res.json({
    success: true,
    view: Engine.viewerState(state, seatForUser(state, req.user.id)),
    version: row.version
  });
}));

app.post('/api/games/:code/actions', requireAuth, requireProfile, requireGameMembership, asyncRoute(async (req, res) => {
  if (req.game.status !== 'active') return res.status(409).json({ success: false, error: 'game_not_active' });
  const row = await loadAuthoritativeState(req.game.id);
  if (!row) return res.status(409).json({ success: false, error: 'game_not_started' });

  if (typeof req.body.clientVersion === 'number' && req.body.clientVersion !== row.version) {
    return res.status(409).json({ success: false, error: 'stale_state', serverVersion: row.version });
  }

  const state = Engine.normalizeState(row.state);
  const previousTarget = attentionTarget(state);
  try {
    Engine.applyAction(state, seatForUser(state, req.user.id), { type: req.body.type, payload: req.body.payload || {} });
  } catch (error) {
    if (error instanceof Engine.GameError) {
      return res.status(422).json({ success: false, error: error.code, message: error.message });
    }
    throw error;
  }

  const nextVersion = row.version + 1;
  state.version = nextVersion;
  const now = new Date().toISOString();
  const { data: updatedRows, error: updateError } = await supabase
    .from('game_states')
    .update({ state, version: nextVersion, updated_by: req.user.id, updated_at: now })
    .eq('game_id', req.game.id)
    .eq('version', row.version)
    .select('version');
  if (updateError) throw updateError;
  if (!updatedRows || updatedRows.length === 0) {
    return res.status(409).json({ success: false, error: 'concurrent_update' });
  }

  const finished = state.phase === 'over';
  const { error: gameUpdateError } = await supabase
    .from('games')
    .update({
      version: nextVersion,
      current_player_index: state.cp,
      status: finished ? 'finished' : 'active',
      ended_at: finished ? now : null,
      updated_at: now
    })
    .eq('id', req.game.id);
  if (gameUpdateError) throw gameUpdateError;

  supabase.from('game_moves').insert({
    game_id: req.game.id,
    user_id: req.user.id,
    version: nextVersion,
    action_type: req.body.type,
    payload: req.body.payload || {}
  }).then(({ error: moveError }) => {
    if (moveError) console.warn('Move history insert failed:', moveError.message);
  });

  // Only notify when responsibility passes to a different player; mid-turn
  // steps for the same player (place, found, buy) must not spam them.
  if (attentionTarget(state) !== previousTarget) {
    console.log(`Push: target changed ${previousTarget} -> ${attentionTarget(state)} in game ${req.game.code} phase ${state.phase}`);
    sendTurnNotification(state, req.game.code).catch(error => console.warn('Push notification failed:', error.message));
  }

  res.json({
    success: true,
    view: Engine.viewerState(state, seatForUser(state, req.user.id)),
    version: nextVersion
  });
}));

app.post('/api/push/subscribe', requireAuth, requireProfile, asyncRoute(async (req, res) => {
  const endpoint = String(req.body.endpoint || '');
  const keys = req.body.keys;
  if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
    return res.status(400).json({ success: false, error: 'invalid_subscription' });
  }
  const { error } = await supabase
    .from('push_subscriptions')
    .upsert({
      user_id: req.user.id,
      endpoint,
      keys,
      user_agent: req.headers['user-agent'] || null,
      updated_at: new Date().toISOString()
    }, { onConflict: 'endpoint' });
  if (error) throw error;
  res.json({ success: true });
}));

app.post('/api/push/unsubscribe', requireAuth, requireProfile, asyncRoute(async (req, res) => {
  const endpoint = String(req.body.endpoint || '');
  if (!endpoint) return res.status(400).json({ success: false, error: 'invalid_endpoint' });
  const { error } = await supabase
    .from('push_subscriptions')
    .delete()
    .eq('user_id', req.user.id)
    .eq('endpoint', endpoint);
  if (error) throw error;
  res.json({ success: true });
}));

app.use('/api', (req, res) => {
  res.status(404).json({ success: false, error: 'not_found' });
});

app.use(express.static(path.join(__dirname, '..', 'frontend')));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'));
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ success: false, error: 'internal_error', message: error.message });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Acquire server listening on http://localhost:${PORT}`);
  });
}

module.exports = { app, supabase };
