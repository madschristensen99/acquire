/* Online multiplayer client: server-authoritative actions, per-player views, and realtime refresh. */
(function() {
  let onlineVersion = 0;
  let onlineCode = null;
  let realtimeChannel = null;
  let fallbackPoll = null;
  let actionInFlight = false;

  const localHandlers = {
    clickC: window.clickC,
    pickC: window.pickC,
    pickW: window.pickW,
    confBuy: window.confBuy,
    skipBuy: window.skipBuy,
    confDisp: window.confDisp,
    doEnd: window.doEnd,
    openBuy: window.openBuy,
    newGameClick: window.newGameClick
  };

  function showError(title, error) {
    const message = error && (error.message || error.error) ? (error.message || error.error) : String(error || 'Unknown error');
    if (window.showModal) window.showModal(title, message);
    else alert(`${title}: ${message}`);
  }

  async function responseJson(response) {
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.success === false) {
      const error = new Error(data.message || data.error || `Request failed (${response.status})`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  function hydrateView(view, code, version) {
    const state = JSON.parse(JSON.stringify(view));
    Object.keys(state.chains || {}).forEach(chain => {
      state.chains[chain] = new Set(Array.isArray(state.chains[chain]) ? state.chains[chain] : []);
    });
    state.isOnline = true;
    state.gameCode = code;
    state._bm = state.phase === 'buy' && state.viewerSeat === state.cp;
    onlineVersion = version || view.version || onlineVersion;
    onlineCode = code;
    return state;
  }

  function applyServerView(view, code, version) {
    // Capture in-progress interaction state before replacing S. During a
    // player's own phase nobody else can mutate the game, so selections stay
    // valid across refreshes and must not be wiped mid-interaction.
    const prev = {
      sel, ms, mt, ba,
      bm: S && S._bm,
      phase: S && S.phase,
      cp: typeof S !== 'undefined' && S ? S.cp : -1,
      cd2: S && S.pm ? S.pm.cd2 : -1,
      cd: S && S.pm ? S.pm.cd : -1
    };
    const hydrated = hydrateView(view, code, version);
    S = hydrated;
    gameCode = code;
    const yourTurn = S.viewerSeat === S.cp;
    sel = (S.phase === 'place' && yourTurn && prev.phase === 'place' && prev.cp === S.cp) ? prev.sel : null;
    const disposing = S.phase === 'dispose' && S.pm && S.pm.cd2 === S.viewerSeat && prev.cd2 === S.pm.cd2 && prev.cd === S.pm.cd;
    ms = disposing ? prev.ms : 0;
    mt = disposing ? prev.mt : 0;
    if (S.phase === 'buy' && yourTurn) {
      ba = prev.ba || {};
      if (prev.phase === 'buy' && prev.cp === S.cp) S._bm = prev.bm;
    } else {
      ba = {};
    }
    render();
  }

  async function loadView(code) {
    if (!window.AcquireAuth || !AcquireAuth.token) return;
    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/games/${encodeURIComponent(code)}/view`);
      const data = await responseJson(response);
      // Nothing changed since the last render - skip to avoid flashing the UI
      // (and yanking open dialogs) on every fallback poll.
      if (typeof data.version === 'number' && data.version === onlineVersion && S && S.isOnline && S.gameCode === code) return;
      applyServerView(data.view, code, data.version);
    } catch (error) {
      if (error.status !== 409) console.warn('Failed to load game view:', error);
    }
  }

  function cleanupRealtime() {
    if (realtimeChannel && window.acquireSupabase) {
      window.acquireSupabase.removeChannel(realtimeChannel);
    }
    realtimeChannel = null;
    if (fallbackPoll) clearInterval(fallbackPoll);
    fallbackPoll = null;
  }

  function subscribeToGame(code) {
    cleanupRealtime();

    // Polling remains as a low-frequency fallback; realtime is the primary update path.
    fallbackPoll = setInterval(() => {
      if (S && S.isOnline && S.gameCode === code) loadView(code);
    }, 8000);

    if (!window.acquireSupabase) return;
    realtimeChannel = window.acquireSupabase
      .channel(`acquire-game-${code}`)
      .on('postgres_changes', {
        event: 'UPDATE',
        schema: 'public',
        table: 'games',
        filter: `code=eq.${code}`
      }, () => loadView(code))
      .subscribe();
  }

  // Render the predicted outcome of the player's own action immediately using
  // the shared rules engine, then reconcile with the authoritative server
  // response when it arrives. Prediction is best-effort: if it throws (hidden
  // information or divergence), the UI simply waits for the server as before.
  function predictAction(type, payload) {
    if (!window.AcquireEngine || !S || !S.isOnline || typeof S.viewerSeat !== 'number') return;
    try {
      const snapshot = JSON.parse(JSON.stringify(S, (key, value) => value instanceof Set ? [...value] : value));
      window.AcquireEngine.applyAction(snapshot, snapshot.viewerSeat, { type, payload: payload || {} });
      // Tiles drawn from the server-side bag are unknown to this client (null);
      // hide them in the prediction rather than rendering phantom tiles.
      const me = snapshot.pl[snapshot.viewerSeat];
      if (me && Array.isArray(me.hand)) me.hand = me.hand.filter(tile => typeof tile === 'number');
      applyServerView(snapshot, onlineCode, onlineVersion);
    } catch (error) {
      // Ignore prediction failure - the server response will render the truth.
    }
  }

  async function sendAction(type, payload) {
    if (!S || !S.isOnline || !S.gameCode || actionInFlight) return;
    actionInFlight = true;
    predictAction(type, payload);
    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/games/${encodeURIComponent(S.gameCode)}/actions`, {
        method: 'POST',
        body: { type, payload: payload || {}, clientVersion: onlineVersion }
      });
      const data = await responseJson(response);
      applyServerView(data.view, S ? S.gameCode : onlineCode, data.version);
    } catch (error) {
      if (error.data && (error.data.error === 'stale_state' || error.data.error === 'concurrent_update')) {
        await loadView(S.gameCode);
      } else {
        showError('Move Rejected', error);
        // Roll back the optimistic prediction with the authoritative state.
        if (S && S.gameCode) await loadView(S.gameCode);
      }
    } finally {
      actionInFlight = false;
    }
  }

  function maybeEnableNotifications() {
    if (!window.requestNotificationPermission || !('Notification' in window)) return;
    if (Notification.permission !== 'default') return;
    setTimeout(() => requestNotificationPermission().catch(() => {}), 300);
  }

  function currentSeat() {
    return typeof S !== 'undefined' && S && typeof S.viewerSeat === 'number' ? S.viewerSeat : -1;
  }

  function isCurrentViewer() {
    return S && S.isOnline && currentSeat() === S.cp;
  }

  window.clickC = function(idx) {
    if (!S || S.phase !== 'place') return;
    if (S.isOnline) {
      if (!isCurrentViewer()) return showError('Not Your Turn', new Error(`It's ${S.pl[S.cp].name}'s turn.`));
      if (!S.pl[S.cp].hand.includes(idx)) return;
      sendAction('place_tile', { tile: idx });
      return;
    }
    if (localHandlers.clickC) localHandlers.clickC(idx);
  };

  window.pickC = function(chain) {
    if (!S || S.phase !== 'found') return;
    if (S.isOnline) {
      if (!isCurrentViewer()) return;
      sendAction('found_chain', { chain });
      return;
    }
    if (localHandlers.pickC) localHandlers.pickC(chain);
  };

  window.pickW = function(chain) {
    if (!S || S.phase !== 'mergeWin') return;
    if (S.isOnline) {
      if (!isCurrentViewer()) return;
      sendAction('merge_winner', { chain });
      return;
    }
    if (localHandlers.pickW) localHandlers.pickW(chain);
  };

  window.openBuy = function() {
    if (S && S.isOnline && !isCurrentViewer()) return;
    if (localHandlers.openBuy) localHandlers.openBuy();
  };

  window.confBuy = function() {
    if (S && S.isOnline) {
      if (!isCurrentViewer()) return;
      const purchases = { ...ba };
      ba = {};
      S._bm = false;
      sendAction('buy_shares', { purchases });
      return;
    }
    if (localHandlers.confBuy) localHandlers.confBuy();
  };

  window.skipBuy = function() {
    if (S && S.isOnline) {
      if (!isCurrentViewer()) return;
      ba = {};
      S._bm = false;
      sendAction('buy_shares', { purchases: {} });
      return;
    }
    if (localHandlers.skipBuy) localHandlers.skipBuy();
  };

  window.confDisp = function() {
    if (S && S.isOnline) {
      if (!S.pm || currentSeat() !== S.pm.cd2) return;
      const disposal = { sell: ms, trade: mt };
      ms = 0;
      mt = 0;
      sendAction('dispose_shares', disposal);
      return;
    }
    if (localHandlers.confDisp) localHandlers.confDisp();
  };

  window.doEnd = function() {
    if (S && S.isOnline) {
      if (!isCurrentViewer()) return;
      sendAction('end_game', {});
      return;
    }
    if (localHandlers.doEnd) localHandlers.doEnd();
  };

  window.loadMyGames = async function() {
    const section = document.getElementById('my-games-section');
    if (!section || !window.AcquireAuth || !AcquireAuth.token) return;
    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/me/games`);
      const data = await responseJson(response);
      if (!data.games.length) {
        section.innerHTML = '';
        return;
      }
      const groups = [
        { label: 'Active Games', games: data.games.filter(game => game.status === 'active') },
        { label: 'Lobbies', games: data.games.filter(game => game.status === 'lobby') },
        { label: 'Completed Games', games: data.games.filter(game => game.status === 'finished') }
      ].filter(group => group.games.length);
      section.innerHTML = `
        <h3 style="margin-bottom:12px;">My Games</h3>
        <div class="games-list">
          ${groups.map(group => `
            <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:var(--text-mid);margin:14px 0 6px;">${group.label}</div>
            ${group.games.map(game => {
              const turnName = game.players[game.currentPlayerIndex || 0] || '';
              const yourTurn = game.status === 'active' && turnName === window.currentUsername;
              const finished = game.status === 'finished';
              return `
                <div class="game-row" style="display:flex;align-items:center;gap:10px;padding:10px;border:1px solid var(--border);border-radius:6px;margin-bottom:8px;background:var(--bg-card);${finished ? 'opacity:0.55;' : ''}${yourTurn ? 'border-color:var(--success);border-width:2px;' : ''}">
                  <div style="flex:1;">
                    <div style="font-weight:700;font-family:'IBM Plex Mono',monospace;">${game.code}</div>
                    <div style="font-size:12px;color:var(--text-mid);">${game.players.length}/${game.maxPlayers} players${yourTurn ? ' · <strong>your turn</strong>' : ''}${finished ? ' · completed' : ''}</div>
                  </div>
                  <button class="btn ${yourTurn ? 'btn-primary' : ''}" onclick="showJoinGame('${game.code}')">${game.status === 'lobby' ? 'Lobby' : finished ? 'Results' : 'Resume'}</button>
                </div>
              `;
            }).join('')}
          `).join('')}
        </div>
      `;
    } catch (error) {
      console.warn('Failed to load games:', error);
    }
  };

  window.createOnlineGame = async function() {
    if (!window.AcquireAuth || !AcquireAuth.token) return showError('Sign In Required', new Error('Sign in before creating an online game.'));
    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/games`, {
        method: 'POST',
        body: { maxPlayers: spc }
      });
      const data = await responseJson(response);
      gameCode = data.game.code;
      isHost = true;
      maybeEnableNotifications();
      window.showLobby(gameCode);
    } catch (error) {
      showError('Could Not Create Game', error);
    }
  };

  async function joinOrOpenGame(code) {
    code = String(code || '').trim().toUpperCase();
    if (!code) return;
    if (!window.AcquireAuth || !AcquireAuth.token) return showError('Sign In Required', new Error('Sign in before joining an online game.'));

    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/games/${encodeURIComponent(code)}`);
      const data = await responseJson(response);
      let game = data.game;

      if (!data.isMember && game.status === 'lobby') {
        const joinResponse = await AcquireAuth.authFetch(`${API_URL}/api/games/${encodeURIComponent(code)}/join`, { method: 'POST', body: {} });
        game = (await responseJson(joinResponse)).game;
      }

      gameCode = game.code;
      isHost = game.hostId === window.currentUserId;
      maybeEnableNotifications();
      if (game.status === 'lobby') window.showLobby(game.code);
      else {
        subscribeToGame(game.code);
        await loadView(game.code);
      }
    } catch (error) {
      showError('Could Not Join Game', error);
    }
  }

  window.showJoinGame = async function(code) {
    if (code) return joinOrOpenGame(code);

    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" onclick="event.stopPropagation()">
        <h2>Join Game</h2>
        <p style="font-size:13px;color:var(--text-mid);margin-bottom:16px;">Enter the 6-character game code</p>
        <input type="text" id="join-code-input" placeholder="ABC123" maxlength="6"
          style="width:100%;padding:12px;font-size:18px;font-family:'IBM Plex Mono',monospace;letter-spacing:3px;text-transform:uppercase;border:2px solid var(--border);border-radius:6px;margin-bottom:16px;text-align:center;" />
        <div style="display:flex;gap:8px;">
          <button class="btn" onclick="this.closest('.modal-overlay').remove()" style="flex:1;">Cancel</button>
          <button class="btn btn-primary" onclick="submitJoinCode()" style="flex:1;">Join Game</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    setTimeout(() => {
      const input = document.getElementById('join-code-input');
      if (input) {
        input.focus();
        input.addEventListener('input', event => { event.target.value = event.target.value.toUpperCase(); });
        input.addEventListener('keypress', event => { if (event.key === 'Enter') window.submitJoinCode(); });
      }
    }, 50);
  };

  window.submitJoinCode = async function() {
    const input = document.getElementById('join-code-input');
    const code = input && input.value.trim().toUpperCase();
    const modal = document.querySelector('.modal-overlay');
    if (modal) modal.remove();
    if (code && code.length === 6) joinOrOpenGame(code);
  };

  window.resumeGame = function(code) {
    joinOrOpenGame(code);
  };

  window.showLobby = async function(code) {
    const codeToUse = code || gameCode;
    if (!codeToUse) return;
    gameCode = codeToUse;

    let game;
    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/games/${encodeURIComponent(codeToUse)}`);
      game = (await responseJson(response)).game;
    } catch (error) {
      return showError('Could Not Load Lobby', error);
    }

    if (game.status !== 'lobby') {
      subscribeToGame(codeToUse);
      await loadView(codeToUse);
      return;
    }

    const players = game.playerDetails || [];
    const host = game.hostId === window.currentUserId;
    const shareUrl = `${window.location.origin}${window.location.pathname}?join=${codeToUse}`;
    app.innerHTML = `
      <div class="setup"><div class="setup-box" style="max-width:500px;">
        <h1>Game Lobby</h1>
        <p class="sub">Share the code. The host starts when everyone is in.</p>
        <div class="divider"></div>
        <div style="background:var(--bg);border:2px solid var(--border-dark);border-radius:8px;padding:20px;margin:20px 0;text-align:center;">
          <div style="font-size:13px;color:var(--text-mid);margin-bottom:8px;text-transform:uppercase;letter-spacing:1px;font-weight:600;">Game Code</div>
          <div style="font-family:'IBM Plex Mono',monospace;font-size:40px;font-weight:700;letter-spacing:6px;">${codeToUse}</div>
          <button class="btn" onclick="copyGameCode('${codeToUse}')" style="margin-top:12px;">Copy Code</button>
        </div>
        <div style="margin:20px 0;">
          <div style="font-size:13px;color:var(--text-mid);margin-bottom:12px;text-transform:uppercase;letter-spacing:1px;font-weight:600;">Players (${players.length}/${game.maxPlayers})</div>
          ${players.map((player, index) => `
            <div style="background:var(--bg-card);border:1px solid var(--border);border-radius:6px;padding:12px;display:flex;align-items:center;gap:10px;margin-bottom:8px;">
              <div style="width:32px;height:32px;border-radius:50%;background:var(--brand);color:var(--text-inv);display:flex;align-items:center;justify-content:center;font-weight:700;">${index + 1}</div>
              <div style="flex:1;font-weight:600;">${player.username}</div>
              ${index === 0 ? '<div style="font-size:11px;color:var(--text-mid);">Host</div>' : ''}
              ${player.id === window.currentUserId ? '<div style="font-size:11px;color:var(--info);font-weight:700;">YOU</div>' : ''}
            </div>`).join('')}
        </div>
        <div style="font-size:12px;color:var(--text-mid);word-break:break-all;margin-bottom:16px;">${shareUrl}</div>
        <div style="display:flex;gap:8px;">
          <button class="btn" onclick="newGameClick()" style="flex:1;">Leave</button>
          ${host ? `<button class="btn btn-primary" onclick="startGameWithCode('${codeToUse}')" style="flex:2;" ${players.length < 2 ? 'disabled' : ''}>${players.length < 2 ? 'Waiting for Players…' : 'Start Game'}</button>` : '<div style="flex:2;text-align:center;color:var(--text-mid);font-size:13px;align-self:center;">Waiting for host to start</div>'}
        </div>
      </div></div>`;

    if (window.lobbyPollInterval) clearInterval(window.lobbyPollInterval);
    window.lobbyPollInterval = setInterval(() => {
      if (document.querySelector('.setup')) window.showLobby(codeToUse);
      else clearInterval(window.lobbyPollInterval);
    }, 2500);
  };

  window.startGameWithCode = async function(code) {
    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/games/${encodeURIComponent(code)}/start`, { method: 'POST', body: {} });
      const data = await responseJson(response);
      if (window.lobbyPollInterval) clearInterval(window.lobbyPollInterval);
      subscribeToGame(code);
      applyServerView(data.view, code, data.version);
    } catch (error) {
      showError('Could Not Start Game', error);
    }
  };

  window.showInviteModal = function(code) {
    const codeToUse = code || gameCode;
    const shareUrl = `${window.location.origin}${window.location.pathname}?join=${codeToUse}`;
    if (navigator.clipboard) navigator.clipboard.writeText(shareUrl);
    showError('Invite Link Copied', new Error(shareUrl));
  };

  window.rematchGame = async function() {
    const code = window.gameCode || onlineCode;
    if (!code) return window.newGameClick();
    try {
      const response = await AcquireAuth.authFetch(`${API_URL}/api/games/${encodeURIComponent(code)}/rematch`, { method: 'POST', body: {} });
      const data = await responseJson(response);
      const newCode = data.game.code;
      cleanupRealtime();
      onlineVersion = 0;
      onlineCode = null;
      if (window.gameStatePollInterval) clearInterval(window.gameStatePollInterval);
      window.gameStatePollInterval = null;
      window.showLobby(newCode);
    } catch (error) {
      showError('Could Not Start Rematch', error);
    }
  };

  window.newGameClick = function() {
    cleanupRealtime();
    onlineVersion = 0;
    onlineCode = null;
    if (window.gameStatePollInterval) clearInterval(window.gameStatePollInterval);
    window.gameStatePollInterval = null;
    if (localHandlers.newGameClick) localHandlers.newGameClick();
  };

  let joinLinkHandled = false;
  if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
    navigator.serviceWorker.addEventListener('message', event => {
      if (event.data && event.data.type === 'join-game' && event.data.code) {
        joinOrOpenGame(event.data.code);
      }
    });
  }

  async function openJoinLink() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('join');
    if (!code || joinLinkHandled) return;
    // Show a joining state immediately rather than flashing the menu first.
    const app = document.getElementById('app');
    if (app && !S) {
      app.innerHTML = '<div style="min-height:60vh;display:flex;align-items:center;justify-content:center;color:var(--text-mid);font-size:15px;">Joining game&hellip;</div>';
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      if (window.AcquireAuth && AcquireAuth.token) {
        joinLinkHandled = true;
        await joinOrOpenGame(code);
        history.replaceState(null, '', window.location.pathname);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    // Never got a session (signed out) - drop back to the menu.
    if (typeof window.rSetup === 'function') window.rSetup();
  }

  document.addEventListener('DOMContentLoaded', openJoinLink);
  setTimeout(openJoinLink, 1000);
})();
