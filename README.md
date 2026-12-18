# Acquire Online

A full multiplayer implementation of the classic Acquire board game using:

- Supabase Auth for email/OAuth sign-in
- Supabase Postgres for games, players, authoritative state, moves, and push subscriptions
- Supabase Realtime for game-update notifications
- A Node/Express authoritative rules server
- The existing Acquire browser UI/PWA

The blockchain/FHE implementation has been archived in `legacy-blockchain/` and is not used at runtime.

## Architecture

```text
Browser PWA
  ├─ Supabase Auth session
  ├─ sends game actions to the API
  └─ subscribes to realtime lobby/game metadata

Node/Express server
  ├─ verifies Supabase JWTs
  ├─ validates every move with the shared Acquire rules engine
  ├─ stores authoritative private state in Postgres
  ├─ returns filtered per-player views
  └─ sends optional Web Push turn notifications

Supabase Postgres
  ├─ profiles
  ├─ games / game_players
  ├─ game_states / game_moves
  └─ push_subscriptions
```

The server never returns other players' hands or the tile-bag order. Clients receive a filtered view for their own seat.

## Setup

### 1. Create Supabase

1. Create a Supabase project.
2. Open the SQL editor.
3. Run `supabase/migrations/001_initial.sql`.
4. In Authentication → Providers, enable Email.
5. In Authentication → URL Configuration:
   - local development Site URL: `http://localhost:3001`
   - add your production URL when deployed

### 2. Configure environment

```bash
cp .env.example .env
```

Fill in:

```bash
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_ANON_KEY=your-public-anon-key
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
PORT=3001
```

The service role key must remain server-side only. Never commit `.env`.

Push notifications work automatically in local development: the server generates `.vapid-keys.json` on first boot and reuses it on later restarts. That file is private and gitignored.

For production, copy the generated keys into your host's environment variables as `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, and set `VAPID_EMAIL`. You can also generate a fresh pair with:

```bash
npm run generate-vapid
```

### Optional: Google sign-in

Email magic links work without extra OAuth configuration. To enable Google:

1. In Google Cloud Console, create/configure an OAuth consent screen.
2. Create a Web OAuth client.
3. Add this authorized redirect URI:

```text
https://your-project-ref.supabase.co/auth/v1/callback
```

4. Copy the Google Client ID and Client Secret into Supabase → Authentication → Providers → Google.
5. Enable the Google provider.

The application already includes a Google sign-in button; it becomes functional once the provider is configured.

### 3. Run

```bash
npm install
npm run dev
```

Open `http://localhost:3001`.

Sign in with an email magic link, choose a username, create an online game, and share the six-character code or invite link.

## Tests

```bash
npm test
```

The test suite covers the shared rules engine, including serialization, hidden-state views, turn validation, purchase limits, merger disposal, and delayed end-game declaration.

## Gameplay rules implemented

- 2-6 players
- starting tiles and nearest-to-1A first player
- six-tile hands
- tile placement
- chain founding with a free share
- chain growth
- mergers, tied mergers, majority/minority bonuses
- sell/trade/hold merger disposal for each shareholder
- maximum three shares per turn
- safe chains and dead tiles
- optional end-game declaration when a chain is 41+ tiles or all active chains are safe
- end-game bonuses and stock liquidation

## Important production notes

- Game state writes are server-authoritative; browsers cannot directly overwrite state.
- `game_states` and `game_moves` have no client read policies. Clients use the API's filtered view endpoint.
- Realtime events carry only lobby/game metadata; clients then fetch their authorized view.
- Run the server behind HTTPS in production so service workers and push notifications work correctly.

## Legacy blockchain code

The former Fhenix/FHE contracts, Dynamic wallet auth, faucet code, Mongo/Rust notification server, Hardhat tests, and blockchain deployment documentation are preserved in `legacy-blockchain/` for reference only. They are not part of the application runtime.
