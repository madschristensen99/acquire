/* Acquire rules engine — shared by browser and authoritative server. */
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AcquireEngine = factory();
})(typeof self !== 'undefined' ? self : this, function() {
  const CHAINS = ['imperial', 'continental', 'american', 'worldwide', 'festival', 'tower', 'luxor'];
  const CHAIN_LABELS = {
    tower: 'Tower', luxor: 'Luxor', american: 'American', worldwide: 'Worldwide',
    festival: 'Festival', imperial: 'Imperial', continental: 'Continental'
  };
  const CHAIN_TIER = { tower: 0, luxor: 0, american: 1, worldwide: 1, festival: 1, imperial: 2, continental: 2 };
  const ROWS = 9;
  const COLS = 12;
  const TILE_COUNT = ROWS * COLS;
  const MAX_STOCK = 25;
  const STARTING_CASH = 6000;
  const PRICE_TABLE = [
    [200, 300, 400, 500, 600, 700, 800, 900, 1000],
    [300, 400, 500, 600, 700, 800, 900, 1000, 1100],
    [400, 500, 600, 700, 800, 900, 1000, 1100, 1200]
  ];

  class GameError extends Error {
    constructor(message, code) {
      super(message);
      this.name = 'GameError';
      this.code = code || 'invalid_action';
    }
  }

  function sizeIndex(size) {
    if (size <= 1) return -1;
    if (size <= 5) return size - 2;
    if (size <= 10) return 4;
    if (size <= 20) return 5;
    if (size <= 30) return 6;
    if (size <= 40) return 7;
    return 8;
  }

  function sharePrice(chain, size) {
    const idx = sizeIndex(size);
    return idx < 0 ? 0 : PRICE_TABLE[CHAIN_TIER[chain]][idx];
  }

  function majorityBonus(chain, size) { return sharePrice(chain, size) * 10; }
  function minorityBonus(chain, size) { return sharePrice(chain, size) * 5; }
  function tileLabel(index) { return `${index % COLS + 1}${String.fromCharCode(65 + Math.floor(index / COLS))}`; }

  function shuffle(items, rng) {
    const random = rng || Math.random;
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }

  function adjacent(index) {
    const row = Math.floor(index / COLS);
    const col = index % COLS;
    const result = [];
    if (row > 0) result.push(index - COLS);
    if (row < ROWS - 1) result.push(index + COLS);
    if (col > 0) result.push(index - 1);
    if (col < COLS - 1) result.push(index + 1);
    return result;
  }

  function chainSize(state, chain) {
    return state.chains[chain] ? state.chains[chain].length : 0;
  }

  function isSafe(state, chain) { return chainSize(state, chain) >= 11; }
  function availableChains(state) { return CHAINS.filter(chain => !state.ca[chain]); }
  function activeChains(state) { return CHAINS.filter(chain => state.ca[chain]); }
  function currentPlayer(state) { return state.pl[state.cp]; }
  function addLog(state, message) { state.log.push(message); }

  function assertAction(condition, message, code) {
    if (!condition) throw new GameError(message, code);
  }

  function analyzeNeighbors(state, index) {
    const chains = new Set();
    const placed = [];
    adjacent(index).forEach(neighbor => {
      const value = state.board[neighbor];
      if (value === 'placed') placed.push(neighbor);
      else if (value && value !== 'placed' && state.ca[value]) chains.add(value);
    });
    return { chains: [...chains], placed };
  }

  // Permanently dead: merges two safe chains. These can never be played and
  // are exchanged at end of turn. A tile that would found an 8th chain is
  // NOT dead — it is only temporarily unplayable and must be kept.
  function isDeadTile(state, index) {
    const neighbors = analyzeNeighbors(state, index);
    return neighbors.chains.filter(chain => isSafe(state, chain)).length >= 2;
  }

  // True when the tile cannot legally be placed right now: either dead, or
  // it would have to found a chain while all seven chains are active.
  function isUnplayableNow(state, index) {
    if (isDeadTile(state, index)) return true;
    const neighbors = analyzeNeighbors(state, index);
    return neighbors.chains.length === 0 && neighbors.placed.length > 0 && availableChains(state).length === 0;
  }

  function createGame(players, options) {
    if (!Array.isArray(players) || players.length < 2 || players.length > 6) {
      throw new GameError('Acquire requires 2-6 players', 'invalid_player_count');
    }

    const rng = options && options.rng;
    const bag = shuffle(Array.from({ length: TILE_COUNT }, (_, i) => i), rng);
    const gamePlayers = players.map((player, index) => ({
      id: player.id || `player-${index + 1}`,
      name: player.name || `Player ${index + 1}`,
      cash: STARTING_CASH,
      stocks: Object.fromEntries(CHAINS.map(chain => [chain, 0])),
      hand: []
    }));

    const state = {
      board: new Array(TILE_COUNT).fill(null),
      chains: Object.fromEntries(CHAINS.map(chain => [chain, []])),
      ca: Object.fromEntries(CHAINS.map(chain => [chain, false])),
      sb: Object.fromEntries(CHAINS.map(chain => [chain, MAX_STOCK])),
      bag,
      pl: gamePlayers,
      cp: 0,
      phase: 'place',
      msg: 'Place a tile.',
      log: [],
      pm: null,
      pft: null,
      pfa: null,
      endDeclared: false,
      version: 0
    };

    const startTiles = gamePlayers.map((player, index) => {
      const tile = state.bag.pop();
      state.board[tile] = 'placed';
      return { playerIndex: index, name: player.name, tile };
    });

    gamePlayers.forEach(player => {
      while (player.hand.length < 6 && state.bag.length) player.hand.push(state.bag.pop());
      player.hand.sort((a, b) => a - b);
    });

    // Acquire turn order is determined by the starting tile nearest 1A.
    const first = startTiles.reduce((best, entry) => entry.tile < best.tile ? entry : best, startTiles[0]);
    state.cp = first.playerIndex;
    startTiles.forEach(entry => addLog(state, `${entry.name} drew starting tile ${tileLabel(entry.tile)}.`));
    addLog(state, `${gamePlayers[state.cp].name} goes first.`);
    return state;
  }

  function absorbPlacedTiles(state, chain) {
    let changed = true;
    while (changed) {
      changed = false;
      [...state.chains[chain]].forEach(tile => {
        adjacent(tile).forEach(neighbor => {
          if (state.board[neighbor] === 'placed') {
            state.board[neighbor] = chain;
            if (!state.chains[chain].includes(neighbor)) state.chains[chain].push(neighbor);
            changed = true;
          }
        });
      });
    }
  }

  function addToChain(state, chain, tile) {
    state.board[tile] = chain;
    if (!state.chains[chain].includes(tile)) state.chains[chain].push(tile);
    state.chains[chain].sort((a, b) => a - b);
  }

  function foundChain(state, chain) {
    const tile = state.pft;
    const placedNeighbors = state.pfa || [];
    state.ca[chain] = true;
    state.chains[chain] = [];
    addToChain(state, chain, tile);
    placedNeighbors.forEach(neighbor => addToChain(state, chain, neighbor));
    absorbPlacedTiles(state, chain);

    const player = currentPlayer(state);
    if (state.sb[chain] > 0) {
      player.stocks[chain]++;
      state.sb[chain]--;
    }
    addLog(state, `${player.name} founded ${CHAIN_LABELS[chain]} (size ${chainSize(state, chain)}). Free share awarded.`);
    state.pft = null;
    state.pfa = null;
    moveToBuyPhase(state);
  }

  function placeTile(state, playerIndex, tile) {
    assertAction(state.phase === 'place', 'Cannot place a tile in this phase', 'wrong_phase');
    assertAction(playerIndex === state.cp, 'Not your turn', 'not_your_turn');
    assertAction(Number.isInteger(tile) && tile >= 0 && tile < TILE_COUNT, 'Invalid tile', 'invalid_tile');
    assertAction(state.board[tile] === null, 'That board space is occupied', 'occupied_tile');

    const player = state.pl[playerIndex];
    const handIndex = player.hand.indexOf(tile);
    assertAction(handIndex !== -1, 'That tile is not in your hand', 'tile_not_in_hand');
    assertAction(!isDeadTile(state, tile), 'That tile can never be played (it would merge two safe chains)', 'dead_tile');
    assertAction(!isUnplayableNow(state, tile), 'That tile cannot be played right now: no chain is available to found', 'tile_unplayable_now');

    player.hand.splice(handIndex, 1);
    const neighbors = analyzeNeighbors(state, tile);

    if (neighbors.chains.length === 0) {
      state.board[tile] = 'placed';
      if (neighbors.placed.length > 0) {
        const available = availableChains(state);
        if (available.length === 0) {
          addLog(state, `${player.name} placed ${tileLabel(tile)}.`);
          moveToBuyPhase(state);
        } else {
          state.pft = tile;
          state.pfa = neighbors.placed;
          if (available.length === 1) foundChain(state, available[0]);
          else {
            state.phase = 'found';
            state.msg = 'Choose a chain to found.';
          }
        }
      } else {
        addLog(state, `${player.name} placed ${tileLabel(tile)}.`);
        moveToBuyPhase(state);
      }
    } else if (neighbors.chains.length === 1) {
      const chain = neighbors.chains[0];
      addToChain(state, chain, tile);
      neighbors.placed.forEach(placed => addToChain(state, chain, placed));
      absorbPlacedTiles(state, chain);
      addLog(state, `${player.name} grew ${CHAIN_LABELS[chain]} to ${chainSize(state, chain)}.`);
      moveToBuyPhase(state);
    } else {
      state.board[tile] = 'placed';
      startMerger(state, tile, neighbors.chains, neighbors.placed);
    }
    return state;
  }

  function chooseFoundChain(state, playerIndex, chain) {
    assertAction(state.phase === 'found', 'No chain founding choice is pending', 'wrong_phase');
    assertAction(playerIndex === state.cp, 'Not your turn', 'not_your_turn');
    assertAction(availableChains(state).includes(chain), 'That chain is not available', 'invalid_chain');
    foundChain(state, chain);
    return state;
  }

  function startMerger(state, tile, chains, placedNeighbors) {
    chains.sort((a, b) => chainSize(state, b) - chainSize(state, a));
    const largest = chainSize(state, chains[0]);
    const tied = chains.filter(chain => chainSize(state, chain) === largest);
    state.pm = { tt: tile, cl: chains, ap: placedNeighbors, w: null, df: [], cd: 0, cd2: 0, dp: [] };
    if (tied.length === 1) {
      state.pm.w = tied[0];
      state.pm.df = chains.filter(chain => chain !== tied[0]).sort((a, b) => chainSize(state, b) - chainSize(state, a));
      startDisposalRound(state);
    } else {
      state.phase = 'mergeWin';
      state.msg = 'Tied chains - choose the surviving chain.';
      state.pm.tw = tied;
    }
  }

  function chooseMergerWinner(state, playerIndex, chain) {
    assertAction(state.phase === 'mergeWin', 'No merger winner choice is pending', 'wrong_phase');
    assertAction(playerIndex === state.cp, 'Not your turn', 'not_your_turn');
    assertAction(state.pm && state.pm.tw && state.pm.tw.includes(chain), 'Invalid surviving chain', 'invalid_chain');
    const merger = state.pm;
    merger.w = chain;
    merger.df = merger.cl.filter(item => item !== chain).sort((a, b) => chainSize(state, b) - chainSize(state, a));
    merger.tw = null;
    startDisposalRound(state);
    return state;
  }

  // Disposal order: descending by shares held in the defunct chain, since
  // the survivor's stock supply is limited and larger holders should get
  // first access to trades. Ties break clockwise from the merger player.
  function pickNextDisposer(state) {
    const merger = state.pm;
    const defunct = merger.df[merger.cd];
    let best = -1;
    let bestShares = 0;
    for (let k = 0; k < state.pl.length; k++) {
      const idx = (state.cp + k) % state.pl.length;
      if (merger.dp.includes(idx)) continue;
      const shares = state.pl[idx].stocks[defunct];
      if (shares > bestShares) {
        bestShares = shares;
        best = idx;
      }
    }
    return best;
  }

  function startDisposalRound(state) {
    const merger = state.pm;
    if (!merger) return;
    if (merger.cd >= merger.df.length) {
      finishMerger(state);
      return;
    }
    payBonuses(state, merger.df[merger.cd]);
    merger.dp = [];
    advanceDisposal(state);
  }

  function payBonuses(state, chain) {
    const size = chainSize(state, chain);
    const majority = majorityBonus(chain, size);
    const minority = minorityBonus(chain, size);
    const holders = state.pl
      .map((player, index) => ({ index, shares: player.stocks[chain] }))
      .filter(holder => holder.shares > 0)
      .sort((a, b) => b.shares - a.shares);
    if (!holders.length) return;

    if (holders.length === 1) {
      state.pl[holders[0].index].cash += majority + minority;
      addLog(state, `${state.pl[holders[0].index].name} receives $${(majority + minority).toLocaleString()} bonus (${CHAIN_LABELS[chain]}).`);
      return;
    }

    const topShares = holders[0].shares;
    const majorityHolders = holders.filter(holder => holder.shares === topShares);
    if (majorityHolders.length > 1) {
      const split = Math.floor((majority + minority) / majorityHolders.length / 100) * 100;
      majorityHolders.forEach(holder => {
        state.pl[holder.index].cash += split;
        addLog(state, `${state.pl[holder.index].name} receives $${split.toLocaleString()} (tied majority, ${CHAIN_LABELS[chain]}).`);
      });
      return;
    }

    state.pl[majorityHolders[0].index].cash += majority;
    addLog(state, `${state.pl[majorityHolders[0].index].name} receives $${majority.toLocaleString()} majority (${CHAIN_LABELS[chain]}).`);

    const remainder = holders.filter(holder => holder.shares !== topShares);
    if (remainder.length) {
      const secondShares = remainder[0].shares;
      const minorityHolders = remainder.filter(holder => holder.shares === secondShares);
      const split = Math.floor(minority / minorityHolders.length / 100) * 100;
      minorityHolders.forEach(holder => {
        state.pl[holder.index].cash += split;
        addLog(state, `${state.pl[holder.index].name} receives $${split.toLocaleString()} minority (${CHAIN_LABELS[chain]}).`);
      });
    }
  }

  function promptDisposal(state) {
    const merger = state.pm;
    const defunct = merger.df[merger.cd];
    const player = state.pl[merger.cd2];
    if (player.stocks[defunct] === 0) {
      advanceDisposal(state);
      return;
    }
    state.phase = 'dispose';
    state.msg = `${player.name}: dispose of ${CHAIN_LABELS[defunct]} shares.`;
  }

  function disposeShares(state, playerIndex, sell, trade) {
    assertAction(state.phase === 'dispose', 'No share disposal is pending', 'wrong_phase');
    const merger = state.pm;
    assertAction(merger && playerIndex === merger.cd2, 'Not your disposal decision', 'not_your_turn');
    sell = Number(sell) || 0;
    trade = Number(trade) || 0;
    assertAction(Number.isInteger(sell) && sell >= 0, 'Invalid sell amount', 'invalid_amount');
    assertAction(Number.isInteger(trade) && trade >= 0, 'Invalid trade amount', 'invalid_amount');

    const defunct = merger.df[merger.cd];
    const player = state.pl[playerIndex];
    const price = sharePrice(defunct, chainSize(state, defunct));
    assertAction(sell + trade * 2 <= player.stocks[defunct], 'Not enough shares for that disposal', 'insufficient_shares');
    assertAction(trade === 0 || state.sb[merger.w] >= trade, 'Not enough surviving-chain stock remains', 'insufficient_stock');

    if (sell > 0) {
      player.cash += sell * price;
      player.stocks[defunct] -= sell;
      state.sb[defunct] += sell;
      addLog(state, `${player.name} sold ${sell} ${CHAIN_LABELS[defunct]} for $${(sell * price).toLocaleString()}.`);
    }
    if (trade > 0) {
      player.stocks[defunct] -= trade * 2;
      state.sb[defunct] += trade * 2;
      player.stocks[merger.w] += trade;
      state.sb[merger.w] -= trade;
      addLog(state, `${player.name} traded ${trade * 2} ${CHAIN_LABELS[defunct]} for ${trade} ${CHAIN_LABELS[merger.w]}.`);
    }
    const held = player.stocks[defunct];
    if (held > 0) addLog(state, `${player.name} held ${held} ${CHAIN_LABELS[defunct]}.`);
    if (!sell && !trade && !held) addLog(state, `${player.name} had no ${CHAIN_LABELS[defunct]} shares.`);
    advanceDisposal(state);
    return state;
  }

  function advanceDisposal(state) {
    const merger = state.pm;
    const pick = pickNextDisposer(state);
    if (pick !== -1) {
      merger.cd2 = pick;
      merger.dp.push(pick);
      promptDisposal(state);
      return;
    }
    merger.cd++;
    if (merger.cd < merger.df.length) {
      merger.dp = [];
      startDisposalRound(state);
    } else {
      finishMerger(state);
    }
  }

  function finishMerger(state) {
    const merger = state.pm;
    const winner = merger.w;
    merger.df.forEach(defunct => {
      state.chains[defunct].forEach(tile => addToChain(state, winner, tile));
      state.chains[defunct] = [];
      state.ca[defunct] = false;
    });
    addToChain(state, winner, merger.tt);
    merger.ap.forEach(tile => addToChain(state, winner, tile));
    absorbPlacedTiles(state, winner);
    addLog(state, `Merger complete. ${CHAIN_LABELS[winner]} is now size ${chainSize(state, winner)}.`);
    state.pm = null;
    moveToBuyPhase(state);
  }

  function canEndGame(state) {
    const active = activeChains(state);
    if (!active.length) return false;
    return active.some(chain => chainSize(state, chain) >= 41) || active.every(chain => isSafe(state, chain));
  }

  function moveToBuyPhase(state) {
    const active = activeChains(state);
    if (!active.length) {
      endTurn(state);
      return;
    }
    const player = currentPlayer(state);
    const canAfford = active.some(chain => {
      const price = sharePrice(chain, chainSize(state, chain));
      return price > 0 && price <= player.cash && state.sb[chain] > 0;
    });
    state.phase = 'buy';
    state.msg = canEndGame(state)
      ? (canAfford ? 'Buy up to 3 shares. You may end the game.' : 'You may end the game.')
      : (canAfford ? 'Buy up to 3 shares.' : 'No shares available in your price range.');
  }

  function validatePurchases(state, playerIndex, purchases) {
    const player = state.pl[playerIndex];
    const entries = Object.entries(purchases || {}).filter(([, amount]) => amount > 0);
    const count = entries.reduce((sum, [, amount]) => sum + amount, 0);
    assertAction(count <= 3, 'You may buy at most 3 shares', 'purchase_limit');
    let total = 0;
    entries.forEach(([chain, amount]) => {
      assertAction(CHAINS.includes(chain), 'Unknown chain', 'invalid_chain');
      assertAction(Number.isInteger(amount), 'Share amounts must be integers', 'invalid_amount');
      assertAction(state.ca[chain], 'Cannot buy stock in an inactive chain', 'inactive_chain');
      assertAction(state.sb[chain] >= amount, 'Not enough stock remains', 'insufficient_stock');
      total += sharePrice(chain, chainSize(state, chain)) * amount;
    });
    assertAction(total <= player.cash, 'Insufficient cash', 'insufficient_cash');
    return { entries, total, count };
  }

  function buyShares(state, playerIndex, purchases) {
    assertAction(state.phase === 'buy', 'Cannot buy shares in this phase', 'wrong_phase');
    assertAction(playerIndex === state.cp, 'Not your turn', 'not_your_turn');
    const player = state.pl[playerIndex];
    const validated = validatePurchases(state, playerIndex, purchases || {});
    validated.entries.forEach(([chain, amount]) => {
      const price = sharePrice(chain, chainSize(state, chain));
      player.cash -= price * amount;
      player.stocks[chain] += amount;
      state.sb[chain] -= amount;
      addLog(state, `${player.name} bought ${amount} ${CHAIN_LABELS[chain]} at $${price}.`);
    });
    if (!validated.count) addLog(state, `${player.name} passed.`);
    endTurn(state);
    return state;
  }

  function endTurn(state) {
    if (state.endDeclared) {
      endGame(state);
      return;
    }
    // Automatic end: once any chain reaches 41 tiles the game is over,
    // no declaration needed. (The all-chains-safe condition remains a
    // manual declaration since ending early is a strategic choice.)
    if (activeChains(state).some(chain => chainSize(state, chain) >= 41)) {
      addLog(state, 'A chain reached 41 tiles. The game ends automatically.');
      endGame(state);
      return;
    }
    const player = currentPlayer(state);
    while (player.hand.length < 6 && state.bag.length) player.hand.push(state.bag.pop());
    player.hand.sort((a, b) => a - b);

    let replaced = true;
    while (replaced) {
      replaced = false;
      for (let i = player.hand.length - 1; i >= 0; i--) {
        if (isDeadTile(state, player.hand[i])) {
          player.hand.splice(i, 1);
          if (state.bag.length) {
            player.hand.push(state.bag.pop());
            replaced = true;
          }
        }
      }
      player.hand.sort((a, b) => a - b);
    }

    // Determine whether the game can still progress. If no player can place,
    // the only escape is a dead-tile exchange drawing fresh tiles — so unless
    // someone holds dead tiles and the bag is non-empty, the game is over.
    const canAnyonePlace = state.pl.some(p => p.hand.some(tile => !isUnplayableNow(state, tile)));
    if (!canAnyonePlace) {
      const escapePossible = state.bag.length > 0 && state.pl.some(p => p.hand.some(tile => isDeadTile(state, tile)));
      if (!escapePossible) {
        endGame(state);
        return;
      }
    }

    state.cp = (state.cp + 1) % state.pl.length;
    const nextPlayer = currentPlayer(state);
    if (nextPlayer.hand.some(tile => !isUnplayableNow(state, tile))) {
      state.phase = 'place';
      state.msg = 'Place a tile.';
      return;
    }

    // No playable tile: placement is skipped, but per the official rules the
    // player still buys stock (and exchanges dead tiles at end of turn).
    if (nextPlayer.hand.length === 0) addLog(state, `${nextPlayer.name} has no tiles and cannot place.`);
    else addLog(state, `${nextPlayer.name} has no playable tiles and skips placement.`);
    moveToBuyPhase(state);
  }

  function declareGameEnd(state, playerIndex) {
    assertAction(state.phase === 'buy', 'Cannot declare the end of the game in this phase', 'wrong_phase');
    assertAction(playerIndex === state.cp, 'Not your turn', 'not_your_turn');
    assertAction(canEndGame(state), 'Game-ending conditions have not been met', 'end_conditions_not_met');
    if (!state.endDeclared) {
      state.endDeclared = true;
      const player = state.pl[playerIndex];
      addLog(state, `${player.name} declared the end of the game.`);
      state.msg = 'Game end declared. Buy shares or pass to finish your turn.';
    }
    return state;
  }

  function endGame(state, playerIndex) {
    if (typeof playerIndex === 'number') {
      return declareGameEnd(state, playerIndex);
    }

    addLog(state, '=== GAME ENDING ===');
    activeChains(state).forEach(chain => {
      addLog(state, `Final bonuses for ${CHAIN_LABELS[chain]} (size ${chainSize(state, chain)}):`);
      payBonuses(state, chain);
      const price = sharePrice(chain, chainSize(state, chain));
      state.pl.forEach(player => {
        if (player.stocks[chain] > 0) {
          const value = player.stocks[chain] * price;
          player.cash += value;
          addLog(state, `${player.name} liquidated ${player.stocks[chain]} ${CHAIN_LABELS[chain]} for $${value.toLocaleString()}.`);
          state.sb[chain] += player.stocks[chain];
          player.stocks[chain] = 0;
        }
      });
    });
    state.phase = 'over';
    state.msg = 'Game Over.';
    addLog(state, '=== FINAL STANDINGS ===');
    const sorted = [...state.pl].sort((a, b) => b.cash - a.cash);
    sorted.forEach((player, index) => addLog(state, `${index + 1}. ${player.name}: $${player.cash.toLocaleString()}`));
    addLog(state, `Winner: ${sorted[0].name}!`);
    return state;
  }

  function applyAction(state, playerIndex, action) {
    const type = action && action.type;
    const payload = (action && action.payload) || {};
    if (type === 'place_tile') return placeTile(state, playerIndex, payload.tile);
    if (type === 'found_chain') return chooseFoundChain(state, playerIndex, payload.chain);
    if (type === 'merge_winner') return chooseMergerWinner(state, playerIndex, payload.chain);
    if (type === 'dispose_shares') return disposeShares(state, playerIndex, payload.sell, payload.trade);
    if (type === 'buy_shares') return buyShares(state, playerIndex, payload.purchases || {});
    if (type === 'end_game') return endGame(state, playerIndex);
    throw new GameError('Unknown action type', 'unknown_action');
  }

  function normalizeState(state) {
    const copy = JSON.parse(JSON.stringify(state));
    CHAINS.forEach(chain => {
      if (!Array.isArray(copy.chains[chain])) copy.chains[chain] = [];
    });
    return copy;
  }

  function viewerState(state, viewerIndex) {
    const view = normalizeState(state);
    // Keep the exact bag order server-side. The client only needs the count.
    view.bag = new Array(state.bag.length).fill(null);
    view.pl = view.pl.map((player, index) => {
      if (index === viewerIndex) return player;
      return { ...player, hand: new Array(player.hand.length).fill(null) };
    });
    view.viewerSeat = viewerIndex;
    return view;
  }

  return {
    CHAINS,
    CHAIN_LABELS,
    CHAIN_TIER,
    ROWS,
    COLS,
    TILE_COUNT,
    MAX_STOCK,
    STARTING_CASH,
    GameError,
    createGame,
    normalizeState,
    viewerState,
    applyAction,
    placeTile,
    chooseFoundChain,
    chooseMergerWinner,
    disposeShares,
    buyShares,
    declareGameEnd,
    endGame,
    chainSize,
    sharePrice,
    majorityBonus,
    minorityBonus,
    isSafe,
    activeChains,
    availableChains,
    isDeadTile,
    isUnplayableNow,
    canEndGame,
    adjacent,
    tileLabel
  };
});
