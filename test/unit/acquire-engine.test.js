const assert = require('assert');
const Engine = require('../../frontend/acquire-engine.js');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}`);
    throw error;
  }
}

test('creates a serializable game for 2-6 players', () => {
  const state = Engine.createGame([{ id: 'a', name: 'Alice' }, { id: 'b', name: 'Bob' }]);
  assert.strictEqual(state.pl.length, 2);
  assert.strictEqual(state.phase, 'place');
  assert.strictEqual(state.pl[0].hand.length, 6);
  assert.strictEqual(state.pl[1].hand.length, 6);
  assert.strictEqual(state.bag.length, Engine.TILE_COUNT - 14);
  assert.ok(Array.isArray(state.chains.imperial));
  const roundTripped = JSON.parse(JSON.stringify(state));
  assert.deepStrictEqual(roundTripped.chains, state.chains);
});

test('uses starting tile nearest 1A to choose first player', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }, { name: 'Cara' }]);
  assert.ok(Number.isInteger(state.cp));
  assert.ok(state.cp >= 0 && state.cp < 3);
  assert.match(state.log[state.log.length - 1], /goes first/);
});

test('rejects tile placement by the wrong player', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }]);
  const wrongSeat = state.cp === 0 ? 1 : 0;
  const tile = state.pl[wrongSeat].hand[0];
  assert.throws(() => Engine.placeTile(state, wrongSeat, tile), /Not your turn/);
});

test('places a legal tile and advances to buy or next turn', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }]);
  const seat = state.cp;
  const tile = state.pl[seat].hand.find(candidate => state.board[candidate] === null && !Engine.isUnplayableNow(state, candidate));
  assert.notStrictEqual(tile, undefined);
  Engine.placeTile(state, seat, tile);
  assert.ok(['buy', 'found', 'mergeWin', 'place', 'over'].includes(state.phase));
  assert.strictEqual(state.pl[seat].hand.includes(tile), false);
});

test('growing a chain absorbs the whole connected unincorporated tile cluster', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }]);
  state.board = new Array(Engine.TILE_COUNT).fill(null);
  state.chains.tower = [0];
  state.ca.tower = true;
  state.board[0] = 'tower';
  state.board[2] = 'placed';
  state.board[3] = 'placed';
  state.cp = 0;
  state.phase = 'place';
  state.pl[0].hand = [1];

  Engine.placeTile(state, 0, 1);
  assert.deepStrictEqual(state.chains.tower, [0, 1, 2, 3]);
  assert.strictEqual(state.board[3], 'tower');
});

test('buy validation rejects more than three shares', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }]);
  state.phase = 'buy';
  state.ca.tower = true;
  state.chains.tower = [30, 31];
  assert.throws(
    () => Engine.buyShares(state, state.cp, { tower: 4 }),
    /at most 3 shares/
  );
});



test('declaring game end still allows the current player to finish the turn', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }]);
  state.phase = 'buy';
  state.ca.tower = true;
  state.chains.tower = Array.from({ length: 41 }, (_, i) => i);
  Engine.endGame(state, state.cp);
  assert.strictEqual(state.endDeclared, true);
  assert.strictEqual(state.phase, 'buy');
  Engine.buyShares(state, state.cp, {});
  assert.strictEqual(state.phase, 'over');
});

test('holding shares in a merger does not repeatedly prompt the same player', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }]);
  state.board = new Array(Engine.TILE_COUNT).fill(null);
  state.chains.tower = [13];
  state.chains.luxor = [15];
  state.ca.tower = true;
  state.ca.luxor = true;
  state.board[13] = 'tower';
  state.board[15] = 'luxor';
  state.cp = 0;
  state.phase = 'place';
  state.pl[0].hand = [14];
  state.pl[0].stocks.luxor = 2;
  state.pl[1].stocks.luxor = 0;

  Engine.placeTile(state, 0, 14);
  assert.strictEqual(state.phase, 'mergeWin');
  Engine.chooseMergerWinner(state, 0, 'tower');
  assert.strictEqual(state.phase, 'dispose');
  Engine.disposeShares(state, 0, 0, 0);
  assert.notStrictEqual(state.phase, 'dispose');
  assert.strictEqual(state.pm, null);
});


test('simulated games progress without soft-locking', () => {
  for (let seed = 1; seed <= 8; seed++) {
    let rngState = seed;
    const rng = () => {
      rngState = (rngState * 1664525 + 1013904223) >>> 0;
      return rngState / 0x100000000;
    };
    const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }, { name: 'Cara' }], { rng });
    let steps = 0;
    while (state.phase !== 'over' && steps < 1000) {
      if (state.phase === 'place') {
        const player = state.pl[state.cp];
        const playable = player.hand.filter(tile => state.board[tile] === null && !Engine.isUnplayableNow(state, tile));
        assert.ok(playable.length > 0, `expected playable tile in seed ${seed}`);
        Engine.placeTile(state, state.cp, playable[0]);
      } else if (state.phase === 'found') {
        Engine.chooseFoundChain(state, state.cp, Engine.availableChains(state)[0]);
      } else if (state.phase === 'mergeWin') {
        Engine.chooseMergerWinner(state, state.cp, state.pm.tw[0]);
      } else if (state.phase === 'dispose') {
        Engine.disposeShares(state, state.pm.cd2, 0, 0);
      } else if (state.phase === 'buy') {
        Engine.buyShares(state, state.cp, {});
      } else {
        throw new Error(`unknown phase ${state.phase}`);
      }
      steps++;
    }
    assert.strictEqual(state.phase, 'over', `seed ${seed} did not finish`);
  }
});

test('viewer state hides other hands and bag order', () => {
  const state = Engine.createGame([{ name: 'Alice' }, { name: 'Bob' }]);
  const view = Engine.viewerState(clone(state), 0);
  assert.strictEqual(view.bag.length, state.bag.length);
  assert.strictEqual(view.bag.every(tile => tile === null), true);
  assert.deepStrictEqual(view.pl[0].hand, state.pl[0].hand);
  assert.strictEqual(view.pl[1].hand.length, state.pl[1].hand.length);
  assert.strictEqual(view.pl[1].hand.every(tile => tile === null), true);
});

test('normalizes legacy malformed chain data to arrays', () => {
  const state = Engine.normalizeState({ board: [], chains: { tower: {} }, ca: {}, sb: {}, bag: [], pl: [], cp: 0 });
  assert.ok(Array.isArray(state.chains.tower));
  assert.ok(Array.isArray(state.chains.imperial));
});

console.log('acquire-engine tests passed');
